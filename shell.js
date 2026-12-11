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

/* ---------------------------------------------------------------- crypto
   One random 256-bit data key encrypts the records. The key file on Drive holds that key twice, encrypted
   (a) with a key derived from the passphrase (PBKDF2-SHA256) and (b) with a key derived from the recovery key
   (256 random bits, HKDF-SHA256). Either one opens it. Neither the passphrase, the recovery key nor the data key
   is ever stored on Drive or on this device in readable form. */
const AAD_REC = enc.encode('careplus-recovery-v1');
async function kek(pass, salt, iter) {
  const base = await crypto.subtle.importKey('raw', enc.encode(pass.normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function rkek(rk, salt) {
  const base = await crypto.subtle.importKey('raw', rk, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: AAD_REC }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
const importData = (raw) => crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);   // non-extractable
const gcm = async (key, nonce, aad, data) => new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad }, key, data));
async function passWrap(raw, pass) {
  const salt = rand(16), nonce = rand(12);
  return { kdf: { name: 'PBKDF2-SHA256', iterations: KDF_ITER, salt: b64(salt) },
    wrap: { alg: 'AES-256-GCM', nonce: b64(nonce), ct: b64(await gcm(await kek(pass, salt, KDF_ITER), nonce, AAD_KEY, raw)) } };
}
async function recWrap(raw, rk) {
  const salt = rand(16), nonce = rand(12);
  return { id: hex(rand(4)), created: new Date().toISOString(), kdf: { name: 'HKDF-SHA256', salt: b64(salt) },
    alg: 'AES-256-GCM', nonce: b64(nonce), ct: b64(await gcm(await rkek(rk, salt), nonce, AAD_REC, raw)) };
}
async function buildKeyfile(raw, keyId, pass, rk) {
  return { format: 'careplus-key', v: 2, key_id: keyId, created: new Date().toISOString(),
    ...(await passWrap(raw, pass)), recovery: await recWrap(raw, rk) };
}
async function unwrapRaw(file, pass) {
  try {
    const k = await kek(pass, unb64(file.kdf.salt), file.kdf.iterations);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(file.wrap.nonce), additionalData: AAD_KEY }, k, unb64(file.wrap.ct)));
  } catch (e) { throw new Error('암호가 맞지 않습니다.'); }
}
async function unwrapRecovery(file, rk) {
  if (!file.recovery) throw new Error('이 열쇠 파일에는 복구 키가 없습니다.');
  try {
    const r = file.recovery, k = await rkek(rk, unb64(r.kdf.salt));
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(r.nonce), additionalData: AAD_REC }, k, unb64(r.ct)));
  } catch (e) { throw new Error('이 복구 키로는 열리지 않습니다. 새로 발급되어 폐기된 키이거나 다른 키입니다.'); }
}
/* Recovery key text: 52 Crockford base32 characters for the 256 bits, then 4 check characters; groups of 4. */
const STANDALONE = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;   // opened from the home screen
const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function b32enc(bytes) {
  let bits = 0, val = 0, out = '';
  for (const b of bytes) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } val &= (1 << bits) - 1; }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function b32dec(str, n) {
  let bits = 0, val = 0; const out = [];
  for (const c of str) { const i = B32.indexOf(c); if (i < 0) throw new Error('복구 키에 쓸 수 없는 글자가 있습니다: ' + c);
    val = (val << 5) | i; bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } val &= (1 << bits) - 1; }
  return Uint8Array.from(out.slice(0, n));
}
const rkCheck = async (rk) => b32enc(new Uint8Array(await crypto.subtle.digest('SHA-256', rk)).subarray(0, 3)).slice(0, 4);
async function rkText(rk) { return (b32enc(rk) + await rkCheck(rk)).match(/.{4}/g).join('-'); }
async function parseRk(text) {
  const t = String(text || '').toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1').replace(/U/g, 'V');
  if (t.length !== 56) throw new Error(`복구 키는 56자(4자씩 14묶음)입니다. 지금 ${t.length}자를 입력했습니다.`);
  const rk = b32dec(t.slice(0, 52), 32);
  if ((await rkCheck(rk)) !== t.slice(52)) throw new Error('복구 키에 오타가 있습니다. 한 글자씩 다시 확인해 주세요.');
  return rk;
}
const MAGIC = enc.encode('CPDB1');
async function seal(bytes, key = S.key) {
  const nonce = rand(12);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: AAD_DB }, key, bytes));
  const out = new Uint8Array(5 + 12 + ct.length); out.set(MAGIC, 0); out.set(nonce, 5); out.set(ct, 17); return out;
}
async function openWith(blob, keys) {        // -> [bytes, index of the key that opened it]
  const a = new Uint8Array(blob);
  if (a.length < 33 || String.fromCharCode(...a.subarray(0, 5)) !== 'CPDB1') throw new Error('알 수 없는 파일 형식입니다.');
  for (let i = 0; i < keys.length; i++) {
    if (!keys[i]) continue;
    try { return [new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: a.subarray(5, 17), additionalData: AAD_DB }, keys[i], a.subarray(17))), i]; }
    catch (e) { /* try the next key */ }
  }
  throw new Error('기록 파일을 풀 수 없습니다. 열쇠가 다르거나 파일이 손상되었습니다.');
}
const open_ = async (blob) => (await openWith(blob, [S.key, S.altKey]))[0];

