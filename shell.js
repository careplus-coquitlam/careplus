/* Careplus EMR – phone edition shell.
   Records: one SQLite database held only in this page's memory, run by the same server code as the clinic app.
   Storage: the database is encrypted here (AES-256-GCM, WebCrypto) and saved to the user's Google Drive.
   This device keeps only (a) the data key, stored by the browser as a non-extractable key, and
   (b) an encrypted copy of unsaved changes while offline, deleted as soon as Drive has them. */
'use strict';
{
const CFG = window.CAREPLUS_CONFIG || {};
const $ = (s) => document.querySelector(s);
const enc = new TextEncoder();
const FOLDER = 'Careplus EMR', DBNAME = 'careplus.cpdb', KEYNAME = 'careplus-key.json';
const AAD_DB = enc.encode('careplus-db-v1'), AAD_KEY = enc.encode('careplus-key-v1');
const KDF_ITER = 600000;
const S = { py: null, token: null, tokenExp: 0, account: '', folderId: null, dbId: null, keyId: null, key: null,
  version: null, files: [], dirty: false, saving: null, lastSaved: null, state: 'idle', note: '', frame: null,
  activity: Date.now(), idleMin: 15, hiddenAt: 0, conflict: false };

/* ---------------------------------------------------------------- small helpers */
const b64 = (buf) => { const a = new Uint8Array(buf); let s = ''; for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode.apply(null, a.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => { const b = atob(s); const a = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return a; };
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const hex = (a) => Array.from(a, (x) => x.toString(16).padStart(2, '0')).join('');
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const escH = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
class AuthError extends Error {}
class Offline extends Error {}

/* ---------------------------------------------------------------- IndexedDB (key + encrypted pending copy only) */
const idb = (() => {
  let dbp = null;
  const open = () => dbp || (dbp = new Promise((ok, no) => {
    const r = indexedDB.open('careplus-phone', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
  }));
  const tx = async (mode, fn) => { const db = await open(); return new Promise((ok, no) => {
    const t = db.transaction('kv', mode); const st = t.objectStore('kv'); const r = fn(st);
    t.oncomplete = () => ok(r && r.result); t.onerror = () => no(t.error); t.onabort = () => no(t.error); }); };
  return { get: (k) => tx('readonly', (s) => s.get(k)), put: (k, v) => tx('readwrite', (s) => s.put(v, k)), del: (k) => tx('readwrite', (s) => s.delete(k)) };
})();

/* ---------------------------------------------------------------- crypto */
async function kek(pass, salt, iter) {
  const base = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
const importData = (raw) => crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);   // non-extractable
async function newKeyfile(pass) {
  const raw = rand(32), salt = rand(16), nonce = rand(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: AAD_KEY }, await kek(pass, salt, KDF_ITER), raw);
  const key = await importData(raw); raw.fill(0);
  return { key, file: { format: 'careplus-key', v: 1, key_id: hex(rand(8)), created: new Date().toISOString(),
    kdf: { name: 'PBKDF2-SHA256', iterations: KDF_ITER, salt: b64(salt) }, wrap: { alg: 'AES-256-GCM', nonce: b64(nonce), ct: b64(ct) } } };
}
async function unwrapRaw(file, pass) {
  try {
    const k = await kek(pass, unb64(file.kdf.salt), file.kdf.iterations);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(file.wrap.nonce), additionalData: AAD_KEY }, k, unb64(file.wrap.ct)));
  } catch (e) { throw new Error('암호가 맞지 않습니다.'); }
}
async function rewrap(file, oldPass, newPass) {
  const raw = await unwrapRaw(file, oldPass), salt = rand(16), nonce = rand(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: AAD_KEY }, await kek(newPass, salt, KDF_ITER), raw);
  raw.fill(0);
  return { ...file, kdf: { name: 'PBKDF2-SHA256', iterations: KDF_ITER, salt: b64(salt) }, wrap: { alg: 'AES-256-GCM', nonce: b64(nonce), ct: b64(ct) }, rewrapped: new Date().toISOString() };
}
const MAGIC = enc.encode('CPDB1');
async function seal(bytes) {
  const nonce = rand(12);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: AAD_DB }, S.key, bytes));
  const out = new Uint8Array(5 + 12 + ct.length); out.set(MAGIC, 0); out.set(nonce, 5); out.set(ct, 17); return out;
}
async function open_(blob) {
  const a = new Uint8Array(blob);
  if (a.length < 33 || String.fromCharCode(...a.subarray(0, 5)) !== 'CPDB1') throw new Error('알 수 없는 파일 형식입니다.');
  try { return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: a.subarray(5, 17), additionalData: AAD_DB }, S.key, a.subarray(17))); }
  catch (e) { throw new Error('기록 파일을 풀 수 없습니다. 열쇠가 다르거나 파일이 손상되었습니다.'); }
}

