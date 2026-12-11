/* Careplus EMR - front end (vanilla JS, no build step) */
'use strict';

/* ------------------------------------------------------------ utilities */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const today = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
const nowTime = () => new Date().toTimeString().slice(0, 5);
const fmtTs = (s) => { if (!s) return ''; const d = new Date(s); return isNaN(d) ? s : d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); };
const fmtDate = (s) => { if (!s) return ''; const d = new Date(s + (s.length === 10 ? 'T12:00:00' : '')); return isNaN(d) ? s : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); };
const money = (c) => '$' + ((c || 0) / 100).toFixed(2);
const age = (dob) => { if (!dob) return ''; const b = new Date(dob + 'T12:00:00'); const n = new Date(); let a = n.getFullYear() - b.getFullYear(); if (n < new Date(n.getFullYear(), b.getMonth(), b.getDate())) a--; return a; };
const hasAllergy = (a) => !!a && !/^\s*(none|nka|nkda|no known (drug )?allergies|없음)\s*\.?\s*$/i.test(a);
const pname = (p) => `${p.last_name || ''}, ${p.first_name || ''}${p.preferred_name ? ` ("${p.preferred_name}")` : ''}`;

const STATE = { user: null, clinic: '', idle: 15, settings: null };

async function api(method, url, body) {
  const opt = { method, headers: { 'X-Requested-With': 'careplus' }, credentials: 'same-origin' };
  if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  let r;
  try { r = await fetch(url, opt); } catch (e) { throw new Error('Cannot reach the clinic server. Is the clinic computer on and the server running?'); }
  let data = null;
  try { data = await r.json(); } catch (e) { /* non-JSON */ }
  if (r.status === 401 && !url.startsWith('/api/login') && !url.startsWith('/api/station')) {
    STATE.user = null;
    if (!location.hash.startsWith('#/station')) location.hash = '#/login';
    throw new Error((data && data.error) || 'Please sign in');
  }
  if (!r.ok) throw new Error((data && data.error) || `Error ${r.status}`);
  return data;
}

function toast(msg, kind = 'ok') {
  const el = document.createElement('div');
  el.className = `banner ${kind}`;
  el.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:1.2rem;z-index:60;max-width:90vw;box-shadow:0 4px 18px rgba(0,0,0,.15);pointer-events:none';
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), kind === 'bad' ? 6000 : 2800);
}
const fail = (e) => toast(e.message || String(e), 'bad');

/* modal: returns a promise resolving to form values or null */
function modal({ title, html = '', fields = [], ok = 'OK', danger = false, cancel = 'Cancel' }) {
  return new Promise((resolve) => {
    const root = $('#modal-root');
    root.innerHTML = `<div class="modal-bg"><form class="modal">
      <h2 style="margin-top:0">${esc(title)}</h2>${html}
      <div class="grid" style="grid-template-columns:1fr">${fields.map(fieldHtml).join('')}</div>
      <div class="row end" style="margin-top:1rem">
        ${cancel ? `<button type="button" class="ghost" data-x>${esc(cancel)}</button>` : ''}
        <button type="submit" class="primary ${danger ? 'danger' : ''}">${esc(ok)}</button></div></form></div>`;
    const form = $('form', root);
    const close = (v) => { root.innerHTML = ''; resolve(v); };
    const x = $('[data-x]', root); if (x) x.onclick = () => close(null);
    form.onsubmit = (e) => {
      e.preventDefault();
      const v = readForm(form);
      for (const f of fields) if (f.req && !v[f.k]) { toast(`${f.l} is required`, 'warn'); return; }
      close(v);
    };
    const first = $('input,textarea,select', form); if (first) setTimeout(() => first.focus(), 50);
  });
}
const askPassword = (title = 'Enter your password', html = '') =>
  modal({ title, html, fields: [{ k: 'password', l: 'Password', t: 'password', req: true }], ok: 'Confirm' }).then((v) => v && v.password);

/* ------------------------------------------------------------ form helpers */
function fieldHtml(f, val) {
  const v = val ?? f.def ?? '';
  const lab = `<span>${esc(f.l)}${f.req ? ' <b class="req">*</b>' : ''}</span>`;
  const cls = `fld ${f.wide ? 'wide' : ''}`;
  const ph = f.ph ? ` placeholder="${esc(f.ph)}"` : '';
  switch (f.t) {
    case 'textarea': return `<label class="${cls}">${lab}<textarea name="${f.k}" rows="${f.rows || 3}"${ph}>${esc(v)}</textarea></label>`;
    case 'check': return `<label class="chk ${f.wide ? 'wide' : ''}"><input type="checkbox" name="${f.k}" ${v ? 'checked' : ''}><span>${esc(f.l)}</span></label>`;
    case 'select': return `<label class="${cls}">${lab}<select name="${f.k}">${(f.opts || []).map((o) => {
      const [val2, text] = Array.isArray(o) ? o : [o, o];
      return `<option value="${esc(val2)}" ${String(val2) === String(v) ? 'selected' : ''}>${esc(text)}</option>`; }).join('')}</select></label>`;
    case 'scale': return fieldHtml({ ...f, t: 'select', opts: [['', '—'], ...Array.from({ length: 11 }, (_, i) => [String(i), String(i)])] }, v);
    default: return `<label class="${cls}">${lab}<input type="${f.t || 'text'}" name="${f.k}" value="${esc(v)}"${ph}${f.t === 'number' ? ' inputmode="decimal" step="any"' : ''}${f.t === 'password' ? ' autocomplete="current-password"' : ''}></label>`;
  }
}
function readForm(root) {
  const o = {};
  $$('[name]', root).forEach((el) => { o[el.name] = el.type === 'checkbox' ? el.checked : el.value.trim(); });
  return o;
}

/* ------------------------------------------------------------ layout & routing */
function render(html, { nav = true, active = '' } = {}) {
  document.body.classList.toggle('kiosk', !nav);
  const navHtml = nav && STATE.user ? `<header class="topbar">
    <span class="brand">${esc(STATE.clinic || 'Careplus EMR')}</span>
    <a href="#/patients" class="${active === 'patients' ? 'active' : ''}">Patients</a>
    <a href="#/log" class="${active === 'log' ? 'active' : ''}">Daily log</a>
    <a href="#/receipts" class="${active === 'receipts' ? 'active' : ''}">Receipts</a>
    <a href="#/settings" class="${active === 'settings' ? 'active' : ''}">Settings</a>
    <button data-logout>Lock</button></header>` : '';
  const warn = nav && STATE.user && STATE.backupWarning && active !== 'settings'
    ? `<div class="banner warn small no-print" style="margin-bottom:1rem"><b>Backup:</b> ${esc(STATE.backupWarning)} <a href="#/settings">Open backup settings</a></div>` : '';
  $('#app').innerHTML = `${navHtml}<main>${warn}${html}</main>`;
  const lo = $('[data-logout]'); if (lo) lo.onclick = logout;
  $$('[data-print]').forEach((b) => { b.onclick = () => window.print(); });
  window.scrollTo(0, 0);
}
async function logout() {
  try { await api('POST', '/api/logout'); } catch (e) { /* ignore */ }
  STATE.user = null; location.hash = '#/login';
}