/* ---------------------------------------------------------------- Google Drive (only files this app created: drive.file) */
const API = 'https://www.googleapis.com/drive/v3', UP = 'https://www.googleapis.com/upload/drive/v3';
const FIELDS = 'id,name,version,size,modifiedTime,md5Checksum';
/* Drive's "version" number also goes up for changes made inside Google (not by any device), so it cannot tell whether
   another device saved. The content fingerprint (MD5) can: it changes only when the file's bytes change. Every file
   record from Drive carries tag = "md5:<hex>", and after an upload the phone computes the same tag itself. */
const tagFile = (f) => (f && f.id && f.md5Checksum ? { ...f, version: 'md5:' + f.md5Checksum } : f);
function md5hex(bytes) {
  const K = new Int32Array(64), S4 = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0;
  const n = bytes.length, total = (((n + 8) >>> 6) + 1) * 64, m = new Uint8Array(total);
  m.set(bytes); m[n] = 0x80;
  const dv = new DataView(m.buffer); dv.setUint32(total - 8, (n * 8) >>> 0, true); dv.setUint32(total - 4, Math.floor(n / 0x20000000), true);
  let a0 = 0x67452301, b0 = 0xefcdab89 | 0, c0 = 0x98badcfe | 0, d0 = 0x10325476;
  const W = new Int32Array(16);
  for (let off = 0; off < total; off += 64) {
    for (let j = 0; j < 16; j++) W[j] = dv.getInt32(off + j * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; } else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) & 15; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) & 15; } else { F = C ^ (B | ~D); g = (7 * i) & 15; }
      const t = D; D = C; C = B;
      const x = (A + F + K[i] + W[g]) | 0, r = S4[(i >> 4) * 4 + (i & 3)];
      B = (B + ((x << r) | (x >>> (32 - r)))) | 0; A = t;
    }
    a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
  }
  const out = new DataView(new ArrayBuffer(16)); [a0, b0, c0, d0].forEach((v, i) => out.setInt32(i * 4, v, true));
  return Array.from(new Uint8Array(out.buffer), (x) => x.toString(16).padStart(2, '0')).join('');
}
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
    list: async (folder) => (await call('GET', `${API}/files?q=${q(`'${folder}' in parents and trashed=false`)}&pageSize=1000&fields=files(${FIELDS})`)).files.map(tagFile),
    meta: async (id) => tagFile(await call('GET', `${API}/files/${id}?fields=${FIELDS}`)),
    get: (id) => call('GET', `${API}/files/${id}?alt=media`, { as: 'buf' }),
    create: async (folder, name, data, mime) => tagFile(await upload({ name, parents: [folder] }, data, null, mime)),
    update: async (id, data, mime) => tagFile(await upload({}, data, id, mime)),
    tagOf: (bytes) => 'md5:' + md5hex(bytes),       // what Drive will report for these bytes
    remove: (id) => call('DELETE', `${API}/files/${id}`),
    // Drive keeps earlier versions of a file for about 30 days. After the key file changes, older versions (which
    // still open with an old passphrase or recovery key) are deleted. Best effort: Drive never deletes the newest one.
    dropOldVersions: async (id) => {
      try {
        const r = await call('GET', `${API}/files/${id}/revisions?fields=revisions(id)&pageSize=200`);
        const revs = r.revisions || [];
        for (const v of revs.slice(0, -1)) { try { await call('DELETE', `${API}/files/${id}/revisions/${v.id}`); } catch (e) { /* keep going */ } }
        return revs.length - 1;
      } catch (e) { return -1; }
    },
  };
}
/* Test double with the same behaviour, kept in this browser's localStorage. Never used unless the config asks for it. */
function mockDrive() {
  // window.CP_MOCK_STORE lets automated tests share one "Drive" between two simulated devices.
  const load = async () => { try { return JSON.parse((window.CP_MOCK_STORE ? await window.CP_MOCK_STORE.get() : localStorage.getItem('cpMockDrive')) || '{"n":1,"f":{}}'); } catch (e) { return { n: 1, f: {} }; } };
  const save = async (d) => { const t = JSON.stringify(d); if (window.CP_MOCK_STORE) await window.CP_MOCK_STORE.set(t); else localStorage.setItem('cpMockDrive', t); };
  const chk = () => { if (window.CP_MOCK_OFFLINE) throw new Offline('인터넷에 연결되어 있지 않습니다.'); };
  // Like real Drive: reports an MD5 of the content, and (CP_MOCK_BUMP) raises "version" on its own without any change.
  const pub = (f) => tagFile({ id: f.id, name: f.name, version: String(f.version + (window.CP_MOCK_BUMP ? Math.floor(Math.random() * 5) : 0)),
    size: String(unb64(f.data).length), modifiedTime: f.mt, md5Checksum: f.folder ? undefined : md5hex(unb64(f.data)) });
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
    dropOldVersions: async () => 0,
    tagOf: (bytes) => 'md5:' + md5hex(bytes),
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
function askNewPassphrase(title = '암호화 암호 만들기', intro = '') {
  return new Promise((ok, no) => {
    screen(`<h1>${escH(title)}</h1>
      <p>${intro || '이 암호로 모든 진료기록을 암호화합니다. 다음 화면에서 받는 <b>복구 키</b>와 함께, 둘 다 잃어버리면 누구도 기록을 복구할 수 없습니다.'} 종이에 적어 안전한 곳(금고 등)에 따로 보관하세요. Google 비밀번호, 앱 로그인 비밀번호와 다르게 정하세요.</p>
      <form id="f"><label>암호 (12자 이상, 영문·숫자·띄어쓰기 권장)<input type="password" id="p1" autocomplete="new-password" required></label>
      <label>암호 확인<input type="password" id="p2" autocomplete="new-password" required></label>
      <label class="chk"><input type="checkbox" id="ack"> 암호를 종이에 적어 따로 보관했습니다.</label>
      <button class="primary big">다음</button>${CANCEL}<p class="err" id="e"></p></form>`);
    wireCancel(no);
    $('#f').onsubmit = (e) => { e.preventDefault();
      const p1 = $('#p1').value, p2 = $('#p2').value;
      if (p1.length < 12) return ($('#e').textContent = '12자 이상으로 정해 주세요.');
      if (p1 !== p2) return ($('#e').textContent = '두 암호가 다릅니다.');
      if (!$('#ack').checked) return ($('#e').textContent = '암호를 따로 보관했는지 확인해 주세요.');
      ok(p1); };
  });
}
let CANCEL = '';                       // set to a cancel button for screens opened from settings
const wireCancel = (no) => { const x = $('#cancel'); if (x) x.onclick = () => { hideScreen(); no(new Error('취소했습니다.')); }; };
const cancellable = async (fn) => { CANCEL = '<p></p><button type="button" class="big" id="cancel">취소</button>'; try { return await fn(); } finally { CANCEL = ''; } };

/* Show a new recovery key once. It is never stored; the user prints it, saves it as a file, or copies it by hand,
   then proves it by typing the last two groups. */
function showRecovery(rk, keyId) {
  return new Promise(async (ok, no) => {
    const text = await rkText(rk), day = localDay();
    const groups = text.split('-'), tail = groups.slice(-2).join('-');
    screen(`<h1>복구 키</h1>
      <p>암호화 암호를 잊었을 때 이 키로 기록을 열고 새 암호를 정할 수 있습니다. <b>이 화면에서 한 번만 보여 줍니다.</b></p>
      <div class="rk" id="rk">${groups.map((g) => `<span>${g}</span>`).join(' ')}</div>
      <p class="muted">이 키와 Google 계정이 있으면 누구든 기록을 열 수 있습니다. 암호화 암호와 <b>다른 곳</b>에 보관하세요 (예: 암호는 클리닉 금고, 복구 키는 집 금고). 사진·메모 앱·이메일에 저장하지 마세요.</p>
      ${STANDALONE ? `<div class="row"><button type="button" id="dl">파일로 저장</button></div>
        <p class="muted">홈 화면 앱에서는 인쇄 버튼이 동작하지 않습니다. 인쇄하려면 <b>파일로 저장 → 기타… → 파일에 저장 → 나의 iPhone</b>(iCloud Drive 말고)에 저장한 뒤, 파일 앱에서 열어 <b>공유 → 프린트</b>하고 파일은 지우세요. 손으로 옮겨 적는 것이 가장 안전합니다. 다른 앱으로 열지 마세요.</p>`
        : '<div class="row"><button type="button" id="pr">인쇄</button><button type="button" id="dl">파일로 저장</button></div>'}
      <form id="f"><label>확인: 마지막 두 묶음을 입력하세요 (••••-••••)<input id="t" autocomplete="off" autocapitalize="characters" spellcheck="false" required></label>
      <label class="chk"><input type="checkbox" id="ack"> 복구 키를 인쇄하거나 종이에 적어 따로 보관했습니다.</label>
      <button class="primary big">다음</button>${CANCEL}<p class="err" id="e"></p></form>`);
    wireCancel(no);
    const sheet = `Careplus EMR — 복구 키 (Recovery key)\n\n${text}\n\n발급일 ${day} · 열쇠 ID ${keyId}\n\n` +
      `이 키는 암호화 암호를 잊었을 때 Google Drive의 진료기록을 여는 데 씁니다.\n이 키와 클리닉 Google 계정이 있으면 기록을 열 수 있으니 금고에 보관하고, 암호화 암호와 다른 곳에 두세요.\n` +
      `새 복구 키를 발급하면 이 키는 더 이상 쓸 수 없습니다.\n`;
    if ($('#pr')) $('#pr').onclick = () => { const d = document.createElement('pre'); d.id = 'printsheet'; d.textContent = sheet; document.body.appendChild(d);
      const done = () => { d.remove(); window.removeEventListener('afterprint', done); }; window.addEventListener('afterprint', done); window.print(); setTimeout(done, 60e3); };
    $('#dl').onclick = () => { const u = URL.createObjectURL(new Blob([sheet], { type: 'text/plain;charset=utf-8' }));
      const a = document.createElement('a'); a.href = u; a.download = `Careplus-recovery-key-${day}.txt`; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 60e3); };
    $('#f').onsubmit = (e) => { e.preventDefault();
      const t = $('#t').value.toUpperCase().replace(/\s/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
      if (t.replace(/-/g, '') !== tail.replace(/-/g, '')) return ($('#e').textContent = '마지막 두 묶음이 맞지 않습니다. 적어 둔 키를 다시 확인해 주세요.');
      if (!$('#ack').checked) return ($('#e').textContent = '복구 키를 따로 보관했는지 확인해 주세요.');
      ok(); };
  });
}
/* Ask for the passphrase or the recovery key; resolves with the raw data key (caller wipes it). */
function askSecret(file, { title, intro, allowRecovery = true, startWith = 'pass' }) {
  return new Promise((ok, no) => {
    const draw = (mode) => {
      screen(`<h1>${escH(title)}</h1><p>${intro}</p>
        <form id="f">${mode === 'pass'
          ? '<label>암호화 암호<input type="password" id="p" autocomplete="current-password" required></label>'
          : '<label>복구 키 (56자, 띄어쓰기·하이픈은 상관없음)<textarea id="p" rows="3" autocomplete="off" autocapitalize="characters" spellcheck="false" required></textarea></label>'}
        <button class="primary big">확인</button><p class="err" id="e"></p></form>
        ${allowRecovery ? `<p></p><button type="button" class="link" id="sw">${mode === 'pass' ? '암호를 잊었어요 – 복구 키로 열기' : '암호화 암호로 열기'}</button>` : ''}${CANCEL}`);
      wireCancel(no);
      if (allowRecovery) $('#sw').onclick = () => draw(mode === 'pass' ? 'rk' : 'pass');
      $('#f').onsubmit = async (e) => { e.preventDefault(); $('#e').textContent = '확인 중…';
        try {
          if (mode === 'pass') ok({ raw: await unwrapRaw(file, $('#p').value), via: 'passphrase' });
          else { const rk = await parseRk($('#p').value); const raw = await unwrapRecovery(file, rk); rk.fill(0); ok({ raw, via: 'recovery' }); }
        } catch (err) { $('#e').textContent = err.message; } };
    };
    draw(startWith);
  });
}
async function putKeyfile(file) {           // replace careplus-key.json, then remove older versions Drive keeps
  const f = S.files.find((x) => x.name === KEYNAME);
  const r = f ? await drive.update(f.id, new Blob([JSON.stringify(file, null, 1)]), 'application/json')
    : await drive.create(S.folderId, KEYNAME, new Blob([JSON.stringify(file, null, 1)]), 'application/json');
  if (!f) S.files.push(r);
  S.kf = file;
  await drive.dropOldVersions(r.id);
  return r;
}
async function freshKeyfile() {
  try { const f = S.files.find((x) => x.name === KEYNAME); if (f) S.kf = JSON.parse(new TextDecoder().decode(await drive.get(f.id))); } catch (e) { if (!(e instanceof Offline)) throw e; }
  if (!S.kf) throw new Error('열쇠 파일을 읽지 못했습니다. 인터넷 연결을 확인하세요.');
  return S.kf;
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
  if (S.rotating) return { ok: false, error: '열쇠 교체 중입니다. 끝나면 저장됩니다.' };
  if (!S.py || !S.key) return { ok: true };                  // nothing opened yet: nothing to save, no status to show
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
      S.dbId = r.id; S.version = drive.tagOf ? drive.tagOf(p.data) : r.version;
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
  f.src = 'app.html?t=' + Date.now() + '#/patients';      // always the current version of the chart screen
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
    } else if (KEYOPS[m.op]) {
      if (S.busy) res = { ok: false, error: '다른 작업이 진행 중입니다.' };
      else { S.busy = true; try { res = await cancellable(KEYOPS[m.op]); } catch (e) { res = { ok: false, error: e.message }; } finally { S.busy = false; hideScreen(); } }
    } else if (m.op === 'keyInfo') {
      res = { key_id: S.keyId, key_created: S.kf && S.kf.created, recovery: !!(S.kf && S.kf.recovery),
        recovery_created: S.kf && S.kf.recovery && S.kf.recovery.created, passphrase_changed: S.kf && S.kf.rewrapped };
    }
    ev.source.postMessage({ cp: 'shell-res', id: m.id, res }, location.origin);
  }
});
/* ---------------------------------------------------------------- key management (settings, login reset) */
const needOnline = () => { if (!S.folderId) throw new Error('오프라인으로 열린 상태에서는 할 수 없습니다. 인터넷에 연결한 뒤 앱을 다시 여세요.'); };
const KEYOPS = {
  // Change the passphrase: the data key and the records stay the same; only its passphrase wrapping changes.
  async changePassphrase() {
    needOnline();
    const kf = await freshKeyfile();
    const { raw } = await askSecret(kf, { title: '암호화 암호 바꾸기', intro: '현재 암호화 암호를 입력하세요. 잊었다면 복구 키로도 됩니다.' });
    try {
      const pass = await askNewPassphrase('새 암호화 암호', '기록과 복구 키는 그대로이고, 열쇠를 감싸는 암호만 바뀝니다. 바꾼 뒤에는 옛 암호로 열리지 않습니다.');
      progress('바꾸는 중…', 60);
      await putKeyfile({ ...kf, ...(await passWrap(raw, pass)), rewrapped: new Date().toISOString() });
    } finally { raw.fill(0); }
    return { ok: true, message: '암호화 암호를 바꿨습니다.' };
  },
  // New recovery key. The old one must stop working everywhere, so the data key itself is replaced and every
  // record file on Drive (main record, daily and conflict copies) is re-encrypted with the new key.
  async reissueRecovery() {
    needOnline();
    const kf = await freshKeyfile();
    const intro = '새 복구 키를 발급하면 <b>지금 복구 키는 더 이상 쓸 수 없습니다.</b> 이를 위해 열쇠 자체를 바꾸고 Drive의 모든 기록 파일(일별 사본 포함)을 새 열쇠로 다시 암호화합니다. 암호화 암호는 그대로입니다. 현재 암호화 암호를 입력하세요.';
    let pass = null;
    await new Promise((ok, no) => {
      screen(`<h1>복구 키 새로 발급</h1><p>${intro}</p><form id="f"><label>암호화 암호<input type="password" id="p" autocomplete="current-password" required></label>
        <button class="primary big">확인</button><p class="err" id="e"></p></form>${CANCEL}`);
      wireCancel(no);
      $('#f').onsubmit = async (e) => { e.preventDefault(); $('#e').textContent = '확인 중…';
        try { const raw = await unwrapRaw(kf, $('#p').value); raw.fill(0); pass = $('#p').value; ok(); } catch (err) { $('#e').textContent = err.message; } };
    });
    await rotate(pass, '복구 키를 새로 발급했습니다. 이전 복구 키는 폐기되었습니다.');
    return { ok: true, message: '새 복구 키를 발급했습니다. 이전 복구 키는 더 이상 열리지 않습니다.' };
  },
  // Lost both the passphrase and the recovery key, but this phone still has the key: set a new passphrase and a
  // new recovery key by replacing the key and re-encrypting everything. Needs the app login password.
  async replaceKey() {
    needOnline();
    await new Promise((ok, no) => {
      screen(`<h1>열쇠 교체 (암호와 복구 키를 모두 잊었을 때)</h1>
        <p>이 아이폰이 아직 열쇠를 기억하고 있어서 가능합니다. 새 열쇠를 만들고 Drive의 모든 기록 파일을 다시 암호화한 뒤, 새 암호화 암호와 새 복구 키를 정합니다. 이전 암호와 복구 키는 더 이상 쓸 수 없습니다.</p>
        <p>본인 확인을 위해 <b>앱 로그인 비밀번호</b>를 입력하세요.</p>
        <form id="f"><label>앱 로그인 비밀번호<input type="password" id="p" autocomplete="current-password" required></label>
        <button class="primary big">확인</button><p class="err" id="e"></p></form>${CANCEL}`);
      wireCancel(no);
      $('#f').onsubmit = async (e) => { e.preventDefault(); $('#e').textContent = '확인 중…';
        const r = JSON.parse(S.py.globals.get('handle')('POST', '/api/verify-password', JSON.stringify({ 'Content-Type': 'application/json', 'X-Requested-With': 'careplus' }), JSON.stringify({ password: $('#p').value })));
        if (r.status === 200) ok(); else $('#e').textContent = r.status === 401 ? '앱에 로그인한 상태에서만 할 수 있습니다.' : r.status === 429 ? '잠시 후 다시 시도하세요 (5분).' : '비밀번호가 맞지 않습니다.'; };
    });
    const pass = await askNewPassphrase('새 암호화 암호', '새 열쇠를 감쌀 암호입니다.');
    await rotate(pass, '열쇠를 교체했습니다 (새 암호화 암호와 새 복구 키).');
    return { ok: true, message: '열쇠를 교체했습니다. 새 암호화 암호와 새 복구 키로만 열립니다.' };
  },
  // Forgot the app login password: prove you hold the encryption passphrase or recovery key, then set a new one.
  async resetLogin() {
    const kf = S.folderId ? await freshKeyfile() : S.kf;
    if (!kf) throw new Error('열쇠 파일을 확인할 수 없습니다. 인터넷 연결 후 다시 여세요.');
    const { raw, via } = await askSecret(kf, { title: '앱 로그인 비밀번호 재설정', intro: '암호화 암호나 복구 키로 본인임을 확인한 뒤 새 로그인 비밀번호를 정합니다.' });
    raw.fill(0);
    const pw = await new Promise((ok, no) => {
      screen(`<h1>새 앱 로그인 비밀번호</h1><p>매일 앱을 열 때 쓰는 비밀번호입니다. 암호화 암호와 다르게 정하세요.</p>
        <form id="f"><label>새 비밀번호 (10자 이상)<input type="password" id="n1" autocomplete="new-password" required></label>
        <label>새 비밀번호 확인<input type="password" id="n2" autocomplete="new-password" required></label>
        <button class="primary big">바꾸기</button><p class="err" id="e"></p></form>${CANCEL}`);
      wireCancel(no);
      $('#f').onsubmit = (e) => { e.preventDefault();
        if ($('#n1').value.length < 10) return ($('#e').textContent = '10자 이상으로 정해 주세요.');
        if ($('#n1').value !== $('#n2').value) return ($('#e').textContent = '두 비밀번호가 다릅니다.');
        ok($('#n1').value); };
    });
    const r = JSON.parse(S.py.globals.get('reset_login')(pw, via));
    if (!r.ok) throw new Error(r.error);
    schedule();
    return { ok: true, message: '앱 로그인 비밀번호를 바꿨습니다. 새 비밀번호로 로그인하세요.' };
  },
};