/* ---------------------------------------------------------------- Google Drive (only files this app created: drive.file) */
const API = 'https://www.googleapis.com/drive/v3', UP = 'https://www.googleapis.com/upload/drive/v3';
const FIELDS = 'id,name,version,size,modifiedTime';
function realDrive() {
  const call = async (method, url, { body, headers = {}, as = 'json' } = {}) => {
    if (!S.token || Date.now() > S.tokenExp - 60000) throw new AuthError('Google 연결이 만료되었습니다.');
    let r;
    try { r = await fetch(url, { method, body, headers: { Authorization: 'Bearer ' + S.token, ...headers } }); }
    catch (e) { throw new Offline('인터넷에 연결되어 있지 않습니다.'); }
    if (r.status === 401) { S.token = null; throw new AuthError('Google 연결이 만료되었습니다.'); }
    if (!r.ok) throw new Error(`Google Drive ${r.status}: ${(await r.text()).slice(0, 200)}`);
    if (as === 'raw') return r;
    if (as === 'buf') return r.arrayBuffer();
    return r.status === 204 ? null : r.json();
  };
  const q = (s) => encodeURIComponent(s);
  const upload = async (meta, data, id, mime) => {
    const r = await call(id ? 'PATCH' : 'POST', `${UP}/files${id ? '/' + id : ''}?uploadType=resumable&fields=${FIELDS}`, {
      as: 'raw', body: JSON.stringify(meta), headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': mime } });
    const loc = r.headers.get('Location');
    if (!loc) throw new Error('Google Drive did not return an upload address.');
    let put;
    try { put = await fetch(loc, { method: 'PUT', body: data, headers: { 'Content-Type': mime } }); }
    catch (e) { throw new Offline('업로드 중 연결이 끊겼습니다.'); }
    if (!put.ok) throw new Error(`Google Drive upload ${put.status}`);
    return put.json();
  };
  return {
    account: async () => { try { return (await call('GET', `${API}/about?fields=user(emailAddress)`)).user.emailAddress; } catch (e) { if (e instanceof AuthError || e instanceof Offline) throw e; return ''; } },
    findFolder: async () => (await call('GET', `${API}/files?q=${q(`name='${FOLDER}' and mimeType='application/vnd.google-apps.folder' and trashed=false`)}&fields=files(id)`)).files[0]?.id || null,
    makeFolder: async () => (await call('POST', `${API}/files?fields=id`, { body: JSON.stringify({ name: FOLDER, mimeType: 'application/vnd.google-apps.folder' }), headers: { 'Content-Type': 'application/json' } })).id,
    list: async (folder) => (await call('GET', `${API}/files?q=${q(`'${folder}' in parents and trashed=false`)}&pageSize=1000&fields=files(${FIELDS})`)).files,
    meta: (id) => call('GET', `${API}/files/${id}?fields=${FIELDS}`),
    get: (id) => call('GET', `${API}/files/${id}?alt=media`, { as: 'buf' }),
    create: (folder, name, data, mime) => upload({ name, parents: [folder] }, data, null, mime),
    update: (id, data, mime) => upload({}, data, id, mime),
    remove: (id) => call('DELETE', `${API}/files/${id}`),
  };
}
/* Test double with the same behaviour, kept in this browser's localStorage. Never used unless the config asks for it. */
function mockDrive() {
  // window.CP_MOCK_STORE lets automated tests share one "Drive" between two simulated devices.
  const load = async () => { try { return JSON.parse((window.CP_MOCK_STORE ? await window.CP_MOCK_STORE.get() : localStorage.getItem('cpMockDrive')) || '{"n":1,"f":{}}'); } catch (e) { return { n: 1, f: {} }; } };
  const save = async (d) => { const t = JSON.stringify(d); if (window.CP_MOCK_STORE) await window.CP_MOCK_STORE.set(t); else localStorage.setItem('cpMockDrive', t); };
  const chk = () => { if (window.CP_MOCK_OFFLINE) throw new Offline('인터넷에 연결되어 있지 않습니다.'); };
  const pub = (f) => ({ id: f.id, name: f.name, version: String(f.version), size: String(unb64(f.data).length), modifiedTime: f.mt });
  return {
    account: async () => 'demo@example.com',
    findFolder: async () => { chk(); const d = await load(); return Object.values(d.f).find((f) => f.folder && f.name === FOLDER)?.id || null; },
    makeFolder: async () => { chk(); const d = await load(); const id = 'f' + d.n++; d.f[id] = { id, name: FOLDER, folder: true, data: '', version: 1 }; await save(d); return id; },
    list: async (p) => { chk(); return Object.values((await load()).f).filter((f) => f.parent === p).map(pub); },
    meta: async (id) => { chk(); return pub((await load()).f[id]); },
    get: async (id) => { chk(); return unb64((await load()).f[id].data).buffer; },
    create: async (p, name, data) => { chk(); const raw = b64(await new Response(data).arrayBuffer()); const d = await load(); const id = 'f' + d.n++;
      d.f[id] = { id, name, parent: p, data: raw, version: 1, mt: new Date().toISOString() }; await save(d); return pub(d.f[id]); },
    update: async (id, data) => { chk(); const raw = b64(await new Response(data).arrayBuffer()); const d = await load(); const f = d.f[id];
      f.data = raw; f.version += 1; f.mt = new Date().toISOString(); await save(d); return pub(f); },
    remove: async (id) => { chk(); const d = await load(); delete d.f[id]; await save(d); },
  };
}
const drive = CFG.mockDrive ? mockDrive() : realDrive();

/* ---------------------------------------------------------------- Google sign-in (token only; no password ever reaches this app) */
let tokenClient = null;
function loadGis() {
  if (CFG.mockDrive) return Promise.resolve();
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  return new Promise((ok, no) => { const s = document.createElement('script'); s.src = 'https://accounts.google.com/gsi/client'; s.onload = ok; s.onerror = () => no(new Offline('Google 로그인 모듈을 불러오지 못했습니다.')); document.head.appendChild(s); });
}
function signIn(interactive) {   // call from a tap: Safari blocks the Google window otherwise
  if (CFG.mockDrive) { S.token = 'mock'; S.tokenExp = Date.now() + 3600e3; return Promise.resolve(); }
  return new Promise((ok, no) => {
    tokenClient = tokenClient || google.accounts.oauth2.initTokenClient({ client_id: CFG.googleClientId, scope: 'https://www.googleapis.com/auth/drive.file', callback: () => {} });
    tokenClient.callback = (r) => { if (r.error) return no(new Error('Google 연결이 취소되었습니다.')); S.token = r.access_token; S.tokenExp = Date.now() + (r.expires_in || 3600) * 1000; ok(); };
    tokenClient.error_callback = () => no(new Error('Google 창이 닫혔습니다.'));
    tokenClient.requestAccessToken({ prompt: interactive ? '' : 'none', login_hint: localStorage.getItem('cpAccount') || undefined });
  });
}

/* ---------------------------------------------------------------- overlay screens */
function screen(html) { const o = $('#ov'); o.hidden = false; o.innerHTML = `<div class="sheet">${html}</div>`; return o; }
const hideScreen = () => { $('#ov').hidden = true; $('#ov').innerHTML = ''; };
function progress(msg, pct) { screen(`<h1>Careplus EMR</h1><div class="bar"><i style="width:${pct}%"></i></div><p class="muted">${escH(msg)}</p>`); }
function errorScreen(msg, retry) {
  screen(`<h1>Careplus EMR</h1><p class="err">${escH(msg)}</p><button class="primary" id="retry">다시 시도</button>`);
  $('#retry').onclick = retry || (() => location.reload());
}
function askConnect() {
  return new Promise((ok) => {
    screen(`<h1>Careplus EMR</h1><p>진료기록은 원장님의 Google Drive에 <b>암호화되어</b> 저장됩니다. Google은 내용을 볼 수 없습니다.</p>
      <button class="primary big" id="go">Google 계정 연결</button><p class="err" id="e"></p>`);
    $('#go').onclick = async () => { try { await signIn(true); ok(); } catch (e) { $('#e').textContent = e.message; } };
  });
}
function askNewPassphrase() {
  return new Promise((ok) => {
    screen(`<h1>암호화 암호 만들기</h1>
      <p>이 암호로 모든 진료기록을 암호화합니다. <b>잃어버리면 누구도 기록을 복구할 수 없습니다.</b> 종이에 적어 안전한 곳(금고 등)에 따로 보관하세요. Google 비밀번호와 다르게 정하세요.</p>
      <form id="f"><label>암호 (12자 이상, 문장형 권장)<input type="password" id="p1" autocomplete="new-password" required></label>
      <label>암호 확인<input type="password" id="p2" autocomplete="new-password" required></label>
      <label class="chk"><input type="checkbox" id="ack"> 암호를 종이에 적어 따로 보관했습니다.</label>
      <button class="primary big">만들기</button><p class="err" id="e"></p></form>`);
    $('#f').onsubmit = (e) => { e.preventDefault();
      const p1 = $('#p1').value, p2 = $('#p2').value;
      if (p1.length < 12) return ($('#e').textContent = '12자 이상으로 정해 주세요.');
      if (p1 !== p2) return ($('#e').textContent = '두 암호가 다릅니다.');
      if (!$('#ack').checked) return ($('#e').textContent = '암호를 따로 보관했는지 확인해 주세요.');
      ok(p1); };
  });
}
function askPassphrase(file) {
  return new Promise((ok) => {
    screen(`<h1>이 기기에서 기록 열기</h1><p>처음 쓰는 기기입니다. 암호화 암호를 한 번 입력하면, 이 기기는 열쇠를 꺼낼 수 없는 형태로 기억합니다.</p>
      <form id="f"><label>암호화 암호<input type="password" id="p" autocomplete="current-password" required></label>
      <button class="primary big">열기</button><p class="err" id="e"></p></form>`);
    $('#f').onsubmit = async (e) => { e.preventDefault(); $('#e').textContent = '확인 중…';
      try { const raw = await unwrapRaw(file, $('#p').value); const key = await importData(raw); raw.fill(0); ok(key); }
      catch (err) { $('#e').textContent = err.message; } };
  });
}

/* ---------------------------------------------------------------- status pill */
function setState(state, note = '') {
  S.state = state; S.note = note;
  const p = $('#pill'); if (!p) return;
  const t = { saved: `✓ Drive 저장됨 ${S.lastSaved ? S.lastSaved.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}`, saving: '저장 중…',
    pending: '⚠ 업로드 대기 – 암호화되어 이 기기에 임시 보관', auth: '⚠ Google 다시 연결 필요 (누르세요)', conflict: '⚠ 다른 기기에서 변경됨 – 저장 중지', offline: '⚠ 오프라인 – 암호화 임시본으로 열림', idle: '' }[state] || state;
  p.textContent = t; p.className = 'pill ' + state; p.hidden = !t;
  clearTimeout(S.pillTimer);
  if (state === 'saved') S.pillTimer = setTimeout(() => { if (S.state === 'saved') p.hidden = true; }, 3000);   // only problems stay on screen
}

/* ---------------------------------------------------------------- saving */
const snapName = (day) => `careplus-${day}.cpdb`;
async function savePending(sealed) { await idb.put('pending', { keyId: S.keyId, data: sealed, base: S.version, at: Date.now() }); }
function schedule() { S.dirty = true; clearTimeout(S.timer); S.timer = setTimeout(() => save().catch(() => {}), 2500); }
async function save() {
  if (L.closing && !S.dirty && !S.saving) return { ok: true };
  if (S.saving) { S.again = true; return S.saving; }
  S.saving = (async () => {
    try {
      if (S.dirty) {                                   // freeze the current state, encrypted, before anything else
        S.dirty = false;
        const bytes = unb64(S.py.globals.get('snapshot')());
        const sealed = await seal(bytes); bytes.fill(0);
        await savePending(sealed);
      }
      const p = await idb.get('pending');
      if (!p) { setState(S.conflict ? 'conflict' : 'saved'); return { ok: true }; }
      if (S.conflict) { setState('conflict'); return { ok: false, error: '다른 기기에서 변경되어 저장을 멈췄습니다.' }; }
      if (!S.folderId) { setState('offline'); return { ok: false, error: '오프라인으로 열린 상태입니다. 변경은 암호화되어 이 기기에 보관되고, 다음에 온라인으로 열 때 업로드됩니다.' }; }
      setState('saving');
      if (S.dbId) {
        const m = await drive.meta(S.dbId);
        if (S.version && m.version !== S.version) { S.conflict = true; setState('conflict'); return { ok: false, error: '다른 기기에서 기록이 바뀌었습니다. 이 기기의 변경은 암호화되어 보관 중입니다.' }; }
      }
      const r = S.dbId ? await drive.update(S.dbId, new Blob([p.data]), 'application/octet-stream')
        : await drive.create(S.folderId, DBNAME, new Blob([p.data]), 'application/octet-stream');
      if (+r.size !== p.data.length) throw new Error('Drive에 올라간 크기가 다릅니다.');
      S.dbId = r.id; S.version = r.version;
      const still = await idb.get('pending');
      if (still && still.at === p.at) await idb.del('pending');   // only now is the phone copy removed
      S.lastSaved = new Date();
      await dailyCopy(p.data);
      setState(S.dirty ? 'saving' : 'saved');
      return { ok: true };
    } catch (e) {
      setState(e instanceof AuthError ? 'auth' : 'pending');
      return { ok: false, error: e.message };
    } finally {
      S.saving = null;
      if (S.again) { S.again = false; setTimeout(() => save().catch(() => {}), 500); }
    }
  })();
  return S.saving;
}
async function dailyCopy(sealed) {
  const today = snapName(localDay());
  if (S.files.some((f) => f.name === today)) return;
  const f = await drive.create(S.folderId, today, new Blob([sealed]), 'application/octet-stream');
  S.files.push(f);
  let set = {};
  try { set = JSON.parse(S.py.globals.get('settings_json')()); } catch (e) { /* defaults */ }
  const days = +set.backup_daily_days || 30, monthly = set.backup_keep_monthly !== false;
  const snaps = S.files.filter((x) => /^careplus-\d{4}-\d{2}-\d{2}\.cpdb$/.test(x.name)).sort((a, b) => a.name.localeCompare(b.name));
  const cutoff = localDay(new Date(Date.now() - days * 864e5));
  const firstOfMonth = new Set(); const seen = new Set();
  for (const x of snaps) { const m = x.name.slice(9, 16); if (!seen.has(m)) { seen.add(m); firstOfMonth.add(x.name); } }
  for (const x of snaps) {
    const day = x.name.slice(9, 19);
    if (day >= cutoff || (monthly && firstOfMonth.has(x.name))) continue;
    try { await drive.remove(x.id); S.files = S.files.filter((y) => y.id !== x.id); } catch (e) { /* try again next time */ }
  }
}

/* ---------------------------------------------------------------- the chart screen */
function openFrame() {
  hideScreen();
  const f = $('#app'); S.frame = f; f.hidden = false;
  f.src = 'app.html#/patients';
}
window.addEventListener('message', async (ev) => {
  if (!S.frame || ev.source !== S.frame.contentWindow || ev.origin !== location.origin) return;
  const m = ev.data || {};
  if (m.cp === 'activity') { S.activity = Date.now(); return; }
  if (m.cp === 'req') {
    S.activity = Date.now();
    let res;
    try { res = JSON.parse(S.py.globals.get('handle')(m.method, m.url, JSON.stringify(m.headers || {}), m.body || '')); }
    catch (e) { res = { status: 500, headers: [['Content-Type', 'application/json']], body: btoa(JSON.stringify({ error: 'App error: ' + e.message })), changed: false }; }
    if (res.changed) schedule();
    ev.source.postMessage({ cp: 'res', id: m.id, res }, location.origin);
    return;
  }
  if (m.cp === 'shell') {
    let res = null;
    if (m.op === 'status') {
      const p = await idb.get('pending');
      res = { account: S.account, folder: `My Drive / ${FOLDER}`, last_saved: S.lastSaved ? S.lastSaved.toISOString() : null, pending: !!p || S.dirty,
        snapshots: S.files.filter((x) => /^careplus-\d{4}/.test(x.name)).map((x) => x.name).sort().reverse(), key_id: S.keyId };
    } else if (m.op === 'saveNow') {
      if (S.state === 'auth') { try { await signIn(true); } catch (e) { /* reported below */ } }
      res = await save();
    } else if (m.op === 'changePassphrase') { changePassphrase(); res = { ok: true }; }
    ev.source.postMessage({ cp: 'shell-res', id: m.id, res }, location.origin);
  }
});
async function changePassphrase() {
  screen(`<h1>암호화 암호 바꾸기</h1><p>기록 자체는 다시 암호화하지 않고, 열쇠를 감싸는 암호만 바꿉니다. 새 암호도 종이에 적어 보관하세요.</p>
    <form id="f"><label>현재 암호<input type="password" id="o" required></label><label>새 암호 (12자 이상)<input type="password" id="n1" required></label>
    <label>새 암호 확인<input type="password" id="n2" required></label>
    <div class="row"><button type="button" id="x">취소</button><button class="primary">바꾸기</button></div><p class="err" id="e"></p></form>`);
  $('#x').onclick = () => { $('#ov').hidden = true; };
  $('#f').onsubmit = async (e) => { e.preventDefault();
    if ($('#n1').value.length < 12) return ($('#e').textContent = '12자 이상으로 정해 주세요.');
    if ($('#n1').value !== $('#n2').value) return ($('#e').textContent = '새 암호 두 개가 다릅니다.');
    $('#e').textContent = '바꾸는 중…';
    try {
      const keyFile = S.files.find((x) => x.name === KEYNAME);
      const cur = JSON.parse(new TextDecoder().decode(await drive.get(keyFile.id)));
      const next = await rewrap(cur, $('#o').value, $('#n1').value);
      await drive.update(keyFile.id, new Blob([JSON.stringify(next, null, 1)]), 'application/json');
      $('#ov').hidden = true;
    } catch (err) { $('#e').textContent = err.message; } };
}

/* ---------------------------------------------------------------- one device at a time
   careplus-lock.json on Drive names the device that has the records open, with a heartbeat.
   Another device may ask to take over: the holder saves everything, hands the lock over and closes. */
const LOCKNAME = 'careplus-lock.json', BEAT_MS = window.CP_BEAT_MS || 20e3, STALE_MS = window.CP_STALE_MS || 90e3;
const DEVICE = (() => {
  let id = window.CP_DEVICE_ID || localStorage.getItem('cpDevice');
  if (!id) { id = hex(rand(8)); try { localStorage.setItem('cpDevice', id); } catch (e) { /* private mode */ } }
  const ua = navigator.userAgent;
  const name = /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'iPad' : /iPhone/.test(ua) ? 'iPhone'
    : /Windows/.test(ua) ? 'Windows 컴퓨터' : /Macintosh/.test(ua) ? 'Mac' : /Android/.test(ua) ? 'Android' : '다른 기기';
  return { id, name: window.CP_DEVICE_NAME || name };
})();
const L = { fileId: null, held: false, timer: null, closing: false };
async function readLock() {
  if (!L.fileId) { const f = (await drive.list(S.folderId)).find((x) => x.name === LOCKNAME); L.fileId = f ? f.id : null; }
  if (!L.fileId) return null;
  try { return JSON.parse(new TextDecoder().decode(await drive.get(L.fileId))); } catch (e) { return null; }
}
async function writeLock(obj) {
  const blob = new Blob([JSON.stringify(obj)]);
  if (L.fileId) await drive.update(L.fileId, blob, 'application/json');
  else L.fileId = (await drive.create(S.folderId, LOCKNAME, blob, 'application/json')).id;
}
const fresh = (lk) => lk && lk.device && Date.now() - Date.parse(lk.beat || 0) < STALE_MS;
const mine = () => ({ device: DEVICE.id, name: DEVICE.name, beat: new Date().toISOString(), request: null });
function askTakeover(lk) {
  return new Promise((ok, no) => {
    const when = new Date(lk.beat).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    screen(`<h1>다른 기기에서 사용 중</h1><p><b>${escH(lk.name || '다른 기기')}</b>에서 기록이 열려 있습니다 (마지막 확인 ${escH(when)}).</p>
      <p class="muted">한 번에 한 기기에서만 열 수 있습니다. 가져오면 그 기기는 저장을 마친 뒤 자동으로 닫힙니다.</p>
      <button class="primary big" id="take">이 기기로 가져오기</button><p></p><button class="big" id="no">취소</button><p class="err" id="e"></p>`);
    $('#take').onclick = () => ok();
    $('#no').onclick = () => no(new Error('다른 기기에서 사용 중이라 열지 않았습니다.'));
  });
}
async function acquireLock() {
  let lk = await readLock();
  if (fresh(lk) && lk.device !== DEVICE.id) {
    await askTakeover(lk);
    await writeLock({ ...lk, request: { device: DEVICE.id, name: DEVICE.name, at: new Date().toISOString() } });
    const until = Date.now() + 60e3;
    for (;;) {
      progress(`${lk.name || '다른 기기'}에서 저장을 마치고 넘겨주기를 기다리는 중…`, 55);
      await new Promise((r) => setTimeout(r, 3000));
      lk = await readLock();
      if (!fresh(lk) || lk.device === DEVICE.id) break;
      if (Date.now() > until) {                        // holder did not answer (asleep, offline): it can no longer save over us
        if (!confirm('상대 기기가 응답하지 않습니다. 그래도 이 기기로 가져올까요?\n상대 기기에 저장되지 않은 변경이 있었다면, 그 기기를 다음에 열 때 별도 파일(conflict)로 보관됩니다.')) throw new Error('가져오기를 취소했습니다.');
        break;
      }
    }
  }
  await writeLock(mine());
  L.held = true;
  clearInterval(L.timer); L.timer = setInterval(() => beat().catch(() => {}), BEAT_MS);
}
async function beat() {
  if (!L.held || L.closing || L.handing) return;
  const lk = await readLock();
  if (lk && lk.device !== DEVICE.id) return handedOver(lk.name);          // another device took it while we were away
  if (lk && lk.request && lk.request.device !== DEVICE.id) {           // someone asks: save everything, then hand over
    if (L.handing) return;
    L.handing = true;
    clearTimeout(S.timer);
    const r = await save();
    if (!r.ok) { L.handing = false; return; }                             // not everything is on Drive yet: keep the lock, try again next beat
    L.closing = true;
    await writeLock({ device: lk.request.device, name: lk.request.name, beat: new Date().toISOString(), request: null });
    return handedOver(lk.request.name);
  }
  await writeLock(mine());
}
function handedOver(name) {
  L.held = false; L.closing = true; clearInterval(L.timer);
  S.frame && (S.frame.src = 'about:blank');
  try { S.py && S.py.globals.get('start') && S.py.runPython('import os\nfor f in os.listdir(DATA):\n    os.remove(os.path.join(DATA, f))'); } catch (e) { /* page reload clears it anyway */ }
  screen(`<h1>다른 기기로 넘어갔습니다</h1><p><b>${escH(name || '다른 기기')}</b>에서 기록을 열었습니다. 이 기기의 변경은 모두 저장되었고, 화면을 닫았습니다.</p>
    <button class="primary big" id="re">다시 열기</button>`);
  $('#re').onclick = () => location.replace(location.pathname);
}
async function releaseLock() {
  if (!L.held || L.closing) return;
  try { const lk = await readLock(); if (lk && lk.device === DEVICE.id) await writeLock({ ...lk, beat: new Date(0).toISOString() }); } catch (e) { /* stale soon anyway */ }
}
async function resumeLock() {        // back from the background: still ours, and nobody saved in between?
  if (!L.held || L.closing || !S.folderId) return;
  try {
    const lk = await readLock();
    if (lk && lk.device !== DEVICE.id && fresh(lk)) return handedOver(lk.name);
    if (S.dbId && (await drive.meta(S.dbId)).version !== S.version) return handedOver(lk ? lk.name : '');
    await writeLock(mine());
  } catch (e) { /* offline: saving stays local until it can upload */ }
}

/* ---------------------------------------------------------------- lock: nothing readable outlives the session */
function wipe() { location.replace(location.pathname); }   // reload drops the in-memory database and the chart login
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    S.hiddenAt = Date.now();
    clearTimeout(S.timer);
    save().catch(() => {}).finally(() => { if (!S.dirty) releaseLock(); });   // let another device open it right away
  } else if (S.hiddenAt && Date.now() - S.hiddenAt > S.idleMin * 60e3) save().finally(wipe);
  else if (S.hiddenAt) resumeLock();
});
window.addEventListener('pagehide', () => { if (S.dirty) save().catch(() => {}); });
setInterval(() => { if (S.frame && Date.now() - S.activity > S.idleMin * 60e3 && !S.saving) save().finally(wipe); }, 30e3);
document.addEventListener('click', (e) => { if (e.target.id === 'pill' && S.state === 'auth') signIn(true).then(() => save()).catch(() => {}); else if (e.target.id === 'pill' && S.state === 'pending') save(); });