const ROUTES = [
  [/^#\/setup$/, viewSetup], [/^#\/login$/, viewLogin],
  [/^#\/patients$/, viewPatients], [/^#\/patient\/new$/, () => viewPatientForm(null)],
  [/^#\/patient\/(\d+)\/edit$/, (id) => viewPatientForm(+id)],
  [/^#\/patient\/(\d+)(?:\/(\w+))?$/, (id, tab) => viewPatient(+id, tab || 'visits')],
  [/^#\/note\/(\d+)$/, (id) => viewNote(+id)],
  [/^#\/consent\/new\/(\d+)$/, (pid) => viewConsentNew(+pid)],
  [/^#\/consent\/(\d+)$/, (id) => viewConsent(+id)],
  [/^#\/print\/(\d+)$/, (id) => viewPrint(+id)],
  [/^#\/log$/, viewLog], [/^#\/receipts$/, viewReceipts],
  [/^#\/receipt\/new(?:\/(\d+))?$/, (pid) => viewReceiptNew(pid ? +pid : null)],
  [/^#\/receipt\/(\d+)$/, (id) => viewReceipt(+id)],
  [/^#\/settings$/, viewSettings], [/^#\/audit$/, viewAudit],
];

async function router() {
  const hash = location.hash || '#/patients';
  $('#modal-root').innerHTML = '';
  stopWatch();
  if (hash.startsWith('#/station')) return viewStation();   // iPad patient station (station.js)
  if (!STATE.user && hash !== '#/login' && hash !== '#/setup') {
    const s = await api('GET', '/api/state').catch(() => null);
    if (!s) return render('<div class="center">Cannot reach the clinic server.</div>', { nav: false });
    applyState(s);
    if (s.setup_needed) { location.hash = '#/setup'; return; }
    if (!s.logged_in) { location.hash = '#/login'; return; }
  }
  for (const [rx, fn] of ROUTES) {
    const m = hash.match(rx);
    if (m) { try { await fn(...m.slice(1)); } catch (e) { fail(e); } return; }
  }
  location.hash = '#/patients';
}

/* ---- "Send to iPad" helpers (desktop side) */
let WATCH = null;
function stopWatch() { if (WATCH) { clearInterval(WATCH); WATCH = null; } }
/* poll until no open iPad task matches, then call onDone (used to refresh the page when the patient finishes) */
function watchTasks(match, onDone) {
  stopWatch();
  WATCH = setInterval(async () => {
    try {
      const d = await api('GET', '/api/station-tasks');
      if (!d.tasks.some((t) => ['queued', 'active'].includes(t.status) && match(t))) { stopWatch(); onDone(d); }
    } catch (e) { stopWatch(); }
  }, 3000);
}
async function sendToIpad(body) {
  if (window.CP_PHONE && !window.CP_PHONE.station) throw new Error('The iPad link for the phone edition is not set up yet (next update). Use “Enter manually” for now.');
  const r = await api('POST', '/api/station-tasks', body);
  toast('Sent to the iPad');
  return r;
}
const TASK_LABEL = { intake_new: 'New patient intake form', intake_update: 'Update patient information', consent: 'Consent signature',
  selfassess_pre: 'Self-assessment (before treatment)', selfassess_post: 'Self-assessment (after treatment)' };
function waitingChip(t) {
  return `<span class="chip warn">${t.status === 'active' ? 'On the iPad now' : 'Waiting for the iPad'}</span>
    <button type="button" class="linkbtn small" data-cancel-task="${t.id}">Cancel</button>`;
}
function wireCancel(root, after) {
  $$('[data-cancel-task]', root).forEach((b) => { b.onclick = async () => {
    try { await api('POST', `/api/station-tasks/${b.dataset.cancelTask}/cancel`); after(); } catch (e) { fail(e); } }; });
}

function applyState(s) {
  STATE.user = s.user || null; STATE.clinic = s.clinic_name || ''; STATE.idle = s.idle_minutes || 15;
  STATE.backupWarning = s.backup_warning || null;
}

/* idle lock + keep-alive while someone is actively using the screen */
let lastActivity = Date.now(), lastPing = Date.now();
['pointerdown', 'keydown', 'scroll', 'touchstart'].forEach((ev) => window.addEventListener(ev, () => { lastActivity = Date.now(); }, { passive: true }));
setInterval(() => {
  if (!STATE.user) return;
  const idleMs = Date.now() - lastActivity;
  if (location.hash.startsWith('#/station')) return;
  if (idleMs > STATE.idle * 60000) { toast('Locked after inactivity', 'warn'); logout(); return; }
  if (idleMs < 60000 && Date.now() - lastPing > 120000) { lastPing = Date.now(); api('GET', '/api/state').then(applyState).catch(() => {}); }
}, 20000);

window.addEventListener('hashchange', router);
window.addEventListener('DOMContentLoaded', router);

/* ------------------------------------------------------------ setup / login */
function viewSetup() {
  render(`<div class="card" style="max-width:560px;margin:2rem auto">
    <h1>Set up Careplus EMR</h1>
    <p class="muted">This creates the practitioner account. Your name, credentials and licence number appear on every signed note and receipt.</p>
    <form id="f" class="grid" style="grid-template-columns:1fr">
      ${fieldHtml({ k: 'clinic_name', l: 'Clinic name', def: 'Coquitlam Careplus Acupuncture Clinic' })}
      ${fieldHtml({ k: 'name', l: 'Practitioner full name', req: true })}
      ${fieldHtml({ k: 'credentials', l: 'Credentials', def: 'R.TCM.P., R.Ac.' })}
      ${fieldHtml({ k: 'licence_no', l: 'CCHPBC licence number', req: true })}
      ${fieldHtml({ k: 'password', l: 'Password (at least 10 characters)', t: 'password', req: true })}
      ${fieldHtml({ k: 'password2', l: 'Repeat password', t: 'password', req: true })}
      <button class="primary">Create account</button></form></div>`, { nav: false });
  $('#f').onsubmit = async (e) => {
    e.preventDefault();
    const v = readForm(e.target);
    if (v.password !== v.password2) return toast('Passwords do not match', 'warn');
    try { await api('POST', '/api/setup', v); STATE.user = null; location.hash = '#/patients'; } catch (err) { fail(err); }
  };
}
function viewLogin() {
  render(`<div class="card" style="max-width:420px;margin:3rem auto">
    <h1>${esc(STATE.clinic || 'Careplus EMR')}</h1>
    <form id="f" class="grid" style="grid-template-columns:1fr">
      ${fieldHtml({ k: 'password', l: 'Password', t: 'password', req: true })}
      <button class="primary">Unlock</button></form>
      ${window.CP_PHONE ? '<p class="small" style="margin-bottom:0"><a href="#" id="forgot">Forgot password? · 비밀번호를 잊었어요</a></p>' : ''}</div>`, { nav: false });
  if (window.CP_PHONE) $('#forgot').onclick = async (e) => {
    e.preventDefault();
    const r = await window.CP_PHONE.shell('resetLogin');
    if (r && r.ok) toast(r.message, 'ok'); else if (r && r.error && r.error !== '취소했습니다.') toast(r.error, 'bad');
  };
  $('#f').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('POST', '/api/login', readForm(e.target));
      applyState(await api('GET', '/api/state'));
      location.hash = '#/patients';
    } catch (err) { fail(err); }
  };
  setTimeout(() => { const i = $('input'); if (i) i.focus(); }, 50);
}
/* Patient mode: the device shows one patient-facing screen until the practitioner unlocks it. */
/* ------------------------------------------------------------ patients */
async function viewPatients() {
  render(`<div class="row"><h1 style="margin:0">Patients</h1><span class="spacer"></span>
      ${window.CP_PHONE ? '<a class="btn primary" href="#/patient/new">+ New patient</a>' : '<button class="primary" id="intake">+ New patient – intake on iPad</button><a class="btn" href="#/patient/new">Enter manually</a>'}</div>
    <div id="queue" style="margin-top:1rem"></div>
    <div class="card" style="margin-top:1rem">
      <div class="row"><input type="search" id="q" placeholder="Search name, phone, date of birth" style="flex:1">
      <label class="chk"><input type="checkbox" id="all"> Include archived</label></div>
      <div id="list" style="margin-top:.5rem"><p class="muted">Loading…</p></div></div>`, { active: 'patients' });
  const load = async () => {
    const q = $('#q').value.trim();
    const d = await api('GET', `/api/patients?q=${encodeURIComponent(q)}${$('#all').checked ? '&all=1' : ''}`);
    $('#list').innerHTML = d.patients.length ? d.patients.map((p) => `
      <div class="list-item" data-id="${p.id}">
        <div style="flex:1"><b>${esc(pname(p))}</b> ${p.archived ? '<span class="chip">Archived</span>' : ''}
          <div class="small muted">DOB ${esc(p.dob)} (${age(p.dob)}) · ${esc(p.phone || 'no phone')}${hasAllergy(p.allergies) ? ` · <span class="allergy">Allergies</span>` : ''}</div></div>
        <div class="small muted" style="text-align:right">${p.last_visit ? 'Last visit ' + fmtDate(p.last_visit) : 'No visits yet'}<br>
          ${p.signed_consents ? '<span class="chip ok">Consent on file</span>' : '<span class="chip bad">No signed consent</span>'}</div>
      </div>`).join('') : '<p class="muted">No patients found.</p>';
    $$('.list-item').forEach((el) => { el.onclick = () => { location.hash = `#/patient/${el.dataset.id}`; }; });
  };
  const loadQueue = async () => {
    const [t, i] = await Promise.all([api('GET', '/api/station-tasks'), api('GET', '/api/intakes')]);
    const open = t.tasks.filter((x) => ['queued', 'active'].includes(x.status));
    const paired = t.stations.some((x) => !x.revoked_at);
    $('#queue').innerHTML = (!paired && !window.CP_PHONE ? `<div class="banner warn small">No iPad is registered yet. On the iPad, open this app's address followed by <b>/#/station</b> and register it with your password.</div>` : '')
      + (open.length ? `<div class="card"><div class="section-title" style="margin-top:0">iPad queue</div>${open.map((x) => `<div class="row" style="padding:.3rem 0">
          <span>${esc(TASK_LABEL[x.kind])}${x.first_name ? ` – ${esc(x.first_name)} ${esc(x.last_name)}` : ''}</span><span class="spacer"></span>${waitingChip(x)}</div>`).join('')}</div>` : '')
      + (i.pending.length ? `<div class="card"><div class="section-title" style="margin-top:0">Intake forms to review</div>${i.pending.map((x) => `<div class="list-item" data-pp="${x.patient_id}">
          <div style="flex:1"><b>${esc(x.last_name)}, ${esc(x.first_name)}</b> <span class="small muted">DOB ${esc(x.dob)} · ${x.kind === 'intake_new' ? 'new patient' : 'updated information'} · ${fmtTs(x.submitted_at)}</span>
          ${x.possible_duplicate ? ' <span class="chip bad">Possible duplicate</span>' : ''}</div><span class="chip warn">Review</span></div>`).join('')}</div>` : '');
    wireCancel($('#queue'), () => loadQueue().catch(fail));
    $$('[data-pp]', $('#queue')).forEach((el) => { el.onclick = () => { location.hash = `#/patient/${el.dataset.pp}/profile`; }; });
    if (open.length) watchTasks(() => true, () => { loadQueue().catch(fail); load().catch(fail); });
  };
  if ($('#intake')) $('#intake').onclick = async () => { try { await sendToIpad({ kind: 'intake_new' }); loadQueue(); } catch (e) { fail(e); } };
  let t; $('#q').oninput = () => { clearTimeout(t); t = setTimeout(() => load().catch(fail), 250); };
  $('#all').onchange = () => load().catch(fail);
  await Promise.all([load(), loadQueue()]);
}

const PATIENT_FORM = [
  { title: 'Identification (Record-Keeping 1.2.1)', fields: [
    { k: 'first_name', l: 'First name', req: true }, { k: 'last_name', l: 'Last name', req: true },
    { k: 'preferred_name', l: 'Preferred name' }, { k: 'dob', l: 'Date of birth', t: 'date', req: true },
    { k: 'sex', l: 'Sex', t: 'select', opts: ['', 'Female', 'Male', 'Intersex', 'Prefer not to say'] },
    { k: 'gender', l: 'Gender identity' }, { k: 'pronouns', l: 'Pronouns' } ] },
  { title: 'Contact', fields: [
    { k: 'phone', l: 'Phone', t: 'tel' }, { k: 'email', l: 'Email', t: 'email' }, { k: 'address', l: 'Address', wide: true },
    { k: 'emergency_name', l: 'Emergency contact name' }, { k: 'emergency_relationship', l: 'Relationship' },
    { k: 'emergency_phone', l: 'Emergency contact phone', t: 'tel' } ] },
  { title: 'Referral (1.2.2)', fields: [
    { k: 'referring_practitioner', l: 'Referring practitioner / licensee' }, { k: 'family_physician', l: 'Family physician' },
    { k: 'referring_details', l: 'Referral details / referring diagnosis', t: 'textarea', wide: true, rows: 2 } ] },
  { title: 'Health information as reported by the patient (1.2.4)', fields: [
    { k: 'allergies', l: 'Allergies (write "NKA" if none)', t: 'textarea', rows: 2, wide: true },
    { k: 'medications', l: 'Medications and supplements', t: 'textarea', rows: 2, wide: true },
    { k: 'current_conditions', l: 'Current health conditions', t: 'textarea', rows: 2, wide: true },
    { k: 'medical_history', l: 'Past medical history', t: 'textarea', rows: 3, wide: true },
    { k: 'surgeries', l: 'Surgeries / injuries / hospitalizations', t: 'textarea', rows: 2, wide: true },
    { k: 'risk_factors', l: 'Risk factors (pacemaker, anticoagulants, bleeding disorder, diabetes, epilepsy, immunosuppression, needle phobia/fainting, metal allergy…)', t: 'textarea', rows: 2, wide: true },
    { k: 'pregnancy_status', l: 'Pregnancy / breastfeeding status (if applicable)' } ] },
  { title: 'Administrative (not clinical)', fields: [
    { k: 'insurance_notes', l: 'Insurance (e.g., ICBC claim #, extended health plan)', t: 'textarea', rows: 2, wide: true },
    { k: 'admin_notes', l: 'Admin notes', t: 'textarea', rows: 2, wide: true } ] },
];

async function viewPatientForm(id) {
  const p = id ? (await api('GET', `/api/patients/${id}`)).patient : {};
  render(`<h1>${id ? 'Edit patient' : 'New patient'}</h1>
    ${id ? '<div class="banner info small">Changes are saved as a new version. The previous version is kept in the profile history.</div>' : ''}
    <form id="f">${PATIENT_FORM.map((s) => `<div class="card"><div class="section-title" style="margin-top:0">${esc(s.title)}</div>
      <div class="grid">${s.fields.map((f) => fieldHtml(f, p[f.k])).join('')}</div></div>`).join('')}
      <div class="sticky-actions row end"><a class="btn ghost" href="${id ? `#/patient/${id}/profile` : '#/patients'}">Cancel</a>
      <button class="primary">Save</button></div></form>`, { active: 'patients' });
  $('#f').onsubmit = async (e) => {
    e.preventDefault();
    const v = readForm(e.target);
    try {
      if (id) { await api('PUT', `/api/patients/${id}`, v); toast('Saved'); location.hash = `#/patient/${id}/profile`; }
      else { const r = await api('POST', '/api/patients', v); location.hash = `#/patient/${r.id}`; }
    } catch (err) { fail(err); }
  };
}

function patientHeader(p, consents) {
  const signed = (consents || []).filter((c) => c.status === 'signed');
  return `<div class="card"><div class="phead">
      <span class="name">${esc(pname(p))}</span>
      <span class="muted">DOB ${esc(p.dob)} · ${age(p.dob)} y${p.sex ? ' · ' + esc(p.sex) : ''}${p.pronouns ? ' · ' + esc(p.pronouns) : ''}</span>
      ${p.archived ? '<span class="chip">Archived</span>' : ''}
      ${consents ? (signed.length ? '<span class="chip ok">Consent signed</span>' : '<span class="chip bad">No signed consent</span>') : ''}</div>
    <div class="small" style="margin-top:.35rem"><span class="allergy">Allergies:</span> ${esc(p.allergies || 'not recorded')}
      ${p.risk_factors ? ` · <b>Risk factors:</b> ${esc(p.risk_factors)}` : ''}</div></div>`;
}

async function viewPatient(id, tab) {
  const d = await api('GET', `/api/patients/${id}`);
  const p = d.patient;
  const tabs = [['visits', 'Visits'], ['profile', 'Profile'], ['consents', 'Consents'], ['docs', 'Documents'], ['comms', 'Communications'], ['billing', 'Appts & receipts'], ['access', 'Access log']];
  render(`<div class="row no-print"><a href="#/patients">← Patients</a><span class="spacer"></span>
      <a class="btn ghost" href="#/print/${id}">Print / copy of record</a></div>
    ${patientHeader(p, d.consents)}
    <nav class="tabs">${tabs.map(([k, l]) => `<a href="#/patient/${id}/${k}" class="${k === tab ? 'active' : ''}">${l}</a>`).join('')}</nav>
    <div id="tab"></div>`, { active: 'patients' });
  const el = $('#tab');
  if (tab === 'visits') return tabVisits(el, d);
  if (tab === 'profile') return tabProfile(el, d);
  if (tab === 'consents') return tabConsents(el, d);
  if (tab === 'comms') return tabComms(el, d);
  if (tab === 'docs') return tabDocs(el, d);
  if (tab === 'billing') return tabBilling(el, d);
  if (tab === 'access') return tabAccess(el, d);
}

function tabVisits(el, d) {
  const p = d.patient;
  const hasInitial = d.notes.some((n) => n.note_type === 'initial');
  el.innerHTML = `<div class="row" style="margin-bottom:1rem">
      <button class="${hasInitial ? '' : 'primary'}" data-new="initial">+ Initial assessment</button>
      <button class="${hasInitial ? 'primary' : ''}" data-new="followup">+ Follow-up treatment</button>
      <input type="date" id="vdate" value="${today()}" style="width:auto"></div>
    ${d.consents.some((c) => c.status === 'signed') ? '' : `<div class="banner bad">No signed treatment consent on file. Informed Consent 1.7 requires a signed (or electronic) consent before the initial treatment. <a href="#/consent/new/${p.id}">Prepare consent</a></div>`}
    <div id="trend"></div>
    <div class="card">${d.notes.length ? `<table><thead><tr><th>Date</th><th>Type</th><th>Summary</th><th>Status</th></tr></thead><tbody>
      ${d.notes.map((n) => `<tr class="click" data-id="${n.id}"><td>${fmtDate(n.visit_date)}</td>
        <td>${n.note_type === 'initial' ? 'Initial assessment' : 'Follow-up'}</td><td>${esc((n.summary || '').slice(0, 90))}</td>
        <td>${noteChip(n)}${n.adverse_open ? ' <span class="chip bad">Discomfort – action not recorded</span>' : ''}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No visit notes yet.</p>'}</div>`;
  trendCard($('#trend', el), p.id).catch(fail);
  $$('[data-new]', el).forEach((b) => { b.onclick = async () => {
    try { const r = await api('POST', `/api/patients/${p.id}/notes`, { note_type: b.dataset.new, visit_date: $('#vdate').value || today() }); location.hash = `#/note/${r.id}`; } catch (e) { fail(e); }
  }; });
  $$('tr.click', el).forEach((tr) => { tr.onclick = () => { location.hash = `#/note/${tr.dataset.id}`; }; });
}
const noteChip = (n) => n.status === 'signed'
  ? `<span class="chip ok">Signed${n.version > 1 ? ` · amended v${n.version}` : ''}</span>`
  : (n.version > 1 ? '<span class="chip warn">Amendment draft</span>' : '<span class="chip warn">Draft – not signed</span>');

async function tabProfile(el, d) {
  const p = d.patient;
  const hist = await api('GET', `/api/patients/${p.id}/history`);
  const openUpd = (d.open_tasks || []).find((t) => t.kind === 'intake_update');
  const pending = (d.intakes || []).filter((i) => !i.reviewed_at);
  el.innerHTML = `<div class="row" style="margin-bottom:1rem"><a class="btn primary" href="#/patient/${p.id}/edit">Edit profile</a>
      ${openUpd ? waitingChip(openUpd) : '<button id="sendupd">Send to iPad – patient reviews/updates</button>'}
      <button id="rev" class="ghost">Health info reviewed today – no changes</button><span class="spacer"></span>
      <button class="ghost" id="arch">${p.archived ? 'Un-archive' : 'Archive patient'}</button></div>
    ${pending.map((i) => { const ko = Object.entries(i.data.fields || {}).filter(([, v]) => /[\u3131-\u318E\uAC00-\uD7A3]/.test(v)).map(([k]) => k);
      return `<div class="banner warn"><b>Patient-entered intake form to review</b> – ${i.kind === 'intake_new' ? 'new patient' : 'updated information'}, submitted ${fmtTs(i.submitted_at)}.
      ${ko.length ? `<br><b>Korean text in:</b> ${esc(ko.join(', '))} – confirm with the patient and enter it in English (Edit profile).` : ''}
      ${i.possible_duplicate ? '<br><b>A patient with the same name and date of birth already exists.</b> Check for a duplicate record.' : ''}
      <div class="row" style="margin-top:.5rem"><button class="primary" data-review="${i.id}">Mark reviewed</button><a class="btn ghost" href="#/patient/${p.id}/edit">Edit profile</a></div></div>`; }).join('')}
    <div class="banner info small">Health information last updated or reviewed: <b>${fmtTs(p.health_updated_at)}</b>.
      Keep health information current as of the last visit.</div>
    ${PATIENT_FORM.map((s) => `<div class="card"><div class="section-title" style="margin-top:0">${esc(s.title)}</div><dl class="kv">
      ${s.fields.map((f) => `<dt>${esc(f.l)}</dt><dd>${esc(p[f.k]) || '<span class="muted">—</span>'}</dd>`).join('')}</dl></div>`).join('')}
    <div class="card"><div class="section-title" style="margin-top:0">Profile change history</div>
      ${hist.versions.length ? hist.versions.map((v) => `<details style="margin:.4rem 0"><summary>${fmtTs(v.replaced_at)} – changed: ${esc(v.changed_fields.join(', '))} (by ${esc(v.replaced_by)})</summary>
        <dl class="kv small" style="margin-top:.5rem">${v.changed_fields.map((k) => `<dt>Previous ${esc(k)}</dt><dd>${esc(v.data[k]) || '—'}</dd>`).join('')}</dl></details>`).join('') : '<p class="muted">No changes since the profile was created.</p>'}
      ${(d.intakes || []).length ? `<div class="section-title">Intake forms submitted by the patient</div>${d.intakes.map((i) => `<details style="margin:.4rem 0"><summary>${fmtTs(i.submitted_at)} – ${i.kind === 'intake_new' ? 'new patient' : 'update'}${i.lang === 'ko' ? ' (Korean)' : i.lang === 'bi' ? ' (English/Korean form)' : ''} – ${i.reviewed_at ? `reviewed ${fmtTs(i.reviewed_at)}` : 'not reviewed'}</summary>
        <dl class="kv small" style="margin-top:.5rem">${Object.entries(i.data.fields || {}).filter(([, v]) => v).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}<dt>Privacy notice</dt><dd>${i.privacy_ack ? 'Acknowledged' : '—'}</dd></dl></details>`).join('')}` : ''}
      <p class="small muted">Created ${fmtTs(p.created_at)}</p></div>`;
  $('#rev').onclick = async () => { try { await api('POST', `/api/patients/${p.id}/health-reviewed`); toast('Recorded'); viewPatient(p.id, 'profile'); } catch (e) { fail(e); } };
  const su = $('#sendupd');
  if (su) su.onclick = async () => { try { await sendToIpad({ kind: 'intake_update', patient_id: p.id }); viewPatient(p.id, 'profile'); } catch (e) { fail(e); } };
  wireCancel(el, () => viewPatient(p.id, 'profile'));
  $$('[data-review]', el).forEach((b) => { b.onclick = async () => { try { await api('POST', `/api/intakes/${b.dataset.review}/review`); viewPatient(p.id, 'profile'); } catch (e) { fail(e); } }; });
  if (openUpd) watchTasks((t) => t.id === openUpd.id, () => viewPatient(p.id, 'profile'));
  $('#arch').onclick = async () => {
    if (!p.archived && !confirm('Archive this patient? Records are kept (16-year retention); the patient is only hidden from the default list.')) return;
    try { await api('POST', `/api/patients/${p.id}/archive`, { archived: !p.archived }); viewPatient(p.id, 'profile'); } catch (e) { fail(e); }
  };
}

const CONSENT_STATUS = { pending: ['warn', 'Waiting for signature'], signed: ['ok', 'Signed'], refused: ['bad', 'Declined'], withdrawn: ['bad', 'Withdrawn'], cancelled: ['', 'Not completed'] };
const consentChip = (s) => { const [k, l] = CONSENT_STATUS[s] || ['', s]; return `<span class="chip ${k}">${l}</span>`; };

function tabConsents(el, d) {
  el.innerHTML = `<div class="row" style="margin-bottom:1rem"><a class="btn primary" href="#/consent/new/${d.patient.id}">+ New consent (sign on iPad)</a></div>
    <div class="card">${d.consents.length ? `<table><thead><tr><th>Consent</th><th>Status</th><th>Signed by</th><th>Date</th></tr></thead><tbody>
    ${d.consents.map((c) => `<tr class="click" data-id="${c.id}"><td>${esc(c.title)}</td><td>${consentChip(c.status)}</td>
      <td>${esc(c.signer_name || '')}${c.signer_role && c.signer_role !== 'patient' ? ` <span class="small muted">(${esc(c.signer_role.replace(/_/g, ' '))})</span>` : ''}</td>
      <td>${fmtTs(c.signed_at || c.updated_at)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No consent records.</p>'}</div>`;
  $$('tr.click', el).forEach((tr) => { tr.onclick = () => { location.hash = `#/consent/${tr.dataset.id}`; }; });
}

function tabComms(el, d) {
  const p = d.patient;
  el.innerHTML = `<div class="card"><div class="section-title" style="margin-top:0">Add a record</div>
      <p class="small muted">Correspondence with patients, practitioners and insurers (1.2.3), and every disclosure of patient information (4.5). Entries cannot be edited or deleted.</p>
      <form id="cf" class="grid">
        ${fieldHtml({ k: 'kind', l: 'Type', t: 'select', opts: [['correspondence', 'Correspondence / report'], ['disclosure', 'Disclosure of information']] })}
        ${fieldHtml({ k: 'comm_date', l: 'Date', t: 'date', def: today() })}
        ${fieldHtml({ k: 'party', l: 'With / disclosed to', req: true, ph: 'e.g., ICBC adjuster J. Smith; Dr. Lee (GP)' })}
        ${fieldHtml({ k: 'method', l: 'Method', ph: 'phone, email, fax, letter, portal' })}
        ${fieldHtml({ k: 'summary', l: 'Summary / what was shared', t: 'textarea', wide: true, req: true })}
        ${fieldHtml({ k: 'purpose', l: 'Purpose and authority (consent on file, legal requirement…) – required for disclosures', t: 'textarea', wide: true, rows: 2 })}
        <div class="wide row end"><button class="primary">Add record</button></div></form></div>
    <div class="card">${d.comms.length ? `<table><thead><tr><th>Date</th><th>Type</th><th>Party</th><th>Summary</th></tr></thead><tbody>
      ${d.comms.map((c) => `<tr><td>${fmtDate(c.comm_date)}</td><td>${c.kind === 'disclosure' ? '<span class="chip warn">Disclosure</span>' : 'Correspondence'}</td>
        <td>${esc(c.party)}<div class="small muted">${esc(c.method || '')}</div></td>
        <td class="pre">${esc(c.summary)}${c.purpose ? `<div class="small muted">Purpose: ${esc(c.purpose)}</div>` : ''}<div class="small muted">Recorded ${fmtTs(c.recorded_at)}</div></td></tr>`).join('')}
      </tbody></table>` : '<p class="muted">No records.</p>'}</div>`;
  $('#cf').onsubmit = async (e) => {
    e.preventDefault();
    try { await api('POST', `/api/patients/${p.id}/comms`, readForm(e.target)); toast('Added'); viewPatient(p.id, 'comms'); } catch (err) { fail(err); }
  };
}

async function tabBilling(el, d) {
  const p = d.patient;
  const [a, r] = await Promise.all([api('GET', `/api/appointments?patient_id=${p.id}`), api('GET', `/api/receipts?patient_id=${p.id}`)]);
  el.innerHTML = `<div class="banner info small">Appointment log and billing records are kept separately from the health record (Record-Keeping 1.5).</div>
    <div class="row" style="margin-bottom:1rem"><a class="btn primary" href="#/receipt/new/${p.id}">+ New receipt</a><a class="btn" href="#/log">Open daily log</a></div>
    <div class="card"><h3 style="margin-top:0">Appointments</h3>${a.appointments.length ? `<table><tbody>${a.appointments.slice().reverse().map((x) =>
      `<tr><td>${fmtDate(x.appt_date)} ${esc(x.appt_time || '')}</td><td>${esc(x.treatment || '')}</td><td>${apptChip(x.status)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">None.</p>'}</div>
    <div class="card"><h3 style="margin-top:0">Receipts</h3>${r.receipts.length ? `<table><tbody>${r.receipts.map((x) =>
      `<tr class="click" data-id="${x.id}"><td>${esc(x.receipt_no)}</td><td>${fmtDate(x.service_date)}</td><td>${money(x.total_cents)}</td><td>${x.status === 'void' ? '<span class="chip bad">Void</span>' : ''}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">None.</p>'}</div>`;
  $$('tr.click', el).forEach((tr) => { tr.onclick = () => { location.hash = `#/receipt/${tr.dataset.id}`; }; });
}

async function tabAccess(el, d) {
  const a = await api('GET', `/api/audit?patient_id=${d.patient.id}&limit=1000`);
  el.innerHTML = `<div class="card"><p class="small muted">Every view, change, signature, export and disclosure for this patient. This log cannot be edited.</p>
    <table><thead><tr><th>When</th><th>Action</th><th>By</th><th>Details</th></tr></thead><tbody>
    ${a.audit.map((x) => `<tr><td class="small">${fmtTs(x.ts)}</td><td>${esc(x.action.replace(/_/g, ' '))}</td><td class="small">${esc(x.actor || '')}<div class="muted">${esc(x.ip || '')}</div></td><td class="small">${esc(x.details || '')}</td></tr>`).join('')}
    </tbody></table></div>`;
}

/* ------------------------------------------------------------ visit notes */
const NOTE_SECTIONS = [
  { title: 'Subjective', fields: [
    { k: 'chief_complaint', l: 'Chief complaint / reason for visit', t: 'textarea', rows: 2, req: 'both', wide: true },
    { k: 'hpi', l: 'History of present complaint (onset, duration, mechanism, aggravating / relieving factors, prior care)', t: 'textarea', rows: 4, only: 'initial', wide: true },
    { k: 'interval_history', l: 'Changes since last visit (response to last treatment, new symptoms or events)', t: 'textarea', rows: 3, only: 'followup', req: 'followup', wide: true },
    { k: 'tcm_inquiry', l: 'TCM inquiry (sleep, appetite, digestion, stool/urine, thermal, sweating, thirst, emotions, menstruation)', t: 'textarea', rows: 3, wide: true },
    { k: 'body_map', l: 'Body chart – symptom locations', t: 'bodymap', wide: true },
    { k: 'pain_location', l: 'Symptom description (pain, tenderness, radiation, numbness – location and pattern)', t: 'textarea', rows: 2, wide: true },
    { k: 'pain_pre', l: 'Severity before treatment (0–10)', t: 'scale' },
    { k: 'health_reviewed', l: 'Medical history, medications, allergies and risk factors reviewed with the patient today (profile updated if anything changed)', t: 'check', wide: true } ] },
  { title: 'Objective', fields: [
    { k: 'tongue', l: 'Tongue' }, { k: 'pulse', l: 'Pulse' }, { k: 'bp', l: 'Blood pressure', ph: '120/80' }, { k: 'hr', l: 'Heart rate' },
    { k: 'palpation', l: 'Palpation / tenderness', t: 'textarea', rows: 2, wide: true },
    { k: 'rom', l: 'Range of motion / orthopedic or other tests', t: 'textarea', rows: 2, wide: true },
    { k: 'other_findings', l: 'Other findings / observation', t: 'textarea', rows: 2, wide: true } ] },
  { title: 'Assessment', fields: [
    { k: 'working_dx', l: 'Working diagnosis', t: 'textarea', rows: 2, req: 'both', wide: true },
    { k: 'tcm_pattern', l: 'TCM pattern differentiation', t: 'textarea', rows: 2, wide: true },
    { k: 'progress', l: 'Progress toward treatment goals', t: 'textarea', rows: 2, only: 'followup', wide: true },
    { k: 'red_flags', l: 'Red flags / contraindications considered; referral made (if any)', t: 'textarea', rows: 2, wide: true } ] },
  { title: 'Treatment plan', fields: [
    { k: 'treatment_plan', l: 'Treatment plan (goals, frequency, expected number of visits, re-assessment point)', t: 'textarea', rows: 3, only: 'initial', req: 'initial', wide: true },
    { k: 'plan_changes', l: 'Changes to the treatment plan (leave blank if none)', t: 'textarea', rows: 2, only: 'followup', wide: true },
    { k: 'consent_today', l: 'Patient\'s ongoing consent confirmed for today\'s treatment (renewed / re-discussed if the plan changed)', t: 'check', wide: true },
    { k: 'consent_note', l: 'Consent discussion today (questions, concerns, how addressed, express consent for draping / sensitive areas)', t: 'textarea', rows: 2, wide: true } ] },
  { title: 'Treatment provided', fields: [
    { k: 'points', l: 'Acupuncture points', t: 'points', wide: true },
    { k: 'position', l: 'Patient position', t: 'select', opts: ['', 'Supine', 'Prone', 'Side-lying', 'Seated', 'Combination'] },
    { k: 'needle_spec', l: 'Needles (gauge × length, brand)', ph: '0.25 × 40 mm' },
    { k: 'needles_in', l: 'Needles inserted', t: 'number' }, { k: 'needles_out', l: 'Needles removed', t: 'number' },
    { k: 'retention_min', l: 'Retention (minutes)', t: 'number' },
    { k: 'e_stim', l: 'Electro-acupuncture (points, frequency, intensity, duration)', t: 'textarea', rows: 2, wide: true },
    { k: 'cupping', l: 'Cupping (type, area, duration)' }, { k: 'moxa', l: 'Moxibustion / heat (type, area)' },
    { k: 'gua_sha', l: 'Gua sha (area)' }, { k: 'tuina', l: 'Tui Na / manual therapy (area, technique)' },
    { k: 'herbal', l: 'Herbal prescription (formula, dose, duration)', t: 'textarea', rows: 2, wide: true },
    { k: 'other_tx', l: 'Other treatment / education given', t: 'textarea', rows: 2, wide: true } ] },
  { title: 'Response to treatment', fields: [
    { k: 'response', l: 'Response to treatment', t: 'textarea', rows: 2, req: 'both', wide: true },
    { k: 'pain_post', l: 'Severity after treatment (0–10)', t: 'scale' },
    { k: 'adverse', l: 'Adverse events (fainting, bleeding, bruising, burns…) and action taken', t: 'textarea', rows: 2, wide: true } ] },
  { title: 'Follow-up', fields: [
    { k: 'recommendations', l: 'Follow-up recommendations / home care', t: 'textarea', rows: 2, req: 'both', wide: true },
    { k: 'next_visit', l: 'Next visit', ph: 'e.g., 1 week' } ] },
];
const fieldsFor = (type) => NOTE_SECTIONS.map((s) => ({ ...s, fields: s.fields.filter((f) => !f.only || f.only === type) }));

function pointsHtml(rows) {
  rows = rows && rows.length ? rows : [{}];
  return `<div class="fld wide"><span>Acupuncture points (side, technique)</span><table class="points acu-points"><thead><tr><th style="width:38%">Point</th><th style="width:16%">Side</th><th>Technique / notes</th><th></th></tr></thead>
    <tbody id="ptbody">${rows.map(pointRow).join('')}</tbody></table>
    <div><button type="button" class="ghost" id="addpt" style="margin-top:.4rem">+ Add point</button></div></div>`;
}
function pointRow(r = {}) {
  return `<tr><td><input type="text" data-p="point" value="${esc(r.point)}" placeholder="LI4" autocapitalize="characters"></td>
    <td><select data-p="side">${['Bil', 'L', 'R', '—'].map((s) => `<option ${s === (r.side || 'Bil') ? 'selected' : ''}>${s}</option>`).join('')}</select></td>
    <td><input type="text" data-p="notes" value="${esc(r.notes)}" placeholder="even, De Qi, retained"></td>
    <td><button type="button" class="linkbtn" data-rm>✕</button></td></tr>`;
}
function readPoints(root) {
  return $$('#ptbody tr', root).map((tr) => ({ point: $('[data-p=point]', tr).value.trim(), side: $('[data-p=side]', tr).value, notes: $('[data-p=notes]', tr).value.trim() }))
    .filter((r) => r.point);
}

function renderNoteData(type, data) {
  return fieldsFor(type).map((s) => {
    const items = s.fields.map((f) => {
      const v = data[f.k];
      if (f.t === 'points') {
        if (!v || !v.length) return '';
        return `<dt>${esc(f.l)}</dt><dd>${v.map((r) => `${esc(r.point)} (${esc(r.side)})${r.notes ? ' – ' + esc(r.notes) : ''}`).join('<br>')}</dd>`;
      }
      if (f.t === 'check') return v ? `<dt>✓</dt><dd>${esc(f.l)}</dd>` : '';
      if (f.t === 'bodymap') return Array.isArray(v) && v.length ? `<dt>${esc(f.l)}</dt><dd>${bodyMapHtml(f.k, v, { small: true })}</dd>` : '';
      if (v === undefined || v === null || v === '') return '';
      return `<dt>${esc(f.l)}</dt><dd>${esc(v)}</dd>`;
    }).join('');
    return items ? `<div class="section-title">${esc(s.title)}</div><dl class="kv">${items}</dl>` : '';
  }).join('');
}

function missingFields(type, data) {
  const miss = [];
  fieldsFor(type).forEach((s) => s.fields.forEach((f) => {
    if (f.req && (f.req === 'both' || f.req === type) && !String(data[f.k] || '').trim()) miss.push(f.l);
  }));
  const tx = ['points', 'e_stim', 'cupping', 'moxa', 'gua_sha', 'tuina', 'herbal', 'other_tx'];
  if (!tx.some((k) => (Array.isArray(data[k]) ? data[k].length : String(data[k] || '').trim()))) miss.push('Treatment provided (at least one entry)');
  return miss;
}
function noteWarnings(data) {
  const w = [];
  if (data.needles_in !== undefined && data.needles_in !== '' && String(data.needles_in) !== String(data.needles_out || '')) w.push(`Needle count does not match: ${data.needles_in} inserted, ${data.needles_out || 0} removed.`);
  if (!data.consent_today) w.push('Ongoing consent for today\'s treatment is not confirmed.');
  if (!data.health_reviewed) w.push('Health history / medications / allergies not marked as reviewed today.');
  return w;
}

async function viewNote(id) {
  const d = await api('GET', `/api/notes/${id}`);
  const n = d.note, p = d.patient;
  const title = n.note_type === 'initial' ? 'Initial assessment' : 'Follow-up treatment';
  let postSA = (d.assessments || []).find((a) => a.phase === 'post');
  const adverseOpen = postSA && postSA.data.adverse === 'yes' && !String((n.data || {}).adverse || '').trim();
  const adverseBanner = adverseOpen ? `<div class="banner bad" id="advbanner"><b>The patient reported discomfort after treatment:</b> ${(postSA.data.adverse_items || []).map((k) => esc(SA_EN.items[k] || k)).join(', ')} (${esc(SA_EN.sev[postSA.data.severity] || '')}).
    ${n.status === 'signed' ? 'This was submitted after the note was signed. Use <b>Amend</b> to record what happened and the action taken.' : 'Record what happened and the action taken under <b>Response to treatment → Adverse events</b>. The note cannot be signed until this is done.'}</div>` : '';
  const tq = await api('GET', '/api/station-tasks');
  const openSA = tq.tasks.filter((t) => t.ref_id === n.id && t.kind.startsWith('selfassess') && ['queued', 'active'].includes(t.status));
  const saCard = `<div id="sacard">${assessmentsCard(n, d.assessments, { openTasks: openSA })}</div>`;
  const back = `<div class="row no-print"><a href="#/patient/${p.id}">← ${esc(pname(p))}</a></div>`;
  const history = d.versions.length > 1 || (n.status === 'draft' && d.versions.length) ? `<div class="card"><div class="section-title" style="margin-top:0">Signed versions (originals are preserved)</div>
    ${d.versions.map((v) => `<details style="margin:.4rem 0"><summary>Version ${v.version} – signed ${fmtTs(v.signed_at)} by ${esc(v.signed_by)}${v.amend_reason ? ` – amendment reason: ${esc(v.amend_reason)}` : ''}</summary>
      <div class="small">Visit date ${fmtDate(v.visit_date)}${renderNoteData(n.note_type, v.data)}</div></details>`).join('')}</div>` : '';

  if (n.status === 'signed') {
    render(`${back}${patientHeader(p)}
      <div class="card"><div class="row"><h1 style="margin:0">${title} – ${fmtDate(n.visit_date)}</h1><span class="spacer"></span>${noteChip(n)}</div>
        <div class="banner ok small" style="margin-top:.75rem">Signed ${fmtTs(n.signed_at)} by ${esc(n.signed_by)} · version ${n.version}${n.amend_reason ? ` · amendment reason: ${esc(n.amend_reason)}` : ''}</div>
        ${renderNoteData(n.note_type, n.data)}
        <div class="row end no-print" style="margin-top:1rem"><button id="amend" class="ghost">Amend (correction)</button></div></div>${adverseBanner}${saCard}${history}`, { active: 'patients' });
    wireAssessments($('#sacard'), id, () => viewNote(id), openSA);
    $('#amend').onclick = async () => {
      const v = await modal({ title: 'Amend signed note', html: '<p class="small muted">The signed original is kept unchanged. Your correction becomes a new version that you sign again.</p>',
        fields: [{ k: 'reason', l: 'Reason for amendment', t: 'textarea', req: true }], ok: 'Start amendment' });
      if (!v) return;
      try { await api('POST', `/api/notes/${id}/amend`, v); viewNote(id); } catch (e) { fail(e); }
    };
    return;
  }

  // ----- draft editor
  const data = n.data || {};
  render(`${back}${patientHeader(p)}
    <form id="nf">
      <div class="card"><div class="row"><h1 style="margin:0">${title}</h1><span class="spacer"></span>${noteChip(n)}</div>
        ${n.version > 1 ? `<div class="banner warn small" style="margin-top:.75rem">Amendment in progress (version ${n.version}). Reason: ${esc(n.amend_reason)}</div>` : ''}
        <div class="row" style="margin-top:.75rem"><label class="fld"><span>Visit date</span><input type="date" id="vdate" value="${esc(n.visit_date)}"></label>
        ${n.note_type === 'followup' ? '<span class="spacer"></span><button type="button" class="ghost" id="copy">Copy treatment from last signed visit</button>' : ''}</div>
        <p class="small muted" id="savestate">Draft saves automatically.</p></div>
      ${adverseBanner}${saCard}
      ${fieldsFor(n.note_type).map((s) => `<div class="card"><div class="section-title" style="margin-top:0">${esc(s.title)}</div><div class="grid">
        ${s.fields.map((f) => (f.t === 'points' ? pointsHtml(data.points)
          : f.t === 'bodymap' ? `<div class="fld wide"><span>${esc(f.l)}</span>${bodyMapHtml(f.k, data.body_map || [], { editable: true })}
              <div><button type="button" class="ghost" id="bm-from-patient" hidden>Use the patient's marking from today's iPad self-assessment</button></div></div>`
          : fieldHtml({ ...f, req: f.req && (f.req === 'both' || f.req === n.note_type) }, data[f.k]))).join('')}</div></div>`).join('')}
      <div class="sticky-actions row">
        ${n.version > 1 ? '<button type="button" class="danger" id="cancelam">Cancel amendment</button>' : '<button type="button" class="danger" id="discard">Discard draft</button>'}
        <span class="spacer"></span><button type="button" id="save">Save draft</button>
        <button type="button" class="primary" id="sign">Sign &amp; finalize</button></div>
    </form>${history}`, { active: 'patients' });

  const form = $('#nf');
  const collect = () => { const v = readForm(form); delete v.undefined; v.points = readPoints(form);
    const bm = $('[data-bodymap="body_map"]', form); if (bm && bm._marks) v.body_map = bm._marks; return v; };
  let dirty = false, timer = null, saving = false, lastSnap = null;
  const attached = () => document.body.contains(form);
  const snap = () => { lastSnap = { data: collect(), visit_date: $('#vdate').value }; return lastSnap; };
  const save = async (quiet) => {
    clearTimeout(timer);
    if (saving || (!dirty && !attached())) return;
    const body = attached() ? snap() : lastSnap;   // form may already be gone after navigating away
    if (!body) return;
    saving = true;
    try {
      await api('PUT', `/api/notes/${id}`, body); dirty = false;
      if (attached()) { $('#savestate').textContent = 'Draft saved ' + new Date().toLocaleTimeString(); if (!quiet) toast('Draft saved'); }
    } catch (e) { fail(e); } finally { saving = false; }
  };
  const touched = (ms) => { dirty = true; snap(); if (attached()) $('#savestate').textContent = 'Unsaved changes…'; clearTimeout(timer); timer = setTimeout(() => save(true), ms); };
  form.addEventListener('input', () => touched(2500));
  form.addEventListener('change', () => touched(1500));
  form.addEventListener('click', (e) => {
    if (e.target.id === 'addpt') { $('#ptbody').insertAdjacentHTML('beforeend', pointRow()); const ins = $$('#ptbody [data-p=point]'); ins[ins.length - 1].focus(); }
    if (e.target.hasAttribute('data-rm')) { e.target.closest('tr').remove(); touched(1500); }
  });
  window.onbeforeunload = () => (dirty ? 'Unsaved changes' : undefined);
  window.addEventListener('hashchange', function h() { if (dirty) save(true); window.onbeforeunload = null; window.removeEventListener('hashchange', h); });

  $('#save').onclick = () => save(false);
  const bmEl = $('[data-bodymap="body_map"]', form);
  if (bmEl) {
    wireBodyMap(bmEl, data.body_map || [], () => form.dispatchEvent(new Event('change')));
    const preSA = (d.assessments || []).find((a) => a.phase === 'pre');
    const fromBtn = $('#bm-from-patient');
    if (preSA && (preSA.data.body_map || []).length) {
      fromBtn.hidden = false;
      fromBtn.onclick = () => { bmEl._set([...bmEl._marks, ...preSA.data.body_map.map((m) => ({ ...m, kind: m.kind || 'pain' }))]); toast('Added the patient\'s marks – review them'); };
    }
  }
  // refresh only the self-assessment card so the chart being typed is not disturbed
  const refreshSA = async () => {
    try {
      const nd = await api('GET', `/api/notes/${id}`);
      const t2 = await api('GET', '/api/station-tasks');
      const o2 = t2.tasks.filter((t) => t.ref_id === id && t.kind.startsWith('selfassess') && ['queued', 'active'].includes(t.status));
      const box = $('#sacard'); if (!box) return;
      box.innerHTML = assessmentsCard(nd.note, nd.assessments, { openTasks: o2 });
      const post = nd.assessments.find((a) => a.phase === 'post');
      if (post && post.data.adverse === 'yes' && !$('#advbanner')) {
        box.insertAdjacentHTML('beforebegin', `<div class="banner bad" id="advbanner"><b>The patient reported discomfort after treatment:</b> ${(post.data.adverse_items || []).map((k) => esc(SA_EN.items[k] || k)).join(', ')} (${esc(SA_EN.sev[post.data.severity] || '')}). Record what happened and the action taken under <b>Adverse events</b>; the note cannot be signed until this is done.</div>`);
        postSA = post;
      }
      wireAssessments(box, id, refreshSA, o2);
    } catch (e) { fail(e); }
  };
  wireAssessments($('#sacard'), id, refreshSA, openSA);
  const copyBtn = $('#copy');
  if (copyBtn) copyBtn.onclick = async () => {
    try {
      const pd = await api('GET', `/api/patients/${p.id}`);
      const last = pd.notes.find((x) => x.status === 'signed' && x.id !== n.id);
      if (!last) return toast('No previous signed visit', 'warn');
      const ld = (await api('GET', `/api/notes/${last.id}`)).note.data;
      const keys = ['points', 'position', 'needle_spec', 'retention_min', 'e_stim', 'cupping', 'moxa', 'gua_sha', 'tuina', 'herbal', 'tongue', 'pulse', 'working_dx', 'tcm_pattern'];
      const merged = { ...collect() };
      keys.forEach((k) => { if (ld[k] !== undefined && ld[k] !== '' && !(Array.isArray(merged[k]) ? merged[k].length : merged[k])) merged[k] = ld[k]; });
      clearTimeout(timer); await api('PUT', `/api/notes/${id}`, { data: merged, visit_date: $('#vdate').value });
      dirty = false; toast(`Copied from ${fmtDate(last.visit_date)} – review before signing`); viewNote(id);
    } catch (e) { fail(e); }
  };
  const disc = $('#discard');
  if (disc) disc.onclick = async () => {
    if (!confirm('Discard this unsigned draft? This is recorded in the access log.')) return;
    try { dirty = false; clearTimeout(timer); await api('DELETE', `/api/notes/${id}`); location.hash = `#/patient/${p.id}`; } catch (e) { fail(e); }
  };
  const cam = $('#cancelam');
  if (cam) cam.onclick = async () => {
    if (!confirm('Cancel the amendment and keep the last signed version?')) return;
    try { dirty = false; clearTimeout(timer); await api('POST', `/api/notes/${id}/cancel-amend`); viewNote(id); } catch (e) { fail(e); }
  };
  $('#sign').onclick = async () => {
    const v = collect();
    const miss = missingFields(n.note_type, v);
    if (postSA && postSA.data.adverse === 'yes' && !String(v.adverse || '').trim()) miss.unshift('Adverse events and action taken (patient reported discomfort) – required to sign');
    const warn = noteWarnings(v);
    const html = (miss.length ? `<div class="banner bad small"><b>Required for the record (1.2.6) but empty:</b><ul>${miss.map((m) => `<li>${esc(m)}</li>`).join('')}</ul></div>` : '')
      + (warn.length ? `<div class="banner warn small"><ul>${warn.map((m) => `<li>${esc(m)}</li>`).join('')}</ul></div>` : '')
      + '<p class="small">After signing, the note is locked. Corrections are made as dated amendments; the original is kept.</p>';
    clearTimeout(timer);
    try { await api('PUT', `/api/notes/${id}`, { data: v, visit_date: $('#vdate').value }); dirty = false; } catch (e) { return fail(e); }
    const r = await modal({ title: miss.length ? 'Sign with missing items?' : 'Sign and finalize', html, fields: [{ k: 'password', l: 'Your password (electronic signature)', t: 'password', req: true }], ok: 'Sign' });
    if (!r) return;
    try { await api('POST', `/api/notes/${id}/sign`, { password: r.password }); toast('Signed'); viewNote(id); } catch (e) { fail(e); }
  };
}

/* ------------------------------------------------------------ consent */
async function viewConsentNew(pid) {
  const [pd, s] = await Promise.all([api('GET', `/api/patients/${pid}`), api('GET', '/api/settings')]);
  const p = pd.patient, tpls = s.consent_templates || [];
  const prac = [s.practitioner.name, s.practitioner.credentials].filter(Boolean).join(', ');
  const fill = (t) => t.replace(/\{practitioner\}/g, prac).replace(/\{clinic_name\}/g, s.clinic_name || '');
  const minor = age(p.dob) < 19;
  render(`<div class="row"><a href="#/patient/${pid}/consents">← ${esc(pname(p))}</a></div>
    ${patientHeader(p, pd.consents)}
    <form id="cf">
    <div class="card"><h1>Prepare informed consent</h1>
      <div class="banner info small">Step 1 – discuss the proposed care with the patient and record the discussion here (Informed Consent 1.1, 1.9).
        Step 2 – send it to the iPad; the patient reads it, can ask questions, and signs (1.7). Consent may not be signed before the discussion.</div>
      <div class="grid">${fieldHtml({ k: 'tpl', l: 'Consent form', t: 'select', opts: tpls.map((t, i) => [String(i), t.title]), wide: true })}</div>
      <label class="fld" style="margin-top:.75rem"><span>Consent text shown to the patient (you may adjust it for this patient)</span>
        <textarea name="body" id="body" rows="12">${esc(tpls[0] ? fill(tpls[0].text) : '')}</textarea></label></div>
    <div class="card"><div class="section-title" style="margin-top:0">Consent discussion (recorded in the health record)</div><div class="grid">
      ${fieldHtml({ k: 'discussion_date', l: 'Date of discussion', t: 'date', def: today() })}
      ${fieldHtml({ k: 'substance', l: 'What was discussed', t: 'textarea', rows: 4, wide: true, req: true,
        def: 'Explained the proposed assessment and treatment (nature, expected benefits, risks and side effects, alternatives, and consequences of not being treated), draping and clothing options, and the right to withdraw or change consent at any time. Patient was invited to ask questions.' })}
      ${fieldHtml({ k: 'questions', l: 'Questions or concerns raised by the patient', t: 'textarea', rows: 2, wide: true })}
      ${fieldHtml({ k: 'addressed', l: 'How they were addressed', t: 'textarea', rows: 2, wide: true })}
      ${fieldHtml({ k: 'communication', l: 'Communication supports used (interpreter, language, written material)', wide: true })}
      ${fieldHtml({ k: 'express_items', l: 'Express consent obtained for (disrobing / sensitive areas / higher-risk procedures – specify)', t: 'textarea', rows: 2, wide: true })}
      ${fieldHtml({ k: 'capacity', l: 'Capacity', t: 'select', wide: true, def: minor ? 'mature_minor' : 'capable_adult', opts: [
        ['capable_adult', 'Adult (19+) – capable of giving informed consent'], ['mature_minor', 'Under 19 – assessed as capable mature minor (Infant Act)'],
        ['sdm', 'Not capable – consent from substitute decision maker / legal guardian']] })}
      ${fieldHtml({ k: 'capacity_reason', l: 'If not capable / minor: reasons for the assessment', t: 'textarea', rows: 2, wide: true })}
      ${fieldHtml({ k: 'sdm_details', l: 'Substitute decision maker / guardian: name, relationship, and how authority was verified', t: 'textarea', rows: 2, wide: true })}
    </div></div>
    <div class="sticky-actions row end"><button type="button" class="ghost" id="later">Save – send later</button>
      <button class="primary">Save &amp; send to iPad</button></div></form>`, { active: 'patients' });
  $('[name=tpl]').onchange = (e) => { const t = tpls[+e.target.value]; if (t && confirm('Replace the consent text with this template?')) $('#body').value = fill(t.text); };
  const submit = async (kiosk) => {
    const v = readForm($('#cf'));
    const t = tpls[+v.tpl] || { title: 'Consent' };
    if (!v.substance) return toast('Record what was discussed', 'warn');
    if (v.capacity !== 'capable_adult' && !v.capacity_reason && !v.sdm_details) return toast('Record the capacity assessment / guardian details', 'warn');
    const discussion = { ...v }; delete discussion.tpl; delete discussion.body;
    try {
      const r = await api('POST', `/api/patients/${pid}/consents`, { title: t.title, body: v.body, discussion });
      if (kiosk) await sendToIpad({ kind: 'consent', ref_id: r.id });
      location.hash = `#/consent/${r.id}`;
    } catch (e) { fail(e); }
  };
  $('#cf').onsubmit = (e) => { e.preventDefault(); submit(true); };
  $('#later').onclick = () => submit(false);
}

function sigPad(canvas, onChange) {
  const ctx = canvas.getContext('2d');
  let drawing = false, has = false, last = null;
  const setup = () => {
    const r = canvas.getBoundingClientRect(), d = window.devicePixelRatio || 1;
    canvas.width = Math.round(r.width * d); canvas.height = Math.round(r.height * d);
    ctx.setTransform(d, 0, 0, d, 0, 0);
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, r.width, r.height);
    ctx.lineWidth = 2.4; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#111';
    has = false; onChange(false);
  };
  const pos = (e) => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  canvas.addEventListener('pointerdown', (e) => { e.preventDefault(); canvas.setPointerCapture(e.pointerId); drawing = true; last = pos(e);
    ctx.beginPath(); ctx.fillStyle = '#111'; ctx.arc(last.x, last.y, 1.2, 0, Math.PI * 2); ctx.fill(); });
  canvas.addEventListener('pointermove', (e) => { if (!drawing) return; e.preventDefault(); const p = pos(e);
    ctx.beginPath(); ctx.moveTo(last.x, last.y); ctx.lineTo(p.x, p.y); ctx.stroke(); last = p;
    if (!has) { has = true; onChange(true); } });
  const end = () => { drawing = false; };
  canvas.addEventListener('pointerup', end); canvas.addEventListener('pointercancel', end); canvas.addEventListener('pointerleave', end);
  setup();
  return { clear: setup, isEmpty: () => !has, data: () => canvas.toDataURL('image/png'), markSigned: () => { has = true; onChange(true); } };
}

async function viewConsent(id) {
  const d = await api('GET', `/api/consents/${id}`);
  const tq = await api('GET', '/api/station-tasks');
  d.open_task = tq.tasks.find((t) => t.kind === 'consent' && t.ref_id === id && ['queued', 'active'].includes(t.status));
  const c = d.consent, p = d.patient, ds = c.discussion || {};
  const CAP = { capable_adult: 'Adult (19+), capable', mature_minor: 'Under 19, assessed as capable mature minor', sdm: 'Not capable – substitute decision maker / guardian' };
  const EV = { signed: 'Signed', refused: 'Declined', cancelled: 'Not completed', withdrawn: 'Withdrawn', modified: 'Modified', renewed: 'Renewed', discussion: 'Ongoing consent discussion' };
  render(`<div class="row no-print"><a href="#/patient/${p.id}/consents">← ${esc(pname(p))}</a></div>
    ${patientHeader(p)}
    <div class="card"><div class="row"><h1 style="margin:0">${esc(c.title)}</h1><span class="spacer"></span>${consentChip(c.status)}</div>
      ${c.status === 'pending' ? `<div class="row" style="margin-top:1rem" id="pend">${d.open_task ? waitingChip(d.open_task) : '<button class="primary" id="open">Send to iPad for signature</button>'}
        <span class="spacer"></span><button class="danger" id="cancel">Mark as not completed</button></div>` : ''}
      ${c.signature ? `<div class="section-title">Signature</div><img class="sigimg" src="${esc(c.signature)}" alt="signature">
        <dl class="kv small" style="margin-top:.5rem"><dt>Signed by</dt><dd>${esc(c.signer_name)} (${esc((c.signer_role || '').replace(/_/g, ' '))})</dd>
        <dt>Signed at</dt><dd>${fmtTs(c.signed_at)}</dd><dt>Confirmed</dt><dd>${(c.acknowledgements || []).map(esc).join('\n')}</dd></dl>` : ''}
      ${c.outcome_note ? `<div class="banner warn small">${esc(c.outcome_note)}</div>` : ''}
      <div class="section-title">Consent discussion</div><dl class="kv">
        <dt>Date</dt><dd>${fmtDate(ds.discussion_date)}</dd><dt>Discussed</dt><dd>${esc(ds.substance)}</dd>
        ${ds.questions ? `<dt>Questions / concerns</dt><dd>${esc(ds.questions)}</dd>` : ''}${ds.addressed ? `<dt>How addressed</dt><dd>${esc(ds.addressed)}</dd>` : ''}
        ${ds.communication ? `<dt>Communication supports</dt><dd>${esc(ds.communication)}</dd>` : ''}${ds.express_items ? `<dt>Express consent for</dt><dd>${esc(ds.express_items)}</dd>` : ''}
        <dt>Capacity</dt><dd>${esc(CAP[ds.capacity] || ds.capacity || '')}</dd>
        ${ds.capacity_reason ? `<dt>Capacity reasons</dt><dd>${esc(ds.capacity_reason)}</dd>` : ''}${ds.sdm_details ? `<dt>SDM / guardian</dt><dd>${esc(ds.sdm_details)}</dd>` : ''}
        <dt>Practitioner</dt><dd>${esc(c.practitioner)}</dd></dl>
      <details style="margin-top:1rem"><summary>Consent text as shown to the patient</summary><div class="consent-text" style="max-height:none">${esc(c.body)}</div></details></div>
    <div class="card"><div class="section-title" style="margin-top:0">Consent history</div>
      ${d.events.map((e) => `<div style="padding:.35rem 0;border-bottom:1px solid var(--line)"><b>${esc(EV[e.event_type] || e.event_type)}</b> – ${fmtDate(e.event_date)}<div class="pre small">${esc(e.details)}</div><div class="small muted">Recorded ${fmtTs(e.recorded_at)}</div></div>`).join('') || '<p class="muted">None</p>'}
      ${['signed', 'withdrawn'].includes(c.status) ? `<div class="row" style="margin-top:1rem">
        ${c.status === 'signed' ? '<button data-ev="withdrawn" class="danger">Record withdrawal</button>' : ''}
        <button data-ev="modified">Record modification</button><button data-ev="renewed">Record renewal</button><button data-ev="discussion" class="ghost">Add discussion note</button></div>` : ''}
    </div>`, { active: 'patients' });
  const open = $('#open');
  if (open) open.onclick = async () => { try { await sendToIpad({ kind: 'consent', ref_id: id }); viewConsent(id); } catch (e) { fail(e); } };
  const pend = $('#pend'); if (pend) wireCancel(pend, () => viewConsent(id));
  if (d.open_task) watchTasks((t) => t.id === d.open_task.id, () => viewConsent(id));
  const cancel = $('#cancel');
  if (cancel) cancel.onclick = async () => {
    const v = await modal({ title: 'Consent not completed', fields: [{ k: 'note', l: 'Reason (e.g., patient refused verbally, wants to think about it)', t: 'textarea', req: true }], ok: 'Record', danger: true });
    if (!v) return;
    try { await api('POST', `/api/consents/${id}/decline`, { kind: 'cancelled', note: v.note }); viewConsent(id); } catch (e) { fail(e); }
  };
  $$('[data-ev]').forEach((b) => { b.onclick = async () => {
    const et = b.dataset.ev;
    const v = await modal({ title: EV[et], fields: [{ k: 'event_date', l: 'Date', t: 'date', def: today() },
      { k: 'details', l: et === 'withdrawn' ? 'What was withdrawn, and what the patient was told' : 'Details', t: 'textarea', req: true }], ok: 'Record', danger: et === 'withdrawn' });
    if (!v) return;
    try { await api('POST', `/api/consents/${id}/events`, { event_type: et, ...v }); viewConsent(id); } catch (e) { fail(e); }
  }; });
}

/* ------------------------------------------------------------ print / copy of record */
async function viewPrint(pid) {
  const d = await api('GET', `/api/patients/${pid}/full`);
  const p = d.patient;
  const kvAll = PATIENT_FORM.filter((s) => !s.title.startsWith('Administrative')).map((s) => `<h3>${esc(s.title)}</h3><dl class="kv">${s.fields.map((f) => `<dt>${esc(f.l)}</dt><dd>${esc(p[f.k]) || '—'}</dd>`).join('')}</dl>`).join('');
  render(`<div class="row no-print" style="margin-bottom:1rem"><a href="#/patient/${pid}">← Back</a><span class="spacer"></span><button class="primary" data-print>Print / Save as PDF</button></div>
    <div class="print-doc">
      <h1>${esc(d.clinic.clinic_name || '')} – Patient health record</h1>
      <p class="small">${esc(d.clinic.clinic_address || '')} ${esc(d.clinic.clinic_phone || '')}<br>Practitioner: ${esc(d.practitioner)}<br>Generated ${fmtTs(d.generated_at)}</p>
      <h2>${esc(pname(p))} – DOB ${esc(p.dob)}</h2>
      ${kvAll}<p class="small">Health information last updated/reviewed ${fmtTs(p.health_updated_at)}</p>
      ${d.profile_history.length ? `<h3>Profile change history</h3>${d.profile_history.map((v) => `<div class="small">${fmtTs(v.replaced_at)} – changed ${esc(v.changed_fields.join(', '))}; previous values: ${v.changed_fields.map((k) => `${esc(k)}: "${esc(v.data[k] || '')}"`).join('; ')}</div>`).join('')}` : ''}
      <h2>Consent records</h2>
      ${d.consents.map((c) => `<div class="entry"><b>${esc(c.title)}</b> – ${esc((CONSENT_STATUS[c.status] || [, c.status])[1])}
        <dl class="kv small"><dt>Discussion date</dt><dd>${fmtDate(c.discussion.discussion_date)}</dd><dt>Discussed</dt><dd>${esc(c.discussion.substance)}</dd>
        ${c.discussion.questions ? `<dt>Questions / concerns</dt><dd>${esc(c.discussion.questions)}</dd><dt>How addressed</dt><dd>${esc(c.discussion.addressed)}</dd>` : ''}
        ${c.discussion.express_items ? `<dt>Express consent for</dt><dd>${esc(c.discussion.express_items)}</dd>` : ''}
        ${c.signed_at ? `<dt>Signed</dt><dd>${fmtTs(c.signed_at)} by ${esc(c.signer_name)} (${esc((c.signer_role || '').replace(/_/g, ' '))})</dd>` : ''}
        ${c.outcome_note ? `<dt>Outcome</dt><dd>${esc(c.outcome_note)}</dd>` : ''}</dl>
        ${c.signature ? `<img class="sigimg" style="max-width:240px" src="${esc(c.signature)}" alt="signature">` : ''}
        ${c.events.filter((e) => e.event_type !== 'signed').map((e) => `<div class="small">${esc(e.event_type)} – ${fmtDate(e.event_date)}: ${esc(e.details)}</div>`).join('')}
        <details class="small"><summary>Consent text</summary><div class="pre">${esc(c.body)}</div></details></div>`).join('') || '<p>None</p>'}
      <h2>Visit records</h2>
      ${d.notes.map((n) => `<div class="entry"><b>${fmtDate(n.visit_date)} – ${n.note_type === 'initial' ? 'Initial assessment' : 'Follow-up treatment'}</b>
        ${n.status === 'signed' ? `<div class="small">Signed ${fmtTs(n.signed_at)} by ${esc(n.signed_by)}${n.version > 1 ? ` (amended, version ${n.version}; reason: ${esc(n.amend_reason)})` : ''}</div>` : '<div class="small"><b>UNSIGNED DRAFT</b></div>'}
        ${renderNoteData(n.note_type, n.data)}
        ${(n.assessments || []).map((a) => `<div class="small" style="margin-top:.4rem"><b>Patient self-assessment – ${a.phase === 'pre' ? 'before' : 'after'} treatment</b> (patient-entered on iPad, ${fmtTs(a.submitted_at)}${a.lang === 'ko' ? ', answered in Korean' : a.lang === 'bi' ? ', English/Korean form' : ''})<br>${saSummary(a)}${(a.addenda || []).map((x) => `<br>Practitioner note ${fmtTs(x.recorded_at)}: ${esc(x.text)}`).join('')}</div>`).join('')}
        ${n.versions.filter((v) => !(n.status === 'signed' && v.version === n.version)).map((v) => `<div class="prior small"><b>Earlier signed version ${v.version}</b> – signed ${fmtTs(v.signed_at)} by ${esc(v.signed_by)}${renderNoteData(n.note_type, v.data)}</div>`).join('')}
      </div>`).join('') || '<p>None</p>'}
      <h2>Attached documents</h2>
      ${(d.documents || []).map((x) => `<div class="small" style="margin:.3rem 0">${fmtDate(x.doc_date)} – ${esc(x.doc_type)}: ${esc(x.title)}${x.pages ? ` (${x.pages} page${x.pages > 1 ? 's' : ''})` : ''} – added ${fmtTs(x.uploaded_at)}${x.voided_at ? ` – <b>entered in error</b>: ${esc(x.void_reason)}` : ''}</div>`).join('') || '<p>None</p>'}
      <p class="small">Attached documents are kept as separate PDF files and are provided with this record.</p>
      <h2>Correspondence and disclosures</h2>
      ${d.comms.map((c) => `<div class="small" style="margin:.3rem 0">${fmtDate(c.comm_date)} – ${esc(c.kind)} – ${esc(c.party)} (${esc(c.method || '')}): ${esc(c.summary)}${c.purpose ? ` [Purpose: ${esc(c.purpose)}]` : ''}</div>`).join('') || '<p>None</p>'}
    </div>`, { active: 'patients' });
}

/* ------------------------------------------------------------ daily appointment log (1.5.1) */
const apptChip = (s) => ({ scheduled: '<span class="chip info">Scheduled</span>', completed: '<span class="chip ok">Completed</span>', cancelled: '<span class="chip">Cancelled</span>', no_show: '<span class="chip warn">No-show</span>' }[s] || s);

async function patientOptions() {
  const d = await api('GET', '/api/patients');
  return d.patients.map((p) => [String(p.id), `${pname(p)} – ${p.dob}`]);
}

async function viewLog() {
  const date = sessionStorage.getItem('logdate') || today();
  const [opts, a] = await Promise.all([patientOptions(), api('GET', `/api/appointments?from=${date}&to=${date}`)]);
  const s = STATE.settings || (STATE.settings = await api('GET', '/api/settings'));
  render(`<h1>Daily appointment log</h1>
    <div class="banner info small">Record-Keeping 1.5.1: date, time, patient name and treatment provided. Kept separately from the health record. Entries are not deleted – mark them cancelled or no-show.</div>
    <div class="card"><div class="row"><label class="fld"><span>Day</span><input type="date" id="day" value="${date}"></label></div>
      <form id="af" class="grid" style="margin-top:1rem">
        ${fieldHtml({ k: 'appt_time', l: 'Time', t: 'time', def: nowTime(), req: true })}
        ${fieldHtml({ k: 'patient_id', l: 'Patient', t: 'select', opts: [['', 'Select…'], ...opts], req: true })}
        ${fieldHtml({ k: 'treatment', l: 'Treatment', t: 'select', opts: [['', '—'], ...(s.services || []).map((x) => x.name)] })}
        <div class="row end" style="align-self:end"><button class="primary">Add to log</button></div></form></div>
    <div class="card">${a.appointments.length ? `<table><thead><tr><th>Time</th><th>Patient</th><th>Treatment</th><th>Status</th><th></th></tr></thead><tbody>
      ${a.appointments.map((x) => `<tr><td>${esc(x.appt_time)}</td><td>${x.patient_id ? `<a href="#/patient/${x.patient_id}">${esc(x.patient_name)}</a>` : esc(x.patient_name)}</td>
        <td>${esc(x.treatment)}</td><td>${apptChip(x.status)}${x.status_note ? `<div class="small muted">${esc(x.status_note)}</div>` : ''}</td>
        <td><select data-st="${x.id}" style="width:auto">${[['', 'Change…'], ['completed', 'Completed'], ['cancelled', 'Cancelled'], ['no_show', 'No-show'], ['scheduled', 'Scheduled']].map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select></td></tr>`).join('')}
      </tbody></table>` : '<p class="muted">No entries for this day.</p>'}</div>`, { active: 'log' });
  $('#day').onchange = (e) => { sessionStorage.setItem('logdate', e.target.value); viewLog().catch(fail); };
  $('#af').onsubmit = async (e) => {
    e.preventDefault();
    const v = readForm(e.target);
    if (!v.patient_id) return toast('Select a patient', 'warn');
    try { await api('POST', '/api/appointments', { ...v, appt_date: $('#day').value }); viewLog().catch(fail); } catch (err) { fail(err); }
  };
  $$('[data-st]').forEach((sel) => { sel.onchange = async () => {
    if (!sel.value) return;
    let note = '';
    if (sel.value === 'cancelled' || sel.value === 'no_show') { const v = await modal({ title: 'Note (optional)', fields: [{ k: 'note', l: 'Note' }] }); if (!v) return; note = v.note; }
    try { await api('POST', `/api/appointments/${sel.dataset.st}/status`, { status: sel.value, note }); viewLog().catch(fail); } catch (e) { fail(e); }
  }; });
}

/* ------------------------------------------------------------ receipts (1.5.2) */
async function viewReceipts() {
  const from = sessionStorage.getItem('rfrom') || new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
  const to = sessionStorage.getItem('rto') || today();
  const r = await api('GET', `/api/receipts?from=${from}&to=${to}`);
  const issued = r.receipts.filter((x) => x.status === 'issued');
  render(`<div class="row"><h1 style="margin:0">Receipts</h1><span class="spacer"></span><a class="btn primary" href="#/receipt/new">+ New receipt</a></div>
    <div class="banner info small" style="margin-top:1rem">Record-Keeping 1.5.2: billing records and receipts are kept separately from the health record for 16 years. Issued receipts cannot be edited – void and re-issue.</div>
    <div class="card"><div class="row"><label class="fld"><span>From</span><input type="date" id="rf" value="${from}"></label>
      <label class="fld"><span>To</span><input type="date" id="rt" value="${to}"></label><span class="spacer"></span>
      <div><b>${issued.length}</b> receipts · total <b>${money(issued.reduce((a, x) => a + x.total_cents, 0))}</b> · paid <b>${money(issued.reduce((a, x) => a + x.paid_cents, 0))}</b></div></div>
      ${r.receipts.length ? `<table style="margin-top:1rem"><thead><tr><th>No.</th><th>Date</th><th>Patient</th><th>Total</th><th>Paid</th><th></th></tr></thead><tbody>
      ${r.receipts.map((x) => `<tr class="click" data-id="${x.id}"><td>${esc(x.receipt_no)}</td><td>${fmtDate(x.service_date)}</td><td>${esc(x.patient_name)}</td>
        <td>${money(x.total_cents)}</td><td>${money(x.paid_cents)}${x.payment_method ? ` <span class="small muted">${esc(x.payment_method)}</span>` : ''}</td>
        <td>${x.status === 'void' ? '<span class="chip bad">Void</span>' : ''}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No receipts in this period.</p>'}</div>`, { active: 'receipts' });
  $('#rf').onchange = (e) => { sessionStorage.setItem('rfrom', e.target.value); viewReceipts().catch(fail); };
  $('#rt').onchange = (e) => { sessionStorage.setItem('rto', e.target.value); viewReceipts().catch(fail); };
  $$('tr.click').forEach((tr) => { tr.onclick = () => { location.hash = `#/receipt/${tr.dataset.id}`; }; });
}

async function viewReceiptNew(pid) {
  const [opts, s] = await Promise.all([patientOptions(), api('GET', '/api/settings')]);
  const services = s.services || [];
  const line = (it = {}) => `<tr><td><select data-l="kind">${['service', 'product'].map((k) => `<option ${k === (it.kind || 'service') ? 'selected' : ''}>${k}</option>`).join('')}</select></td>
    <td><input type="text" data-l="description" list="svc" value="${esc(it.description)}"></td>
    <td style="width:70px"><input type="number" data-l="qty" value="${it.qty || 1}" min="1"></td>
    <td style="width:110px"><input type="number" data-l="unit_price" value="${it.unit_price ?? ''}" step="0.01" inputmode="decimal"></td>
    <td><button type="button" class="linkbtn" data-rm>✕</button></td></tr>`;
  render(`<div class="row"><a href="#/receipts">← Receipts</a></div><h1>New receipt</h1>
    <form id="rf"><div class="card"><div class="grid">
      ${fieldHtml({ k: 'patient_id', l: 'Patient', t: 'select', opts: [['', 'Select…'], ...opts], def: pid ? String(pid) : '', req: true })}
      ${fieldHtml({ k: 'service_date', l: 'Date of service', t: 'date', def: today(), req: true })}
      ${fieldHtml({ k: 'location', l: 'Treatment location', def: [s.clinic_name, s.clinic_address].filter(Boolean).join(', '), wide: true, req: true })}
    </div></div>
    <div class="card"><div class="section-title" style="margin-top:0">Services and products</div>
      <datalist id="svc">${services.map((x) => `<option value="${esc(x.name)}">`).join('')}</datalist>
      <table class="points"><thead><tr><th>Type</th><th>Description</th><th>Qty</th><th>Unit $</th><th></th></tr></thead>
        <tbody id="lines">${line()}</tbody></table>
      <button type="button" class="ghost" id="addl" style="margin-top:.4rem">+ Add line</button>
      <p class="small muted">Products: include a description (e.g., herbal formula name and quantity).</p>
      <div class="grid" style="margin-top:.5rem">
        ${fieldHtml({ k: 'tax_rate_percent', l: 'Tax %', t: 'number', def: s.tax_rate_percent || 0 })}
        ${fieldHtml({ k: 'payment_method', l: 'Payment method', t: 'select', opts: ['', 'Debit', 'Credit card', 'Cash', 'E-transfer', 'Direct billing – insurer', 'ICBC', 'Unpaid'] })}
        ${fieldHtml({ k: 'paid', l: 'Amount paid now ($) – blank = full amount', t: 'number' })}
        ${fieldHtml({ k: 'payer', l: 'Payer (if not the patient)' })}
        ${fieldHtml({ k: 'notes', l: 'Notes (e.g., ICBC claim #, insurer reference)', wide: true })}
      </div><p id="tot" style="font-weight:700;margin-top:.5rem"></p></div>
    <div class="sticky-actions row end"><a class="btn ghost" href="#/receipts">Cancel</a><button class="primary">Issue receipt</button></div></form>`, { active: 'receipts' });
  const priceOf = (name) => { const x = services.find((sv) => sv.name === name); return x ? x.price : null; };
  const readLines = () => $$('#lines tr').map((tr) => ({ kind: $('[data-l=kind]', tr).value, description: $('[data-l=description]', tr).value.trim(), qty: +$('[data-l=qty]', tr).value || 1, unit_price: $('[data-l=unit_price]', tr).value }))
    .filter((l) => l.description);
  const total = () => { const sub = readLines().reduce((a, l) => a + l.qty * Math.round((+l.unit_price || 0) * 100), 0); const tax = Math.round(sub * (+$('[name=tax_rate_percent]').value || 0) / 100); $('#tot').textContent = `Subtotal ${money(sub)} · Tax ${money(tax)} · Total ${money(sub + tax)}`; };
  $('#rf').addEventListener('input', (e) => {
    if (e.target.dataset.l === 'description') { const pr = priceOf(e.target.value); const up = $('[data-l=unit_price]', e.target.closest('tr')); if (pr !== null && !up.value) up.value = pr; }
    total();
  });
  $('#rf').addEventListener('click', (e) => {
    if (e.target.id === 'addl') $('#lines').insertAdjacentHTML('beforeend', line());
    if (e.target.hasAttribute('data-rm')) { e.target.closest('tr').remove(); total(); }
  });
  total();
  $('#rf').onsubmit = async (e) => {
    e.preventDefault();
    const v = readForm(e.target);
    const items = readLines();
    if (!v.patient_id) return toast('Select a patient', 'warn');
    if (!items.length) return toast('Add at least one line', 'warn');
    const body = { patient_id: +v.patient_id, service_date: v.service_date, location: v.location, items, tax_rate_percent: +v.tax_rate_percent || 0,
      payment_method: v.payment_method, payer: v.payer, notes: v.notes };
    if (v.paid !== '') body.paid = +v.paid;
    try { const r = await api('POST', '/api/receipts', body); location.hash = `#/receipt/${r.id}`; } catch (err) { fail(err); }
  };
}

async function viewReceipt(id) {
  const d = await api('GET', `/api/receipts/${id}`);
  const r = d.receipt, c = d.clinic;
  render(`<div class="row no-print" style="margin-bottom:1rem"><a href="#/receipts">← Receipts</a><span class="spacer"></span>
      ${r.status === 'issued' ? '<button class="danger" id="void">Void receipt</button>' : ''}<button class="primary" data-print>Print / Save as PDF</button></div>
    ${r.status === 'void' ? `<div class="banner bad">VOID – ${esc(r.void_reason)}</div>` : ''}
    <div class="print-doc receipt">
      <div class="row"><div><h1 style="margin:0">${esc(c.clinic_name || '')}</h1><div class="small">${esc(c.clinic_address || '')}<br>${esc(c.clinic_phone || '')}</div></div>
        <span class="spacer"></span><div style="text-align:right"><b>RECEIPT</b><br>${esc(r.receipt_no)}<br><span class="small">Issued ${fmtDate(r.issued_at.slice(0, 10))}</span></div></div>
      <dl class="kv" style="margin-top:1rem"><dt>Patient</dt><dd>${esc(r.patient_name)}</dd><dt>Date of service</dt><dd>${fmtDate(r.service_date)}</dd>
        <dt>Location</dt><dd>${esc(r.location)}</dd><dt>Practitioner</dt><dd>${esc(r.practitioner_name)}</dd><dt>CCHPBC licence #</dt><dd>${esc(r.licence_no)}</dd>
        ${r.payer ? `<dt>Payer</dt><dd>${esc(r.payer)}</dd>` : ''}</dl>
      <table style="margin-top:1rem"><thead><tr><th>Description</th><th>Qty</th><th style="text-align:right">Unit</th><th style="text-align:right">Amount</th></tr></thead><tbody>
        ${r.items.map((i) => `<tr><td>${esc(i.description)} <span class="small muted">(${esc(i.kind)})</span></td><td>${i.qty}</td><td style="text-align:right">${money(i.unit_cents)}</td><td style="text-align:right">${money(i.line_cents)}</td></tr>`).join('')}
        <tr><td colspan="3" style="text-align:right">Subtotal</td><td style="text-align:right">${money(r.subtotal_cents)}</td></tr>
        ${r.tax_cents ? `<tr><td colspan="3" style="text-align:right">Tax</td><td style="text-align:right">${money(r.tax_cents)}</td></tr>` : ''}
        <tr><td colspan="3" style="text-align:right"><b>Total</b></td><td style="text-align:right"><b>${money(r.total_cents)}</b></td></tr>
        <tr><td colspan="3" style="text-align:right">Paid${r.payment_method ? ` (${esc(r.payment_method)})` : ''}</td><td style="text-align:right">${money(r.paid_cents)}</td></tr>
        <tr><td colspan="3" style="text-align:right">Balance</td><td style="text-align:right">${money(r.total_cents - r.paid_cents)}</td></tr></tbody></table>
      ${r.notes ? `<p class="small">${esc(r.notes)}</p>` : ''}</div>`, { active: 'receipts' });
  const vb = $('#void');
  if (vb) vb.onclick = async () => {
    const v = await modal({ title: 'Void receipt', fields: [{ k: 'reason', l: 'Reason', req: true }], ok: 'Void', danger: true });
    if (!v) return;
    try { await api('POST', `/api/receipts/${id}/void`, v); viewReceipt(id); } catch (e) { fail(e); }
  };
}

/* ------------------------------------------------------------ settings & audit */
async function viewSettings() {
  const s = await api('GET', '/api/settings');
  STATE.settings = s;
  const tplCard = (t, i) => `<div class="card" data-tpl="${i}"><div class="grid" style="grid-template-columns:1fr">
      <input type="hidden" data-t="key" value="${esc(t.key || '')}">
      <label class="fld"><span>Title</span><input type="text" data-t="title" value="${esc(t.title)}"></label>
      <label class="fld"><span>Text ({practitioner} and {clinic_name} are filled in automatically)</span><textarea data-t="text" rows="12">${esc(t.text)}</textarea></label>
      <div class="row end"><button type="button" class="danger" data-rmtpl>Remove template</button></div></div></div>`;
  const svcRow = (x = {}) => `<tr><td><input type="text" data-s="name" value="${esc(x.name)}"></td><td style="width:130px"><input type="number" data-s="price" step="0.01" value="${x.price ?? ''}"></td><td><button type="button" class="linkbtn" data-rmsvc>✕</button></td></tr>`;
  render(`<h1>Settings</h1>
    <div class="card"><div class="section-title" style="margin-top:0">Clinic</div><form id="sf" class="grid">
      ${fieldHtml({ k: 'clinic_name', l: 'Clinic name' }, s.clinic_name)}${fieldHtml({ k: 'clinic_phone', l: 'Phone' }, s.clinic_phone)}
      ${fieldHtml({ k: 'clinic_address', l: 'Address (printed on receipts)', wide: true }, s.clinic_address)}
      ${fieldHtml({ k: 'idle_minutes', l: 'Auto-lock after (minutes)', t: 'number' }, s.idle_minutes)}
      ${fieldHtml({ k: 'tax_rate_percent', l: 'Default tax % on receipts', t: 'number' }, s.tax_rate_percent)}
      ${fieldHtml({ k: 'receipt_prefix', l: 'Receipt number prefix' }, s.receipt_prefix)}
      <div class="wide"><div class="fld"><span>Services and default prices</span></div><table class="points"><tbody id="svcs">${(s.services || []).map(svcRow).join('')}</tbody></table>
        <button type="button" class="ghost" id="addsvc" style="margin-top:.4rem">+ Add service</button></div>
      <div class="wide row end"><button class="primary">Save clinic settings</button></div></form></div>
    <div class="card"><div class="section-title" style="margin-top:0">Practitioner</div><form id="pf" class="grid">
      ${fieldHtml({ k: 'name', l: 'Full name', req: true }, s.practitioner.name)}${fieldHtml({ k: 'credentials', l: 'Credentials' }, s.practitioner.credentials)}
      ${fieldHtml({ k: 'licence_no', l: 'CCHPBC licence #', req: true }, s.practitioner.licence_no)}
      <div class="row end" style="align-self:end"><button class="primary">Save</button></div></form>
      <form id="pw" class="grid" style="margin-top:1rem">${fieldHtml({ k: 'current', l: 'Current password', t: 'password' })}${fieldHtml({ k: 'new', l: 'New password (10+ characters)', t: 'password' })}
      <div class="row end" style="align-self:end"><button>Change password</button></div></form></div>
    <h2>Consent form templates</h2>
    <div class="banner warn small">These templates are starting drafts. Review and adapt them to your own practice before use – the College does not provide or approve consent forms.</div>
    <div id="tpls">${(s.consent_templates || []).map(tplCard).join('')}</div>
    <div class="row"><button class="ghost" id="addtpl">+ Add template</button><span class="spacer"></span><button class="primary" id="savetpl">Save templates</button></div>
    ${window.CP_PHONE ? '' : `<h2>iPad patient station</h2>
    <div class="card"><p class="small">The iPad is registered as a <b>patient station</b>. It has no access to charts – it only shows the form you send to it
      (intake, consent signature, self-assessment). To register: on the iPad, open <code>${esc(location.origin)}/#/station</code> in Safari, enter your password once, then use “Add to Home Screen”.</p>
      <div id="stations"><p class="muted small">Loading…</p></div></div>`}
    <h2 id="backups">${window.CP_PHONE ? 'Google Drive storage' : 'Backups'}</h2>
    <div id="bk"><p class="muted small">Loading…</p></div>
    <h2>Records &amp; security</h2>
    <div class="card"><div class="row">${window.CP_PHONE ? '' : '<a class="btn" href="/api/backup">Download an unencrypted copy now</a>'}<a class="btn ghost" href="#/audit">Full access log</a></div>
      ${window.CP_PHONE ? '' : '<p class="small muted" style="margin-bottom:0">An unencrypted copy contains all patient records. Keep it only on an encrypted drive.</p>'}</div>`, { active: 'settings' });
  (window.CP_PHONE ? loadPhoneStoragePanel : loadBackupPanel)().catch(fail);
  const loadStations = async () => {
    const t = await api('GET', '/api/station-tasks');
    $('#stations').innerHTML = t.stations.length ? `<table><thead><tr><th>Station</th><th>Registered</th><th>Last seen</th><th></th></tr></thead><tbody>
      ${t.stations.map((x) => `<tr><td>${esc(x.name)}</td><td class="small">${fmtTs(x.created_at)}</td><td class="small">${fmtTs(x.last_seen)}</td>
        <td>${x.revoked_at ? `<span class="chip">Removed ${fmtDate(x.revoked_at.slice(0, 10))}</span>` : `<button class="danger" data-revoke="${x.id}">Remove</button>`}</td></tr>`).join('')}</tbody></table>`
      : '<p class="muted small">No station registered yet.</p>';
    $$('[data-revoke]').forEach((b) => { b.onclick = async () => {
      if (!confirm('Remove this iPad? It will need to be registered again with your password.')) return;
      try { await api('POST', `/api/stations/${b.dataset.revoke}/revoke`); loadStations(); } catch (e) { fail(e); } }; });
  };
  if (!window.CP_PHONE) loadStations().catch(fail);
  $('#addsvc').onclick = () => $('#svcs').insertAdjacentHTML('beforeend', svcRow());
  $('#svcs').onclick = (e) => { if (e.target.hasAttribute('data-rmsvc')) e.target.closest('tr').remove(); };
  $('#sf').onsubmit = async (e) => {
    e.preventDefault();
    const v = readForm(e.target);
    v.services = $$('#svcs tr').map((tr) => ({ name: $('[data-s=name]', tr).value.trim(), price: +$('[data-s=price]', tr).value || 0 })).filter((x) => x.name);
    v.idle_minutes = +v.idle_minutes || 15; v.tax_rate_percent = +v.tax_rate_percent || 0;
    try { await api('PUT', '/api/settings', v); STATE.clinic = v.clinic_name; STATE.idle = v.idle_minutes; STATE.settings = null; toast('Saved'); viewSettings(); } catch (err) { fail(err); }
  };
  $('#pf').onsubmit = async (e) => { e.preventDefault(); try { await api('PUT', '/api/profile', readForm(e.target)); toast('Saved'); } catch (err) { fail(err); } };
  $('#pw').onsubmit = async (e) => { e.preventDefault(); try { await api('POST', '/api/password', readForm(e.target)); toast('Password changed'); e.target.reset(); } catch (err) { fail(err); } };
  $('#addtpl').onclick = () => { $('#tpls').insertAdjacentHTML('beforeend', tplCard({ title: '', text: '' }, Date.now())); };
  $('#tpls').onclick = (e) => { if (e.target.hasAttribute('data-rmtpl') && confirm('Remove this template? Consents already signed keep their own copy of the text.')) e.target.closest('[data-tpl]').remove(); };
  $('#savetpl').onclick = async () => {
    const tpls = $$('[data-tpl]').map((c) => ({ key: $('[data-t=key]', c).value, title: $('[data-t=title]', c).value.trim(), text: $('[data-t=text]', c).value }));
    try { await api('PUT', '/api/settings', { consent_templates: tpls }); toast('Templates saved'); } catch (err) { fail(err); }
  };
}

async function viewAudit() {
  const a = await api('GET', '/api/audit?limit=1000');
  render(`<div class="row"><a href="#/settings">← Settings</a></div><h1>Access log</h1>
    <div class="card"><p class="small muted">Last 1,000 events. This log cannot be edited or deleted.</p><table><thead><tr><th>When</th><th>Action</th><th>Patient</th><th>By / device</th><th>Details</th></tr></thead><tbody>
    ${a.audit.map((x) => `<tr><td class="small">${fmtTs(x.ts)}</td><td>${esc(x.action.replace(/_/g, ' '))}</td>
      <td>${x.patient_id ? `<a href="#/patient/${x.patient_id}">#${x.patient_id}</a>` : ''}</td><td class="small">${esc(x.actor || '')}<div class="muted">${esc(x.ip || '')}</div></td><td class="small">${esc(x.details || '')}</td></tr>`).join('')}
    </tbody></table></div>`, { active: 'settings' });
}

/* ------------------------------------------------------------ patient self-assessment (patient mode) */
const SA_TEXT = {
  en: {
    title_pre: 'Before today\'s treatment', title_post: 'After today\'s treatment',
    hello: (n) => `Hello ${n}. Please answer a few short questions.`,
    q_adverse: 'Did you have any discomfort during or after today\'s treatment?', no: 'No', yes: 'Yes',
    q_items: 'Which ones? (choose all that apply)', other_ph: 'Please describe',
    q_sev: 'How strong was it?', sev: { mild: 'Mild', moderate: 'Moderate', severe: 'Severe' },
    q_nrs_pre: 'How strong is your main symptom right now?', q_nrs_post: 'How strong is your main symptom right now, after treatment?',
    nrs_lo: '0 = none', nrs_hi: '10 = worst imaginable', nrs_pick: 'Slide or tap to choose a number',
    q_change: 'Compared with your last visit, how are you?',
    change: { much_better: 'Much better', better: 'Better', same: 'About the same', worse: 'Worse' },
    submit: 'Submit', missing: 'Please answer all questions.',
    items: { needle_site_pain: 'Pain at needle sites', bruising_bleeding: 'Bruising or bleeding', dizziness: 'Dizziness', fatigue_drowsiness: 'Tiredness or drowsiness', nausea: 'Nausea', symptom_worse: 'Symptoms got worse', other: 'Other' },
    done: 'Thank you! Your answers have been saved.', done_sub: 'Please return the iPad to your practitioner.', already: 'This questionnaire has already been completed.',
    unlock: 'Practitioner unlock',
  },
  ko: {
    title_pre: '오늘 치료 전', title_post: '오늘 치료 후',
    hello: (n) => `${n}님, 안녕하세요. 몇 가지만 답해 주세요.`,
    q_adverse: '오늘 치료 중이나 치료 후에 불편한 점이 있었나요?', no: '없음', yes: '있음',
    q_items: '어떤 불편함이었나요? (해당하는 것을 모두 고르세요)', other_ph: '직접 적어 주세요',
    q_sev: '정도는 어땠나요?', sev: { mild: '약함', moderate: '보통', severe: '심함' },
    q_nrs_pre: '지금 주 증상은 어느 정도인가요?', q_nrs_post: '치료 후 지금 주 증상은 어느 정도인가요?',
    nrs_lo: '0 = 없음', nrs_hi: '10 = 상상할 수 있는 최악', nrs_pick: '밀거나 눌러서 숫자를 고르세요',
    q_change: '지난 방문과 비교하면 어떠신가요?',
    change: { much_better: '많이 좋아짐', better: '좋아짐', same: '같음', worse: '나빠짐' },
    submit: '제출', missing: '모든 질문에 답해 주세요.',
    items: { needle_site_pain: '침 자리 통증', bruising_bleeding: '멍·출혈', dizziness: '어지러움', fatigue_drowsiness: '피로·졸림', nausea: '메스꺼움', symptom_worse: '증상 악화', other: '기타' },
    done: '감사합니다! 답변이 저장되었습니다.', done_sub: '아이패드를 원장님께 돌려주세요.', already: '이 설문은 이미 제출되었습니다.',
    unlock: '원장 잠금 해제',
  },
};
/* English labels used in the chart (records stay in English; codes are stored) */
const SA_EN = SA_TEXT.en;

function saSummary(a) {
  const d = a.data || {};
  const parts = [`Symptom intensity (NRS 0–10): <b>${d.nrs}</b>`];
  if ((d.body_map || []).length) parts.push(`Symptom locations marked by the patient:${bodyMapHtml('sa' + a.id, d.body_map, { small: true })}`);
  if (d.change) parts.push(`Compared with last visit: <b>${esc(SA_EN.change[d.change])}</b>`);
  if (a.phase === 'post') {
    parts.push(d.adverse === 'yes'
      ? `<span class="allergy">Discomfort reported</span>: ${(d.adverse_items || []).map((k) => esc(SA_EN.items[k] || k)).join(', ')}${d.adverse_other ? ` – "${esc(d.adverse_other)}"` : ''} · severity <b>${esc(SA_EN.sev[d.severity] || d.severity)}</b>`
      : 'No discomfort reported');
  }
  return parts.join('<br>');
}
function assessmentsCard(note, assessments, { editable = true, openTasks = [] } = {}) {
  const byPhase = Object.fromEntries((assessments || []).map((a) => [a.phase, a]));
  const block = (phase, label) => {
    const a = byPhase[phase];
    const ot = openTasks.find((t) => t.kind === `selfassess_${phase}`);
    if (!a) return `<div class="sa-row"><b>${label}</b> <span class="muted">– not collected</span>
      ${ot ? ` ${waitingChip(ot)}` : (editable ? ` <button type="button" class="ghost" data-pm="${phase}" style="margin-left:.5rem">Send to iPad</button>` : '')}</div>`;
    return `<div class="sa-row"><b>${label}</b> <span class="chip info">Patient-entered</span> <span class="small muted">submitted ${fmtTs(a.submitted_at)}${a.lang === 'ko' ? ' · answered in Korean' : a.lang === 'bi' ? ' · English/Korean form' : ''}</span>
      <div style="margin-top:.3rem">${saSummary(a)}</div>
      ${(a.addenda || []).map((x) => `<div class="small" style="margin-top:.3rem;border-left:3px solid var(--line);padding-left:.5rem">Practitioner note (${fmtTs(x.recorded_at)}): ${esc(x.text)}</div>`).join('')}
      <button type="button" class="linkbtn small" data-add="${a.id}" style="margin-top:.3rem">+ Add practitioner note</button></div>`;
  };
  return `<div class="card"><div class="section-title" style="margin-top:0">Patient self-assessment (iPad)</div>
    <p class="small muted">Answers entered by the patient cannot be edited by anyone. Add a dated note to comment on them.</p>
    ${block('pre', 'Before treatment')}${block('post', 'After treatment')}</div>`;
}
function wireAssessments(root, noteId, onDone, openTasks = []) {
  $$('[data-pm]', root).forEach((b) => { b.onclick = async () => {
    try { await sendToIpad({ kind: `selfassess_${b.dataset.pm}`, ref_id: noteId }); onDone(); } catch (e) { fail(e); }
  }; });
  wireCancel(root, onDone);
  if (openTasks.length) watchTasks((t) => t.ref_id === noteId && t.kind.startsWith('selfassess'), onDone);
  $$('[data-add]', root).forEach((b) => { b.onclick = async () => {
    const v = await modal({ title: 'Note on patient self-assessment', fields: [{ k: 'text', l: 'Note', t: 'textarea', req: true }], ok: 'Add note' });
    if (!v) return;
    try { await api('POST', `/api/self-assessments/${b.dataset.add}/addenda`, v); onDone(); } catch (e) { fail(e); }
  }; });
}

/* ------------------------------------------------------------ symptom trend chart */
async function trendCard(el, pid) {
  const { trend } = await api('GET', `/api/patients/${pid}/trend`);
  if (!trend.length) { el.innerHTML = ''; return; }
  const W = 640, H = 230, L = 34, R = 92, T = 16, B = 34;
  const n = trend.length, iw = W - L - R, ih = H - T - B;
  const x = (i) => L + (n === 1 ? iw / 2 : (i * iw) / (n - 1));
  const y = (v) => T + ih - (v / 10) * ih;
  const S = [{ k: 'pre', name: 'Before treatment', color: '#257de0', hollow: true }, { k: 'post', name: 'After treatment', color: '#f47230', hollow: false }];
  const path = (k) => { let d = '', pen = false; trend.forEach((t, i) => { if (t[k] === undefined || t[k] === null) { pen = false; return; } d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(t[k]).toFixed(1)}`; pen = true; }); return d; };
  const lastOf = (k) => { for (let i = n - 1; i >= 0; i--) if (trend[i][k] !== undefined && trend[i][k] !== null) return { i, v: trend[i][k] }; return null; };
  const ends = S.map((s) => ({ s, e: lastOf(s.k) })).filter((o) => o.e);
  if (ends.length === 2 && Math.abs(y(ends[0].e.v) - y(ends[1].e.v)) < 14) { const mid = (y(ends[0].e.v) + y(ends[1].e.v)) / 2; ends[0].ly = mid - 8; ends[1].ly = mid + 8; }
  const step = Math.max(1, Math.ceil(n / 8));
  const svg = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Symptom intensity 0 to 10 by visit">
    ${[0, 5, 10].map((v) => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="#e6e9e7" stroke-width="1"/><text x="${L - 8}" y="${y(v) + 4}" text-anchor="end" font-size="11" fill="#66706b">${v}</text>`).join('')}
    ${trend.map((t, i) => (i % step === 0 || i === n - 1) ? `<text x="${x(i)}" y="${H - 12}" text-anchor="middle" font-size="11" fill="#66706b">${esc(fmtDate(t.visit_date).replace(/, \d{4}$/, ''))}</text>` : '').join('')}
    ${trend.map((t, i) => t.adverse === 'yes' ? `<text x="${x(i)}" y="${T + 2}" text-anchor="middle" font-size="12" fill="#b3261e">▲</text>` : '').join('')}
    ${S.map((s) => `<path d="${path(s.k)}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`).join('')}
    ${S.map((s) => trend.map((t, i) => (t[s.k] === undefined || t[s.k] === null) ? '' : `<circle cx="${x(i)}" cy="${y(t[s.k])}" r="4.5" fill="${s.hollow ? '#fff' : s.color}" stroke="${s.hollow ? s.color : '#fff'}" stroke-width="2"/>`).join('')).join('')}
    ${ends.map((o) => `<text x="${x(o.e.i) + 10}" y="${(o.ly ?? y(o.e.v)) + 4}" font-size="12" fill="#1d2320">${o.s.k === 'pre' ? 'Before' : 'After'} ${o.e.v}</text>`).join('')}
    ${trend.map((t, i) => `<rect data-i="${i}" x="${x(i) - Math.max(10, iw / Math.max(1, n - 1) / 2)}" y="${T}" width="${Math.max(20, iw / Math.max(1, n - 1))}" height="${ih}" fill="transparent"/>`).join('')}
  </svg>`;
  el.innerHTML = `<div class="card"><div class="section-title" style="margin-top:0">Main symptom intensity by visit (patient-reported, 0–10)</div>
    <div class="row small" style="gap:1rem;margin-bottom:.3rem">${S.map((s) => `<span><svg width="22" height="10"><line x1="1" x2="21" y1="5" y2="5" stroke="${s.color}" stroke-width="2"/><circle cx="11" cy="5" r="3.5" fill="${s.hollow ? '#fff' : s.color}" stroke="${s.hollow ? s.color : '#fff'}" stroke-width="1.5"/></svg> ${s.name}</span>`).join('')}
      <span><span style="color:#b3261e">▲</span> discomfort reported</span></div>
    <div class="chartwrap">${svg}<div class="tip" hidden></div></div>
    <details style="margin-top:.5rem"><summary class="small">Show as table</summary><table class="small"><thead><tr><th>Visit</th><th>Before</th><th>After</th><th>Change</th><th>Vs last visit</th><th>Discomfort</th></tr></thead><tbody>
      ${trend.map((t) => `<tr><td><a href="#/note/${t.note_id}">${fmtDate(t.visit_date)}</a></td><td>${t.pre ?? '—'}</td><td>${t.post ?? '—'}</td>
        <td>${t.pre !== undefined && t.post !== undefined ? (t.post - t.pre > 0 ? '+' : '') + (t.post - t.pre) : '—'}</td><td>${t.change ? esc(SA_EN.change[t.change]) : '—'}</td>
        <td>${t.adverse === 'yes' ? `${(t.adverse_items || []).map((k) => esc(SA_EN.items[k] || k)).join(', ')} (${esc(SA_EN.sev[t.severity] || '')})` : (t.adverse === 'no' ? 'None' : '—')}</td></tr>`).join('')}
    </tbody></table></details>
    <p class="small muted" style="margin-bottom:0">Patient self-report on the iPad. Gaps mean that rating was not collected at that visit.</p></div>`;
  const tip = $('.tip', el), wrap = $('.chartwrap', el);
  $$('rect[data-i]', el).forEach((r) => {
    const show = () => {
      const t = trend[+r.dataset.i];
      tip.innerHTML = `<b>${fmtDate(t.visit_date)}</b><br>Before: ${t.pre ?? '—'} · After: ${t.post ?? '—'}${t.change ? `<br>${esc(SA_EN.change[t.change])}` : ''}${t.adverse === 'yes' ? '<br><span style="color:#b3261e">Discomfort reported</span>' : ''}`;
      tip.hidden = false;
      const wb = wrap.getBoundingClientRect(), rb = r.getBoundingClientRect();
      tip.style.left = `${Math.min(wb.width - 170, Math.max(0, rb.left - wb.left + rb.width / 2 - 80))}px`; tip.style.top = '0px';
    };
    r.addEventListener('pointerenter', show); r.addEventListener('pointerdown', show);
    r.addEventListener('pointerleave', () => { tip.hidden = true; });
  });
}

/* ------------------------------------------------------------ body map (pain / symptom locations)
   Marks are stored as {view:'front'|'back', x, y (0–1 of the figure box), kind}.
   Front view is drawn facing the viewer, so the patient's RIGHT is on the viewer's LEFT. */
const BM_KINDS = {
  pain: { en: 'Pain', ko: '통증', color: '#c0392b' },
  numbness: { en: 'Numbness', ko: '저림', color: '#2563c9' },
  tingling: { en: 'Tingling', ko: '찌릿함', color: '#c27803' },
  stiffness: { en: 'Stiffness', ko: '뻣뻣함', color: '#7b3fa6' },
};
const BM_W = 360, BM_H = 761, BM_R = 12;   // size of each supplied artwork panel
function bmSymbol(kind, cx, cy, r = 6) {
  kind = 'pain';   // single mark style: the type of symptom is described in text
  const c = BM_KINDS.pain.color;
  if (kind === 'numbness') return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="#fff" stroke="${c}" stroke-width="3"/>`;
  if (kind === 'tingling') return `<path d="M${cx} ${cy - r - 1}L${cx + r + 1} ${cy}L${cx} ${cy + r + 1}L${cx - r - 1} ${cy}Z" fill="${c}" stroke="#fff" stroke-width="1.5"/>`;
  if (kind === 'stiffness') return `<rect x="${cx - r}" y="${cy - r}" width="${2 * r}" height="${2 * r}" fill="${c}" stroke="#fff" stroke-width="1.5"/>`;
  return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${c}" stroke="#fff" stroke-width="2"/>`;
}
function bmFigure(back) {
  const limbs = `<path d="M56 82Q42 86 38 104L22 262Q20 272 30 272L36 272L52 140L58 100Z"/><ellipse cx="29" cy="285" rx="9" ry="13"/>
    <path d="M68 230L99 230L97 300L93 410Q92 418 84 418L77 418L72 300Z"/><ellipse cx="83" cy="426" rx="14" ry="7"/>`;
  return `<g class="bm-body"><ellipse cx="100" cy="36" rx="21" ry="25"/><rect x="91" y="56" width="18" height="20" rx="4"/>
    <path d="M62 76Q100 68 138 76L146 96L140 200Q138 222 133 238L67 238Q62 222 60 200L54 96Z"/>
    ${limbs}<g transform="translate(200,0) scale(-1,1)">${limbs}</g></g>
    ${back ? '<path class="bm-line" d="M100 80L100 232M78 104Q86 120 84 136M122 104Q114 120 116 136"/>' : '<circle class="bm-line" cx="100" cy="196" r="1.8"/><path class="bm-line" d="M86 100Q100 108 114 100"/>'}`;
}
/* side view drawn facing the viewer's right (patient's RIGHT side); the left side view is its mirror image */
function bmSideFigure() {
  return `<g class="bm-body"><ellipse cx="100" cy="36" rx="19" ry="24"/><path d="M117 30L125 40L117 44Z"/><rect x="92" y="56" width="16" height="22" rx="4"/>
    <path d="M80 76Q102 70 120 78Q130 110 125 150Q120 190 126 232L80 236Q73 200 78 150Q71 110 80 76Z"/>
    <path d="M82 230L124 230L117 300L113 410Q112 418 104 418L95 418L88 300Z"/><path d="M92 416L122 416Q132 422 126 432L92 432Z"/>
    <path d="M94 84Q108 84 109 100L107 262Q106 272 99 272L95 272L90 140Z"/><ellipse cx="101" cy="285" rx="8" ry="13"/></g>`;
}
const BM_VIEWS = { front: ['Front', '앞'], back: ['Back', '뒤'], right: ['Right side', '오른쪽 옆'], left: ['Left side', '왼쪽 옆'] };
function bodyMapHtml(key, marks = [], { editable = false, bilingual = false, small = false } = {}) {
  const lab = (en, ko) => (bilingual ? `${en} / ${ko}` : en);
  const view = (v) => {
    const back = v === 'back', side = v === 'right' || v === 'left';
    const sideL = back ? 'L' : 'R', sideR = back ? 'R' : 'L';
    const fig = window.BM_IMG && BM_IMG[v] ? `<image href="${BM_IMG[v]}" x="0" y="0" width="${BM_W}" height="${BM_H}"/>`
      : `<g transform="scale(${BM_W / 200},${BM_H / 440})">${side ? (v === 'left' ? `<g transform="translate(200,0) scale(-1,1)">${bmSideFigure()}</g>` : bmSideFigure()) : bmFigure(back)}</g>`;
    return `<figure class="bm-view"><figcaption>${lab(...BM_VIEWS[v])}</figcaption>
      <svg viewBox="0 0 ${BM_W} ${BM_H}" data-view="${v}" role="img" aria-label="${BM_VIEWS[v][0]} body diagram">
        ${fig}
        ${side ? '' : `<text x="10" y="120" class="bm-side">${sideL}</text><text x="${BM_W - 10}" y="120" class="bm-side" text-anchor="end">${sideR}</text>`}
        <g class="bm-marks">${marks.filter((m) => m.view === v).map((m) => bmSymbol(m.kind, (m.x * BM_W).toFixed(1), (m.y * BM_H).toFixed(1), BM_R)).join('')}</g>
      </svg></figure>`;
  };
  const used = [...new Set(marks.map((m) => m.kind))];
  const legendKinds = editable && !bilingual ? Object.keys(BM_KINDS) : used;
  return `<div class="bodymap ${small ? 'small' : ''} ${editable ? 'editable' : ''}" data-bodymap="${key}">
    ${false ? `<div class="row bm-tools">${Object.entries(BM_KINDS).map(([k, o], i) => `<button type="button" class="opt bm-kind ${i === 0 ? 'on' : ''}" data-kind="${k}"><svg width="16" height="16" viewBox="-8 -8 16 16">${bmSymbol(k, 0, 0, 5)}</svg> ${o.en}</button>`).join('')}</div>` : ''}
    <div class="bm-views">${Object.keys(BM_VIEWS).map(view).join('')}</div>
    ${false ? `<div class="bm-legend small">${legendKinds.map((k) => `<span><svg width="14" height="14" viewBox="-7 -7 14 14">${bmSymbol(k, 0, 0, 4.5)}</svg> ${lab(BM_KINDS[k].en, BM_KINDS[k].ko)}</span>`).join('')}</div>` : ''}
    ${editable ? `<div class="row small muted bm-help"><span>${lab('Tap to mark · tap a mark to remove', '눌러서 표시 · 표시를 다시 누르면 지워집니다')}</span><span class="spacer"></span>
      <button type="button" class="linkbtn small" data-bm-clear>${lab('Clear all', '모두 지우기')}</button></div>` : ''}</div>`;
}
/* make a rendered body map editable; state lives on the element as el._marks */
function wireBodyMap(el, marks, onChange) {
  el._marks = (marks || []).map((m) => ({ ...m }));
  let kind = 'pain';
  const redraw = () => {
    $$('svg[data-view]', el).forEach((svg) => {
      $('.bm-marks', svg).innerHTML = el._marks.filter((m) => m.view === svg.dataset.view)
        .map((m) => bmSymbol(m.kind, (m.x * BM_W).toFixed(1), (m.y * BM_H).toFixed(1), BM_R)).join('');
    });
  };
  $$('.bm-kind', el).forEach((b) => { b.onclick = () => { kind = b.dataset.kind; $$('.bm-kind', el).forEach((x) => x.classList.toggle('on', x === b)); }; });
  $$('svg[data-view]', el).forEach((svg) => {
    svg.addEventListener('pointerup', (e) => {
      const pt = svg.createSVGPoint(); pt.x = e.clientX; pt.y = e.clientY;
      const p = pt.matrixTransform(svg.getScreenCTM().inverse());
      if (p.x < 0 || p.x > BM_W || p.y < 0 || p.y > BM_H) return;
      const v = svg.dataset.view;
      const hit = el._marks.findIndex((m) => m.view === v && Math.hypot(m.x * BM_W - p.x, m.y * BM_H - p.y) < BM_R * 1.8);
      if (hit >= 0) el._marks.splice(hit, 1);
      else if (el._marks.length < 40) el._marks.push({ view: v, x: +(p.x / BM_W).toFixed(4), y: +(p.y / BM_H).toFixed(4), kind });
      redraw(); onChange && onChange(el._marks);
    });
  });
  const clr = $('[data-bm-clear]', el);
  if (clr) clr.onclick = () => { el._marks = []; redraw(); onChange && onChange(el._marks); };
  el._set = (m) => { el._marks = (m || []).map((x) => ({ ...x })); redraw(); onChange && onChange(el._marks); };
}


/* ------------------------------------------------------------ backup settings panel */
/* Phone edition: records live encrypted on Google Drive; the page around this screen ("shell") does the storage. */
async function loadPhoneStoragePanel() {
  const st = await window.CP_PHONE.shell('status');
  const ki = (await window.CP_PHONE.shell('keyInfo')) || {};
  const s = (await api('GET', '/api/settings')).settings || {};
  const days = s.backup_daily_days || 30;
  $('#bk').innerHTML = `<div class="card">
    <div class="row"><b>Records are stored encrypted on Google Drive</b><span class="spacer"></span>
      ${st.pending ? '<span class="chip bad">Not uploaded yet</span>' : '<span class="chip ok">Saved</span>'}</div>
    <p class="small">Encryption: AES-256-GCM, done on this device before upload. Google cannot read the files. Nothing readable is kept on this phone; if the connection drops, changes wait here encrypted until they are uploaded.</p>
    <table><tbody>
      <tr><td class="muted small">Google account</td><td>${esc(st.account || '—')}</td></tr>
      <tr><td class="muted small">Drive folder</td><td>${esc(st.folder || '—')}</td></tr>
      <tr><td class="muted small">Last saved to Drive</td><td>${st.last_saved ? fmtTs(st.last_saved) : '—'}</td></tr>
      <tr><td class="muted small">Daily copies on Drive</td><td>${(st.snapshots || []).length} (newest ${esc((st.snapshots || [])[0] || '—')})</td></tr>
      <tr><td class="muted small">Encryption key ID</td><td><code>${esc(st.key_id || '—')}</code>${ki.key_created ? ` <span class="small muted">since ${fmtTs(ki.key_created)}</span>` : ''}</td></tr>
      <tr><td class="muted small">Recovery key</td><td>${ki.recovery ? `Issued ${fmtTs(ki.recovery_created)}` : '<span class="chip bad">None – issue one now</span>'}</td></tr></tbody></table>
    <div class="row" style="margin-top:.75rem"><button class="primary" id="savenow">Save to Drive now</button></div></div>
  <div class="card"><h3 style="margin-top:0">Encryption passphrase &amp; recovery key · 암호화 암호와 복구 키</h3>
    <p class="small">The records open with the <b>encryption passphrase</b> or the <b>recovery key</b>. Keep both on paper, in different places. Neither is stored on Google Drive or on this phone.</p>
    <div class="row wrap"><button id="chpass">Change passphrase · 암호 바꾸기</button>
      <button id="rkey">${ki.recovery ? 'Issue new recovery key · 복구 키 새로 발급' : 'Issue recovery key · 복구 키 발급'}</button>
      <button class="ghost" id="rekey">Forgot both? Replace key · 둘 다 잊었을 때 열쇠 교체</button></div>
    <p class="small muted" style="margin-bottom:0">A new recovery key replaces the encryption key and re-encrypts every file on Drive, so the old recovery key stops working everywhere.</p></div>
  <div class="card"><form id="ret" class="grid">
    <label class="fld"><span>Keep daily copies for</span><select name="backup_daily_days">${[30, 90, 365].map((d) => `<option value="${d}" ${d === days ? 'selected' : ''}>${d} days</option>`).join('')}</select></label>
    <label class="chk" style="align-self:end"><input type="checkbox" name="backup_keep_monthly" ${s.backup_keep_monthly !== false ? 'checked' : ''}><span>Also keep one copy per month (indefinitely)</span></label>
    <div class="row end" style="align-self:end"><button>Save</button></div></form>
    <p class="small muted" style="margin-bottom:0">The retention of these copies is separate from the legal retention of patient records (16 years from the last entry, or longer for minors) – the main record on Drive keeps everything.
    To open the records on a laptop, use <b>Restore-Careplus</b> with the passphrase (see the guide).</p></div>`;
  $('#savenow').onclick = async () => { try { const r = await window.CP_PHONE.shell('saveNow'); toast(r.ok ? 'Saved to Google Drive' : (r.error || 'Not saved'), r.ok ? 'ok' : 'bad'); } catch (e) { fail(e); } loadPhoneStoragePanel().catch(fail); };
  const keyOp = (op) => async () => {
    const r = await window.CP_PHONE.shell(op);
    if (r && r.ok) toast(r.message, 'ok'); else if (r && r.error && r.error !== '취소했습니다.') toast(r.error, 'bad');
    loadPhoneStoragePanel().catch(fail);
  };
  $('#chpass').onclick = keyOp('changePassphrase');
  $('#rkey').onclick = keyOp('reissueRecovery');
  $('#rekey').onclick = keyOp('replaceKey');
  $('#ret').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    try { await api('PUT', '/api/settings', { backup_daily_days: +f.backup_daily_days.value, backup_keep_monthly: f.backup_keep_monthly.checked }); toast('Saved'); } catch (err) { fail(err); }
  };
}

async function loadBackupPanel() {
  const b = await api('GET', '/api/backup/status');
  const st = b.status || {};
  const kb = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
  const when = (n) => { const m = n.match(/careplus-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})/); return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}` : n; };
  const list = (arr) => arr.length ? `<table class="small"><tbody>${arr.slice(0, 12).map((f) => `<tr><td>${esc(when(f.name))}</td><td class="muted">${esc(f.name)}</td><td style="text-align:right">${kb(f.size)}</td></tr>`).join('')}</tbody></table>
      ${arr.length > 12 ? `<p class="small muted">…and ${arr.length - 12} more</p>` : ''}` : '<p class="small muted">None yet.</p>';
  const ok = (t) => (t ? `<span class="chip ok">${esc(fmtTs(t))}</span>` : '<span class="chip">never</span>');
  $('#bk').innerHTML = `
    ${b.warning ? `<div class="banner ${st.last_error ? 'bad' : 'warn'}">${esc(b.warning)}</div>` : '<div class="banner ok">Backups are up to date.</div>'}
    <div class="card"><div class="section-title" style="margin-top:0">Status</div><dl class="kv">
      <dt>Last backup on this computer</dt><dd>${ok(st.last_local)}</dd>
      <dt>Last encrypted off-site backup</dt><dd>${ok(st.last_external)}${st.last_verified ? ' <span class="small muted">decrypted and checked after writing</span>' : ''}</dd>
      ${st.last_error ? `<dt>Last problem</dt><dd class="allergy">${esc(st.last_error)} <span class="small muted">(${esc(fmtTs(st.last_error_at))})</span></dd>` : ''}
      <dt>Schedule</dt><dd>${b.enabled ? `Every day at ${esc(b.backup_time)} (or as soon as the computer is on, if that time was missed)` : '<span class="allergy">Automatic backup is off</span>'}</dd></dl>
      <div class="row" style="margin-top:.75rem"><button class="primary" id="bknow">Back up now</button></div></div>

    <div class="card"><div class="section-title" style="margin-top:0">1. Encryption passphrase</div>
      ${!b.have_crypto ? `<div class="banner bad small">The encryption module is not installed, so nothing can be sent off-site. Close Careplus and run <b>Start-Careplus.bat</b> once while connected to the internet (it installs it), or run <code>py -3 -m pip install cryptography</code>.</div>` : ''}
      <p class="small">Off-site backups are encrypted with AES-256 using a passphrase that only you know. <b>Write it down and keep it somewhere safe outside the clinic computer</b> – without it, an off-site backup cannot be opened, by you or anyone else.</p>
      ${b.key_set ? `<p class="small"><span class="chip ok">Passphrase set</span> ${esc(fmtTs(b.key_created))}</p>
        <details><summary class="small">Change passphrase</summary><p class="small muted">Older backups still need the old passphrase. Keep both.</p>${passForm()}</details>` : passForm()}
    </div>

    <div class="card"><div class="section-title" style="margin-top:0">2. Off-site folder (Google Drive)</div>
      <ol class="small" style="padding-left:1.2rem;margin-top:0">
        <li>Install <b>Google Drive for desktop</b> on this computer and sign in (use a separate account with 2-step verification).</li>
        <li>In Google Drive, create a folder such as <b>Careplus Backups</b>. Do not share it.</li>
        <li>Paste that folder's location below, e.g. <code>G:\\My Drive\\Careplus Backups</code>.</li></ol>
      <form id="bkf" class="grid">
        ${fieldHtml({ k: 'backup_external_dir', l: 'Off-site backup folder', wide: true, ph: 'G:\\My Drive\\Careplus Backups' }, b.external_dir)}
        ${fieldHtml({ k: 'backup_enabled', l: 'Automatic daily backup', t: 'check' }, b.enabled)}
        ${fieldHtml({ k: 'backup_time', l: 'Daily backup time (after clinic hours)', t: 'time' }, b.backup_time)}
        ${fieldHtml({ k: 'backup_daily_days', l: 'Keep daily backups for', t: 'select', opts: [['30', '30 days'], ['90', '90 days'], ['365', '1 year']] }, String(b.daily_days))}
        ${fieldHtml({ k: 'backup_keep_monthly', l: 'After that, keep one backup per month (indefinitely)', t: 'check', wide: true }, b.keep_monthly)}
        <div class="wide row end"><button class="primary">Save</button></div></form>
      <p class="small muted">Only encrypted files (<code>.cpbk</code>) are written to this folder. Google Drive uploads them automatically.</p></div>

    <div class="card"><div class="section-title" style="margin-top:0">Kept backups</div>
      <p class="small muted">Every day for the last ${b.daily_days === 365 ? 'year' : b.daily_days + ' days'}${b.keep_monthly ? ', then one per month (kept indefinitely)' : '; older backups are deleted'}.
        These backups are separate from the 16-year retention of the records themselves: the live database keeps every record.</p>
      <h3>Off-site (encrypted)</h3>${b.external_dir ? list(b.external) : '<p class="small muted">Not set up.</p>'}
      <h3>This computer</h3><p class="small muted">${esc(b.local_dir)}</p>${list(b.local)}</div>

    <div class="card"><div class="section-title" style="margin-top:0">Restoring</div>
      <ol class="small" style="padding-left:1.2rem;margin:0">
        <li>Close the Careplus window (stop the server).</li>
        <li>Drag the backup file (<code>.cpbk</code> from Google Drive, or <code>.db</code> from the backups folder) onto <b>Restore-Careplus.bat</b>.</li>
        <li>Enter the backup passphrase, check the patient count it shows, and type YES. The current database is kept as a separate file, so a restore can be undone.</li>
        <li>Start Careplus again.</li></ol>
      <p class="small muted" style="margin-bottom:0">On a new computer: install Python, copy the Careplus folder, then restore the latest <code>.cpbk</code> from Google Drive.</p></div>`;

  $('#bknow').onclick = async () => {
    $('#bknow').disabled = true; $('#bknow').textContent = 'Backing up…';
    try { const r = await api('POST', '/api/backup/run'); toast(r.status.last_error ? r.status.last_error : 'Backup complete', r.status.last_error ? 'bad' : 'ok'); }
    catch (e) { fail(e); }
    await refreshWarning(); loadBackupPanel().catch(fail);
  };
  const pf = $('#ppf');
  if (pf) pf.onsubmit = async (e) => {
    e.preventDefault();
    try { await api('POST', '/api/backup/passphrase', readForm(e.target)); toast('Passphrase saved – write it down'); loadBackupPanel().catch(fail); } catch (err) { fail(err); }
  };
  $('#bkf').onsubmit = async (e) => {
    e.preventDefault();
    const v = readForm(e.target);
    if (!v.backup_enabled && !confirm('Turn off automatic backup? Records could be lost if this computer fails.')) return;
    if (!v.backup_keep_monthly && !confirm('Stop keeping monthly backups? Backups older than the daily period will be deleted.')) return;
    try { await api('PUT', '/api/settings', v); toast('Saved'); await refreshWarning(); loadBackupPanel().catch(fail); } catch (err) { fail(err); }
  };
}
function passForm() {
  return `<form id="ppf" class="grid">
    ${fieldHtml({ k: 'passphrase', l: 'Backup passphrase (12+ characters; a short sentence works well)', t: 'password' })}
    ${fieldHtml({ k: 'confirm', l: 'Repeat passphrase', t: 'password' })}
    ${fieldHtml({ k: 'password', l: 'Your login password (to confirm it is you)', t: 'password' })}
    <div class="row end" style="align-self:end"><button class="primary">Save passphrase</button></div></form>`;
}
async function refreshWarning() { try { applyState(await api('GET', '/api/state')); } catch (e) { /* ignore */ } }


/* ------------------------------------------------------------ documents: photograph forms with the phone camera -> one PDF */
const readAsDataURL = (file) => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => no(new Error('The file could not be read')); r.readAsDataURL(file); });
function loadImage(src) {
  return new Promise((ok, no) => { const im = new Image(); im.onload = () => ok(im);
    im.onerror = () => no(new Error('This photo format cannot be read here. On iPhone: Settings → Camera → Formats → Most Compatible.')); im.src = src; });
}
async function photoToJpeg(file, rotate = 0) {
  const im = await loadImage(typeof file === 'string' ? file : await readAsDataURL(file));
  const max = 1800, sc = Math.min(1, max / Math.max(im.naturalWidth, im.naturalHeight));
  const w = Math.round(im.naturalWidth * sc), h = Math.round(im.naturalHeight * sc);
  const c = document.createElement('canvas'), turn = rotate % 180 !== 0;
  c.width = turn ? h : w; c.height = turn ? w : h;
  const x = c.getContext('2d');
  x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
  x.translate(c.width / 2, c.height / 2); x.rotate((rotate * Math.PI) / 180); x.drawImage(im, -w / 2, -h / 2, w, h);
  return c.toDataURL('image/jpeg', 0.82);
}

async function tabDocs(el, d) {
  const p = d.patient;
  const r = await api('GET', `/api/patients/${p.id}/documents`);
  const st = { pages: [], pdf: null };
  el.innerHTML = `<div class="card"><div class="section-title" style="margin-top:0">Add a document</div>
      <p class="small muted">Photograph a signed form with the phone camera (several pages become one PDF), or attach an existing PDF.</p>
      <div class="grid">
        ${fieldHtml({ k: 'doc_type', l: 'Type', t: 'select', opts: r.types, def: r.types[0] })}
        ${fieldHtml({ k: 'doc_date', l: 'Date on the document', t: 'date', def: today() })}
        ${fieldHtml({ k: 'title', l: 'Title (optional)', ph: 'e.g. Sun Life direct billing authorization' })}
        ${fieldHtml({ k: 'note', l: 'Note (optional)' })}</div>
      <div class="row" style="margin-top:.75rem">
        <label class="btn primary">Take photo<input type="file" id="cam" accept="image/*" capture="environment" hidden></label>
        <label class="btn">Choose photos or PDF<input type="file" id="pick" accept="image/*,application/pdf,.pdf" multiple hidden></label></div>
      <div id="pages" class="doc-pages"></div>
      <div class="row end" style="margin-top:.75rem"><button class="ghost" id="dclear" hidden>Start over</button><button class="primary" id="dsave" disabled>Save to patient record</button></div></div>
    <div class="card"><div class="section-title" style="margin-top:0">Documents</div>
      ${r.documents.length ? r.documents.map((x) => `<div class="doc-row ${x.voided_at ? 'voided' : ''}">
        <div style="flex:1"><b>${esc(x.title)}</b> <span class="chip">${esc(x.doc_type)}</span>
          <div class="small muted">${fmtDate(x.doc_date)} · ${x.pages ? `${x.pages} page${x.pages > 1 ? 's' : ''} · ` : ''}${esc(x.source)} · ${Math.max(1, Math.round(x.size / 1024))} KB · added ${fmtTs(x.uploaded_at)}</div>
          ${x.note ? `<div class="small">${esc(x.note)}</div>` : ''}
          ${x.voided_at ? `<div class="small allergy">Entered in error (${fmtTs(x.voided_at)}): ${esc(x.void_reason)}</div>` : ''}</div>
        <a class="btn" href="${esc(x.url)}" target="_blank" rel="noopener">Open PDF</a>
        ${x.voided_at ? '' : `<button class="ghost small" data-void="${x.id}">Entered in error</button>`}</div>`).join('') : '<p class="muted">No documents yet.</p>'}
      <p class="small muted" style="margin-bottom:0">Documents are stored inside the patient record and included in encrypted backups. They cannot be deleted; a wrong upload is marked “entered in error”.</p></div>`;

  const draw = () => {
    const box = $('#pages', el);
    if (st.pdf) box.innerHTML = `<div class="banner info small">PDF selected: <b>${esc(st.pdf.name)}</b> (${Math.max(1, Math.round(st.pdf.size / 1024))} KB)</div>`;
    else box.innerHTML = st.pages.map((pg, i) => `<figure class="doc-page"><img src="${pg}" alt="Page ${i + 1}"><figcaption>Page ${i + 1}</figcaption>
      <div class="row doc-tools"><button type="button" class="ghost" data-mv="${i}" data-d="-1" ${i === 0 ? 'disabled' : ''} aria-label="Move earlier">◀</button>
        <button type="button" class="ghost" data-rot="${i}" aria-label="Rotate">⟳</button>
        <button type="button" class="ghost" data-mv="${i}" data-d="1" ${i === st.pages.length - 1 ? 'disabled' : ''} aria-label="Move later">▶</button>
        <button type="button" class="danger" data-rm="${i}" aria-label="Remove">✕</button></div></figure>`).join('');
    $('#dsave', el).disabled = !(st.pdf || st.pages.length);
    $('#dclear', el).hidden = !(st.pdf || st.pages.length);
    $('#dsave', el).textContent = st.pages.length ? `Save ${st.pages.length} page${st.pages.length > 1 ? 's' : ''} as PDF` : 'Save to patient record';
    $$('[data-mv]', box).forEach((b) => { b.onclick = () => { const i = +b.dataset.mv, j = i + +b.dataset.d; [st.pages[i], st.pages[j]] = [st.pages[j], st.pages[i]]; draw(); }; });
    $$('[data-rm]', box).forEach((b) => { b.onclick = () => { st.pages.splice(+b.dataset.rm, 1); draw(); }; });
    $$('[data-rot]', box).forEach((b) => { b.onclick = async () => { const i = +b.dataset.rot; st.pages[i] = await photoToJpeg(st.pages[i], 90); draw(); }; });
  };
  const add = async (files) => {
    for (const f of files) {
      const isPdf = f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
      try {
        if (isPdf) {
          if (st.pages.length) { toast('Save or clear the photos before attaching a PDF', 'warn'); continue; }
          if (f.size > 20 * 1024 * 1024) { toast('PDF is larger than 20 MB', 'warn'); continue; }
          st.pdf = { name: f.name, size: f.size, data: (await readAsDataURL(f)).replace(/^data:[^;]*;base64,/, 'data:application/pdf;base64,') };
        } else {
          if (st.pdf) { toast('A PDF is already selected – start over to use photos', 'warn'); continue; }
          st.pages.push(await photoToJpeg(f));
        }
      } catch (e) { fail(e); }
    }
    draw();
  };
  $('#cam', el).onchange = (e) => { add([...e.target.files]); e.target.value = ''; };
  $('#pick', el).onchange = (e) => { add([...e.target.files]); e.target.value = ''; };
  $('#dclear', el).onclick = () => { st.pages = []; st.pdf = null; draw(); };
  $('#dsave', el).onclick = async () => {
    const v = readForm(el.querySelector('.card'));
    const body = { doc_type: v.doc_type, doc_date: v.doc_date, title: v.title, note: v.note };
    if (st.pdf) body.pdf = st.pdf.data; else body.pages = st.pages;
    $('#dsave', el).disabled = true; $('#dsave', el).textContent = 'Saving…';
    try { await api('POST', `/api/patients/${p.id}/documents`, body); toast('Document saved'); viewPatient(p.id, 'docs'); }
    catch (e) { fail(e); draw(); }
  };
  $$('[data-void]', el).forEach((b) => { b.onclick = async () => {
    const v = await modal({ title: 'Mark as entered in error', html: '<p class="small muted">The document is kept (it cannot be deleted) but is marked as entered in error.</p>',
      fields: [{ k: 'reason', l: 'Reason', req: true, ph: 'e.g. wrong patient' }], ok: 'Mark', danger: true });
    if (!v) return;
    try { await api('POST', `/api/documents/${b.dataset.void}/void`, v); viewPatient(p.id, 'docs'); } catch (e) { fail(e); }
  }; });
  draw();
}