/* Replace the data key. Order matters so that an interruption never leaves a file nobody can open:
   1) the new key file is put on Drive under a separate name and the new key is kept on this phone,
   2) every record file is re-encrypted (each one opens with either key meanwhile),
   3) only then careplus-key.json is replaced and the staged file removed. Boot finishes an interrupted run. */
const KEYNEXT = 'careplus-key-next.json';
async function rotate(pass, auditNote) {
  progress('저장 중…', 5);
  clearTimeout(S.timer);
  const r = await save(); if (!r.ok) throw new Error('먼저 Drive 저장이 끝나야 합니다: ' + (r.error || ''));
  S.rotating = true;
  try {
    const raw = rand(32), keyId = hex(rand(8)), rk = rand(32);
    await showRecovery(rk, keyId);
    progress('새 열쇠를 만드는 중…', 10);
    const file = await buildKeyfile(raw, keyId, pass, rk); rk.fill(0);
    const newKey = await importData(raw); raw.fill(0);
    await idb.put('key:' + keyId, newKey);
    const staged = await drive.create(S.folderId, KEYNEXT, new Blob([JSON.stringify(file, null, 1)]), 'application/json');
    S.files.push(staged);
    await finishRotation(file, staged.id, newKey, S.key, S.keyId);
    try { S.py.globals.get('audit_note')('encryption_key_replaced', auditNote); schedule(); } catch (e) { /* the record of it is the new key file */ }
  } finally { S.rotating = false; }
  if (S.dirty) await save();
}
async function finishRotation(file, stagedId, newKey, oldKey, oldId) {
  const files = (await drive.list(S.folderId)).filter((f) => /\.cpdb$/.test(f.name));
  let i = 0;
  for (const f of files) {
    progress(`기록 파일을 새 열쇠로 다시 암호화하는 중… (${++i}/${files.length})`, 15 + Math.round(75 * i / files.length));
    const [bytes, which] = await openWith(await drive.get(f.id), [newKey, oldKey]);
    if (which === 0) { bytes.fill(0); continue; }               // done before an interruption
    const sealed = await seal(bytes, newKey); bytes.fill(0);
    const u = await drive.update(f.id, new Blob([sealed]), 'application/octet-stream');
    if (+u.size !== sealed.length) throw new Error(`${f.name}: Drive에 올라간 크기가 다릅니다. 다시 시도하세요.`);
    const [check] = await openWith(await drive.get(f.id), [newKey]); check.fill(0);   // read back: opens with the new key
    if (f.id === S.dbId) S.version = drive.tagOf ? drive.tagOf(sealed) : u.version;
    await drive.dropOldVersions(f.id);                           // earlier versions were encrypted with the old key
  }
  progress('열쇠 파일을 바꾸는 중…', 95);
  await putKeyfile(file);
  await drive.remove(stagedId); S.files = S.files.filter((x) => x.id !== stagedId);
  S.key = newKey; S.altKey = null; S.keyId = file.key_id;
  if (oldId && oldId !== file.key_id) await idb.del('key:' + oldId);
  const p = await idb.get('pending');
  if (p && p.keyId === oldId) {                                  // normally none (saved before starting); keep it, re-encrypted
    const [bytes] = await openWith(p.data, [oldKey, newKey]);
    await idb.put('pending', { ...p, keyId: file.key_id, data: await seal(bytes, newKey), base: S.version }); bytes.fill(0);
  }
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
    const [srvSrc, adSrc] = await Promise.all(['server.py', 'adapter.py'].map((f) => fetch(f, { cache: 'no-cache' }).then((r) => { if (!r.ok) throw new Error(f); return r.text(); })));
    const pyReady = (async () => {
      const py = await loadPyodide({ indexURL: new URL('py/', location.href).href });
      await py.loadPackage(['sqlite3']);
      py.runPython(adSrc);
      return py;
    })();
    let offline = false;
    if (!CFG.mockDrive && !CFG.googleClientId) throw new Error('설정 파일(config.js)에 Google Client ID가 없습니다. 설치 안내를 확인하세요.');
    let keyFileObj = null, nextObj = null, nextId = null;
    try {
      await loadGis();
      try { await signIn(false); } catch (e) { await askConnect(); }
      progress('Google Drive 확인 중…', 40);
      S.account = await drive.account(); if (S.account) localStorage.setItem('cpAccount', S.account);
      S.folderId = await drive.findFolder() || await drive.makeFolder();
      S.files = await drive.list(S.folderId);
      const kf = S.files.find((x) => x.name === KEYNAME), dbf = S.files.find((x) => x.name === DBNAME), nf = S.files.find((x) => x.name === KEYNEXT);
      if (dbf) { S.dbId = dbf.id; S.version = dbf.version; }
      if (kf) keyFileObj = JSON.parse(new TextDecoder().decode(await drive.get(kf.id)));
      else if (dbf) throw new Error('Drive에 기록 파일은 있는데 열쇠 파일(careplus-key.json)이 없습니다. 열쇠 파일을 복원해야 합니다.');
      if (nf) { nextId = nf.id; nextObj = JSON.parse(new TextDecoder().decode(await drive.get(nf.id))); }
    } catch (e) {
      if (!(e instanceof Offline)) throw e;
      offline = true;
    }
    let pend = await idb.get('pending');
    if (offline) {                                       // only the encrypted copy kept on this phone can be opened
      if (!pend) throw new Offline('인터넷에 연결되어 있지 않고, 이 기기에 임시 보관된 기록도 없습니다. 연결 후 다시 여세요.');
      S.keyId = pend.keyId; S.key = await idb.get('key:' + S.keyId); S.version = pend.base;
      if (!S.key) throw new Offline('오프라인이라 열쇠를 확인할 수 없습니다.');
    } else if (!keyFileObj) {                            // first use: passphrase, then a recovery key, then the key file
      const pass = await askNewPassphrase();
      const raw = rand(32), keyId = hex(rand(8)), rk = rand(32);
      await showRecovery(rk, keyId);
      progress('열쇠를 만드는 중…', 50);
      const file = await buildKeyfile(raw, keyId, pass, rk); rk.fill(0);
      S.key = await importData(raw); raw.fill(0); S.keyId = keyId;
      await putKeyfile(file);
      await idb.put('key:' + keyId, S.key);
    } else {
      S.kf = keyFileObj; S.keyId = keyFileObj.key_id;
      S.key = await idb.get('key:' + S.keyId);
      if (nextObj) {                                     // a key replacement was interrupted
        S.altKey = await idb.get('key:' + nextObj.key_id);
        if (!S.key || !S.altKey) throw new Error('열쇠 교체가 중간에 멈춘 상태입니다. 교체를 시작한 아이폰에서 앱을 다시 열면 자동으로 마무리됩니다. 그 아이폰이 없다면 노트북 복원 도구에 careplus-key.json과 careplus-key-next.json을 함께 쓰세요 (설치 안내 참고).');
      } else if (!S.key) {                               // a device that has not opened the records before
        const { raw, via } = await askSecret(keyFileObj, { title: '이 기기에서 기록 열기',
          intro: '처음 쓰는 기기입니다. 암호화 암호를 한 번 입력하면, 이 기기는 열쇠를 꺼낼 수 없는 형태로 기억합니다.' });
        try {
          if (via === 'recovery') {
            const pass = await askNewPassphrase('새 암호화 암호 정하기', '복구 키로 열었습니다. 잊은 암호 대신 쓸 <b>새 암호화 암호</b>를 정하세요. 옛 암호는 더 이상 쓸 수 없고, 복구 키는 그대로 쓸 수 있습니다.');
            progress('새 암호를 저장하는 중…', 50);
            await putKeyfile({ ...keyFileObj, ...(await passWrap(raw, pass)), rewrapped: new Date().toISOString() });
          }
          S.key = await importData(raw);
        } finally { raw.fill(0); }
        await idb.put('key:' + S.keyId, S.key);
      }
    }
    if (!offline) {
      await acquireLock();
      if (nextObj) { await finishRotation(nextObj, nextId, S.altKey, S.key, S.keyId); pend = await idb.get('pending'); }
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
window.CP_SHELL_TEST = { S, idb, save, drive, L, beat, parseRk, rkText, KEYOPS };   // used by automated tests only
boot();
}