/* ---------------------------------------------------------------- start */
async function boot() {
  try {
    progress('앱을 불러오는 중… (처음 한 번은 10~20초)', 10);
    const [srvSrc, adSrc] = await Promise.all(['server.py', 'adapter.py'].map((f) => fetch(f).then((r) => { if (!r.ok) throw new Error(f); return r.text(); })));
    const pyReady = (async () => {
      const py = await loadPyodide({ indexURL: new URL('py/', location.href).href });
      await py.loadPackage(['sqlite3']);
      py.runPython(adSrc);
      return py;
    })();
    let offline = false;
    if (!CFG.mockDrive && !CFG.googleClientId) throw new Error('설정 파일(config.js)에 Google Client ID가 없습니다. 설치 안내를 확인하세요.');
    let keyFileObj = null;
    try {
      await loadGis();
      try { await signIn(false); } catch (e) { await askConnect(); }
      progress('Google Drive 확인 중…', 40);
      S.account = await drive.account(); if (S.account) localStorage.setItem('cpAccount', S.account);
      S.folderId = await drive.findFolder() || await drive.makeFolder();
      S.files = await drive.list(S.folderId);
      const kf = S.files.find((x) => x.name === KEYNAME), dbf = S.files.find((x) => x.name === DBNAME);
      if (dbf) { S.dbId = dbf.id; S.version = dbf.version; }
      if (kf) keyFileObj = JSON.parse(new TextDecoder().decode(await drive.get(kf.id)));
      else if (dbf) throw new Error('Drive에 기록 파일은 있는데 열쇠 파일(careplus-key.json)이 없습니다. 열쇠 파일을 복원해야 합니다.');
    } catch (e) {
      if (!(e instanceof Offline)) throw e;
      offline = true;
    }
    const pend = await idb.get('pending');
    if (offline) {                                       // only the encrypted copy kept on this phone can be opened
      if (!pend) throw new Offline('인터넷에 연결되어 있지 않고, 이 기기에 임시 보관된 기록도 없습니다. 연결 후 다시 여세요.');
      S.keyId = pend.keyId; S.key = await idb.get('key:' + S.keyId); S.version = pend.base;
      if (!S.key) throw new Offline('오프라인이라 열쇠를 확인할 수 없습니다.');
    } else if (!keyFileObj) {                            // first use: create the key
      const pass = await askNewPassphrase();
      progress('열쇠를 만드는 중…', 50);
      const { key, file } = await newKeyfile(pass);
      const created = await drive.create(S.folderId, KEYNAME, new Blob([JSON.stringify(file, null, 1)]), 'application/json');
      S.files.push(created);
      S.key = key; S.keyId = file.key_id; await idb.put('key:' + S.keyId, key);
    } else {
      S.keyId = keyFileObj.key_id;
      S.key = await idb.get('key:' + S.keyId);
      if (!S.key) { S.key = await askPassphrase(keyFileObj); await idb.put('key:' + S.keyId, S.key); }
    }
    if (!offline) {
      await acquireLock();
      const m = S.dbId ? await drive.meta(S.dbId) : null;   // the other device may have saved while we waited
      if (m) S.version = m.version;
      S.files = await drive.list(S.folderId);
    }
    progress('기록을 여는 중…', 65);
    let bytes = null, fromPending = false;
    if (pend && pend.keyId === S.keyId && (offline || !S.dbId || pend.base === S.version)) { bytes = await open_(pend.data); fromPending = true; }
    else {
      if (pend && pend.keyId === S.keyId) {             // Drive changed since this phone's unsaved copy: keep both, never overwrite
        await drive.create(S.folderId, `careplus-conflict-${Date.now()}.cpdb`, new Blob([pend.data]), 'application/octet-stream');
        await idb.del('pending');
        alert('이 기기에 업로드되지 않은 변경이 있었는데, 그 사이 다른 기기에서 기록이 바뀌었습니다. 이 기기의 변경은 Drive에 conflict 파일로 따로 보관했습니다.');
      }
      if (S.dbId) bytes = await open_(await drive.get(S.dbId));
    }
    const py = await pyReady;
    S.py = py;
    py.globals.get('start')(bytes ? b64(bytes) : null, srvSrc);
    if (bytes) bytes.fill(0);
    try { S.idleMin = Math.max(1, +JSON.parse(py.globals.get('settings_json')()).idle_minutes || 15); } catch (e) { /* default */ }
    progress('준비 완료', 100);
    openFrame();
    if (offline) setState('offline');
    else if (fromPending || !S.dbId) { S.dirty = !S.dbId; await save(); }
    else { S.lastSaved = new Date(S.files.find((x) => x.id === S.dbId)?.modifiedTime || Date.now()); setState('saved'); }
  } catch (e) {
    console.error(e);
    errorScreen(e.message || String(e));
  }
}
window.CP_SHELL_TEST = { S, idb, save, drive, L, beat };   // used by automated tests only
boot();
}
