/* Careplus EMR - iPad patient station.
   The iPad is registered once with the practitioner's password and then only ever sees the single form
   the practitioner sends from the desktop. It has no practitioner login and cannot open charts. */
'use strict';

const ST = { timer: null, taskId: undefined, busy: false };
/* Every patient screen shows English and Korean together; there is no language switch.
   Answers are codes or English text, so nothing needs translating later (CCHPBC 1.4). */

const STX = {
  en: {
    welcome: 'Welcome', idle: 'Your practitioner will send a form to this iPad when it is needed.',
    offline: 'Connecting to the clinic computer…', thanks: 'Thank you!', saved: 'Your answers have been saved.',
    return: 'Please return the iPad to your practitioner.', unavailable: 'This form is no longer available.',
    // consent
    patient: 'Patient', dob: 'Date of birth',
    acks: ['I have read this form (or it has been read or explained to me) and I understand it.',
      'I had the opportunity to ask questions, and my questions were answered to my satisfaction.',
      'I understand I may withdraw or change my consent at any time.'],
    signing_as: 'I am signing as', roles: { patient: 'The patient', substitute_decision_maker: 'Substitute decision maker', parent_guardian: 'Parent / legal guardian' },
    print_name: 'Print full name', signature: 'Signature', sign_hint: 'Sign here with your finger or Apple Pencil', clear: 'Clear signature', date: 'Date',
    decline: 'I do not consent', consent_sign: 'I consent – Sign',
    decline_title: 'You have chosen not to consent', decline_body: 'That is your right. Treatment will not go ahead. Your practitioner will talk with you about other options.',
    confirm: 'Confirm', back: 'Go back', consent_recorded: 'Your consent has been recorded.', decision_recorded: 'Your decision has been recorded.',
    // intake
    intake_new: 'New patient form', intake_update: 'Please review your information',
    verify: (n) => `Hello ${n}. Please enter your date of birth to continue.`, cont: 'Continue',
    privacy_t: 'Privacy notice',
    privacy: 'We collect the personal and health information on this form to assess and treat you safely, to keep the health records required by law and by our regulator (CCHPBC), and for billing. It is kept confidential and shared only with your consent or as permitted or required by law. You may ask to see or get a copy of your record.',
    privacy_ack: 'I have read the privacy notice.',
    s_you: 'About you', s_contact: 'Contact', s_em: 'Emergency contact', s_docs: 'Your doctors', s_health: 'Your health', s_ins: 'Insurance',
    first: 'Legal first name (as on your BC Services Card)', last: 'Legal last name', pref: 'Preferred name (optional)',
    sex: 'Sex', sexo: [['', '—'], ['Female', 'Female'], ['Male', 'Male'], ['Intersex', 'Intersex'], ['Prefer not to say', 'Prefer not to say']],
    gender: 'Gender identity (optional)', pronouns: 'Pronouns (optional)',
    phone: 'Mobile phone', email: 'Email', address: 'Home address',
    em_name: 'Name', em_rel: 'Relationship to you', em_phone: 'Phone',
    gp: 'Family doctor (name and clinic)', ref: 'Who referred you? (if anyone)',
    allergies: 'Allergies (medicine, food, latex, metal, adhesive tape…)', meds: 'Medications and supplements you take now',
    cond: 'Current health conditions', hist: 'Past medical history', surg: 'Surgeries, injuries, hospital stays',
    none: 'None',
    risk_q: 'Do any of these apply to you? (tap all that apply)',
    risks: { pacemaker: 'Pacemaker or other implanted electrical device', blood_thinner: 'Blood thinners (e.g., warfarin, apixaban)', bleeding: 'Bleeding disorder or bruise easily',
      diabetes: 'Diabetes', epilepsy: 'Epilepsy or seizures', immune: 'Weakened immune system', heart: 'Heart condition', bp: 'High or low blood pressure',
      fainting: 'Fainting or fear of needles', metal: 'Metal (nickel) allergy', cancer: 'Cancer – current or past', skin: 'Skin condition in treatment area' },
    risk_more: 'Anything else your practitioner should know', preg: 'Pregnancy / breastfeeding',
    prego: [['', '—'], ['Not applicable', 'Not applicable'], ['Not pregnant', 'Not pregnant'], ['Pregnant', 'Pregnant'], ['Possibly pregnant', 'Possibly pregnant'], ['Breastfeeding', 'Breastfeeding']],
    ins: 'ICBC claim number (if a car accident) and extended health plan',
    submit: 'Submit', required: 'Please complete the required fields (marked *).',
  },
  ko: {
    welcome: '환영합니다', idle: '필요할 때 원장님이 이 아이패드로 작성할 양식을 보내 드립니다.',
    offline: '클리닉 컴퓨터에 연결하는 중…', thanks: '감사합니다!', saved: '답변이 저장되었습니다.',
    return: '아이패드를 원장님께 돌려주세요.', unavailable: '이 양식은 더 이상 사용할 수 없습니다.',
    patient: '환자', dob: '생년월일',
    acks: ['이 동의서를 읽었거나 설명을 들었으며 내용을 이해했습니다.', '질문할 기회가 있었고, 질문에 충분한 답변을 받았습니다.', '언제든지 동의를 철회하거나 변경할 수 있음을 이해합니다.'],
    signing_as: '서명자', roles: { patient: '환자 본인', substitute_decision_maker: '대리 결정권자', parent_guardian: '부모 / 법정 보호자' },
    print_name: '성명 (정자로)', signature: '서명', sign_hint: '손가락이나 애플펜슬로 이곳에 서명하세요', clear: '서명 지우기', date: '날짜',
    decline: '동의하지 않습니다', consent_sign: '동의합니다 – 서명',
    decline_title: '동의하지 않기로 하셨습니다', decline_body: '이는 환자분의 권리입니다. 치료는 진행되지 않으며, 원장님이 다른 방법에 대해 말씀드릴 것입니다.',
    confirm: '확인', back: '돌아가기', consent_recorded: '동의가 기록되었습니다.', decision_recorded: '결정이 기록되었습니다.',
    intake_new: '신규 환자 정보', intake_update: '등록된 정보를 확인해 주세요',
    verify: (n) => `${n}님, 안녕하세요. 계속하려면 생년월일을 입력해 주세요.`, cont: '계속',
    privacy_t: '개인정보 안내',
    privacy: '이 양식의 개인정보와 건강정보는 안전한 진단·치료, 법령과 규제기관(CCHPBC)이 요구하는 진료기록 보관, 그리고 청구를 위해 수집합니다. 정보는 비밀로 유지되며, 환자분의 동의가 있거나 법이 허용·요구하는 경우에만 공유됩니다. 본인 기록의 열람이나 사본을 요청하실 수 있습니다.',
    privacy_ack: '개인정보 안내를 읽었습니다.',
    s_you: '기본 정보', s_contact: '연락처', s_em: '비상 연락처', s_docs: '주치의', s_health: '건강 정보', s_ins: '보험',
    first: '이름 (BC Services Card의 영문 이름)', last: '성 (영문)', pref: '불리고 싶은 이름 (선택)',
    sex: '성별', sexo: [['', '—'], ['Female', '여성'], ['Male', '남성'], ['Intersex', '간성'], ['Prefer not to say', '밝히지 않음']],
    gender: '성 정체성 (선택)', pronouns: '선호 대명사 (선택)',
    phone: '휴대전화', email: '이메일', address: '주소',
    em_name: '이름', em_rel: '관계', em_phone: '전화번호',
    gp: '주치의 (이름과 병원)', ref: '소개해 준 의료인 (있는 경우)',
    allergies: '알레르기 (약, 음식, 라텍스, 금속, 반창고 등)', meds: '현재 복용 중인 약과 영양제',
    cond: '현재 앓고 있는 질환', hist: '과거 병력', surg: '수술, 부상, 입원 경력',
    none: '없음',
    risk_q: '해당하는 항목을 모두 눌러 주세요',
    risks: { pacemaker: '심장박동기 등 체내 전기 장치', blood_thinner: '혈액 희석제 복용 (와파린 등)', bleeding: '출혈 질환 또는 멍이 잘 듦',
      diabetes: '당뇨', epilepsy: '뇌전증 또는 경련', immune: '면역 저하', heart: '심장 질환', bp: '고혈압 또는 저혈압',
      fainting: '실신 경험 또는 바늘 공포', metal: '금속(니켈) 알레르기', cancer: '암 (현재 또는 과거)', skin: '치료 부위의 피부 질환' },
    risk_more: '그 밖에 원장님이 알아야 할 사항', preg: '임신 / 수유',
    prego: [['', '—'], ['Not applicable', '해당 없음'], ['Not pregnant', '임신 아님'], ['Pregnant', '임신 중'], ['Possibly pregnant', '임신 가능성 있음'], ['Breastfeeding', '수유 중']],
    ins: 'ICBC 클레임 번호 (교통사고인 경우)와 가입한 건강보험',
    submit: '제출', required: '필수 항목(*)을 모두 입력해 주세요.',
  },
};
const RISK_EN = STX.en.risks;
const E = STX.en, K = STX.ko;
const BI2 = (en, ko) => `${en} · ${ko}`;                       // one-line bilingual text (toasts, titles)
const HANGUL = /[ㄱ-ㆎ가-힣]/;
const EN_ONLY = 'Please write in English · 영어로 적어 주세요';
const stSubmit = (id, body) => api('POST', `/api/station/tasks/${id}/submit`, body);

/* ------------------------------------------------------------ loop */
async function viewStation() {
  clearInterval(ST.timer);
  ST.taskId = undefined; ST.busy = false;
  const tick = async () => {
    if (!location.hash.startsWith('#/station')) { clearInterval(ST.timer); return; }
    if (ST.busy) return;
    let s;
    try { s = await api('GET', '/api/station/state'); }
    catch (e) { if (!ST.taskId) stationMessage(E.offline, K.offline, '', ''); return; }
    if (!s.paired) { clearInterval(ST.timer); return stationPair(); }
    const t = s.task, id = t ? t.id : null;
    if (id === ST.taskId) return;                       // keep the screen (and anything typed) as it is
    ST.taskId = id;
    if (!t) return stationIdle(s);
    if (t.kind === 'consent') return stationConsent(t);
    if (t.kind.startsWith('selfassess')) return stationSelfAssess(t);
    return stationIntake(t);
  };
  await tick();
  ST.timer = setInterval(tick, 3000);
}
function stationMessage(bigEn, bigKo, subEn, subKo) {
  render(`<div class="kiosk-done"><div class="big">${esc(bigEn)}</div><div class="big-ko">${esc(bigKo)}</div>
    ${subEn ? `<p>${esc(subEn)}</p><p class="muted">${esc(subKo)}</p>` : ''}</div>`, { nav: false });
}
function stationIdle(s) {
  render(`<div class="kiosk-done" style="padding-top:6rem"><div class="big">${esc(E.welcome)}</div><div class="big-ko">${esc(K.welcome)}</div>
      <div style="font-size:1.2rem;margin:1rem 0 1.5rem">${esc(s.clinic_name || '')}</div><p>${esc(E.idle)}</p><p class="muted">${esc(K.idle)}</p></div>
    <p class="small muted" style="text-align:center;margin-top:4rem">Patient station: ${esc(s.name)}</p>`, { nav: false });
}
function stationDone(en, ko) {
  ST.busy = true;
  stationMessage(E.thanks, K.thanks, `${en} ${E.return}`, `${ko} ${K.return}`);
  setTimeout(() => { ST.busy = false; ST.taskId = undefined; }, 6000);
}
function stationGone() { ST.taskId = undefined; toast(BI2(E.unavailable, K.unavailable), 'warn'); }

function stationPair() {
  render(`<div class="card" style="max-width:460px;margin:3rem auto">
    <h1>Register this iPad as a patient station</h1>
    <p class="small muted">Practitioner only. After registration this iPad shows only the forms you send from the desktop. It cannot open patient charts.</p>
    <form id="pf" class="grid" style="grid-template-columns:1fr">
      ${fieldHtml({ k: 'name', l: 'Station name', def: 'Front iPad' })}
      ${fieldHtml({ k: 'password', l: 'Practitioner password', t: 'password', req: true })}
      <button class="primary">Register</button></form></div>`, { nav: false });
  $('#pf').onsubmit = async (e) => {
    e.preventDefault();
    try { await api('POST', '/api/station/pair', readForm(e.target)); toast('Registered'); viewStation(); } catch (err) { fail(err); }
  };
}

/* ------------------------------------------------------------ consent signature */
function stationConsent(t) {
  const st = { acks: new Set(), role: t.sdm ? 'substitute_decision_maker' : 'patient', name: t.sdm || t.minor ? '' : `${t.first_name} ${t.last_name}` };
  render(`<div class="row"><b>${esc(t.clinic_name || '')}</b></div>
    <h1 style="margin-top:1rem">${esc(t.title)}</h1>
    <p>${BI(E.patient, K.patient)} <b>${esc(t.first_name)} ${esc(t.last_name)}</b> · ${esc(E.dob)} / ${esc(K.dob)} ${esc(t.dob)}</p>
    <div class="consent-text">${esc(t.body)}</div>
    <div class="card" style="margin-top:1rem">
      ${E.acks.map((a, i) => `<label class="chk"><input type="checkbox" data-ack="${i}"><span>${BI(a, K.acks[i])}</span></label>`).join('')}
      <div class="grid" style="margin-top:.75rem">
        <label class="fld"><span>${BI(E.signing_as, K.signing_as)}</span><select id="role">${Object.keys(E.roles).map((k) => `<option value="${k}" ${k === st.role ? 'selected' : ''}>${esc(`${E.roles[k]} / ${K.roles[k]}`)}</option>`).join('')}</select></label>
        <label class="fld"><span>${BI('Print full name (in English letters)', '성명 (영문으로)', true)}</span><input type="text" id="sname" value="${esc(st.name)}" lang="en" autocapitalize="words">
          <div class="ko-hint" id="namehint" hidden>${esc(EN_ONLY)}</div></label></div>
      <div style="margin-top:.75rem"><div class="fld"><span>${BI(E.signature, K.signature)}</span></div>
        <div class="sigwrap"><canvas id="sig"></canvas><span class="hint" id="hint">${esc(E.sign_hint)}<br>${esc(K.sign_hint)}</span></div>
        <div class="row" style="margin-top:.4rem"><button type="button" class="ghost" id="clear">${esc(BI2(E.clear, K.clear))}</button>
          <span class="spacer"></span><span class="muted small">${esc(E.date)} / ${esc(K.date)}: ${new Date().toLocaleDateString()}</span></div></div></div>
    <div class="row" style="margin-top:1rem"><button class="danger" id="decline">${BI(E.decline, K.decline)}</button><span class="spacer"></span>
      <button class="primary" id="submit" disabled style="min-width:200px">${BI(E.consent_sign, K.consent_sign)}</button></div>`, { nav: false });
  let signed = false;
  const update = () => {
    const ko = HANGUL.test(st.name);
    $('#namehint').hidden = !ko;
    $('#submit').disabled = !(signed && st.acks.size === 3 && st.name.trim() && !ko);
  };
  const pad = sigPad($('#sig'), (has) => { signed = has; $('#hint').style.display = has ? 'none' : ''; update(); });
  $$('[data-ack]').forEach((x) => { x.onchange = () => { x.checked ? st.acks.add(+x.dataset.ack) : st.acks.delete(+x.dataset.ack); update(); }; });
  $('#sname').oninput = (e) => { st.name = e.target.value; update(); };
  $('#role').onchange = (e) => { st.role = e.target.value; };
  $('#clear').onclick = () => pad.clear();
  $('#submit').onclick = async () => {
    $('#submit').disabled = true; ST.busy = true;
    try {
      await stSubmit(t.id, { signature: pad.data(), signer_name: st.name.trim(), signer_role: st.role, acknowledgements: E.acks });
      stationDone(E.consent_recorded, K.consent_recorded);
    } catch (e) { ST.busy = false; fail(e); if (String(e.message).includes('no longer available')) stationGone(); else update(); }
  };
  $('#decline').onclick = async () => {
    const v = await modal({ title: BI2(E.decline_title, K.decline_title), html: `<p>${esc(E.decline_body)}</p><p class="muted">${esc(K.decline_body)}</p>`,
      ok: BI2(E.confirm, K.confirm), cancel: BI2(E.back, K.back) });
    if (!v) return;
    ST.busy = true;
    try { await stSubmit(t.id, { decline: true }); stationDone(E.decision_recorded, K.decision_recorded); } catch (e) { ST.busy = false; fail(e); }
  };
}

/* ------------------------------------------------------------ self-assessment */
function stationSelfAssess(t) {
  const phase = t.phase;
  const st = { adverse: null, items: new Set(), other: '', severity: null, nrs: null, change: null, marks: [] };
  const askChange = phase === 'post' && t.has_previous_visit;
  const SE = SA_TEXT.en, SK = SA_TEXT.ko;
  const draw = () => {
    const btn = (group, val, en, ko, on) => `<button type="button" class="opt ${on ? 'on' : ''}" data-g="${group}" data-v="${val}">${BI(en, ko)}</button>`;
    const q = (k) => `<h2>${BI(SE[k], SK[k])}</h2>`;
    render(`<div class="row"><b>${esc(t.clinic_name || '')}</b></div>
      <h1 style="margin-top:1rem">${BI(phase === 'pre' ? SE.title_pre : SE.title_post, phase === 'pre' ? SK.title_pre : SK.title_post)}</h1>
      <p>${esc(SE.hello(t.first_name || ''))}<br><span class="muted">${esc(SK.hello(t.first_name || ''))}</span></p>
      ${phase === 'post' ? `<div class="card sa">${q('q_adverse')}
        <div class="opts">${btn('adverse', 'no', SE.no, SK.no, st.adverse === 'no')}${btn('adverse', 'yes', SE.yes, SK.yes, st.adverse === 'yes')}</div>
        ${st.adverse === 'yes' ? `<h3>${BI(SE.q_items, SK.q_items)}</h3><div class="opts wrap">${Object.keys(SE.items).map((k) => btn('item', k, SE.items[k], SK.items[k], st.items.has(k))).join('')}</div>
          ${st.items.has('other') ? `<input type="text" id="other" value="${esc(st.other)}" placeholder="${esc(`${SE.other_ph} in English / ${SK.other_ph} (영어로)`)}" lang="en" style="margin-top:.6rem">
            <div class="ko-hint" id="otherhint" ${HANGUL.test(st.other) ? '' : 'hidden'}>${esc(EN_ONLY)}</div>` : ''}
          <h3>${BI(SE.q_sev, SK.q_sev)}</h3><div class="opts">${Object.keys(SE.sev).map((k) => btn('severity', k, SE.sev[k], SK.sev[k], st.severity === k)).join('')}</div>` : ''}</div>` : ''}
      ${phase === 'pre' ? `<div class="card sa"><h2>${BI('Where do you feel your symptoms?', '어디가 불편하신가요?')}</h2>
        <p class="small">Tap the places on the body (optional): front, back and both sides. The front view faces you, so your right side (R) is on the left of the screen.</p>
        <p class="muted small">그림에서 해당 부위를 눌러 주세요 (선택). 앞·뒤·양옆 그림이 있습니다. 앞면 그림은 마주 보는 모습이라 오른쪽(R)이 화면 왼쪽에 있습니다.</p>
        ${bodyMapHtml('sa', st.marks, { editable: true, bilingual: true })}</div>` : ''}
      <div class="card sa">${q(phase === 'pre' ? 'q_nrs_pre' : 'q_nrs_post')}
        <div class="nrs-value" id="nrsv">${st.nrs === null ? `<span class="muted small">${esc(SE.nrs_pick)}<br>${esc(SK.nrs_pick)}</span>` : st.nrs}</div>
        <input type="range" id="nrs" min="0" max="10" step="1" value="${st.nrs ?? 5}" class="${st.nrs === null ? 'untouched' : ''}" aria-label="0-10">
        <div class="row small muted"><span>${BI(SE.nrs_lo, SK.nrs_lo)}</span><span class="spacer"></span><span style="text-align:right">${BI(SE.nrs_hi, SK.nrs_hi)}</span></div></div>
      ${askChange ? `<div class="card sa">${q('q_change')}<div class="opts wrap">${Object.keys(SE.change).map((k) => btn('change', k, SE.change[k], SK.change[k], st.change === k)).join('')}</div></div>` : ''}
      <div class="row end" style="margin-top:1rem"><button class="primary" id="submit" style="min-width:200px">${BI(SE.submit, SK.submit)}</button></div>`, { nav: false });
    $$('[data-g]').forEach((b) => { b.onclick = () => {
      const g = b.dataset.g, v = b.dataset.v;
      if (g === 'item') { st.items.has(v) ? st.items.delete(v) : st.items.add(v); } else st[g] = v;
      if (g === 'adverse' && v === 'no') { st.items.clear(); st.severity = null; st.other = ''; }
      const y = window.scrollY; draw(); window.scrollTo(0, y);
    }; });
    const o = $('#other'); if (o) o.oninput = () => { st.other = o.value; $('#otherhint').hidden = !HANGUL.test(o.value); };
    const bm = $('[data-bodymap="sa"]'); if (bm) wireBodyMap(bm, st.marks, (m) => { st.marks = m.map((x) => ({ ...x })); });
    const r = $('#nrs');
    const setN = () => { st.nrs = +r.value; r.classList.remove('untouched'); $('#nrsv').textContent = st.nrs; };
    r.addEventListener('input', setN); r.addEventListener('pointerup', setN); r.addEventListener('change', setN);
    $('#submit').onclick = async () => {
      const okPost = phase === 'pre' || (st.adverse === 'no' || (st.adverse === 'yes' && st.items.size && st.severity && (!st.items.has('other') || st.other.trim())));
      if (!okPost || st.nrs === null || (askChange && !st.change)) return toast(BI2(SE.missing, SK.missing), 'warn');
      if (HANGUL.test(st.other)) { $('#other').scrollIntoView({ block: 'center', behavior: 'smooth' }); return toast(EN_ONLY, 'warn'); }
      const body = { lang: 'bi', nrs: st.nrs };
      if (phase === 'pre' && st.marks.length) body.body_map = st.marks;
      if (askChange) body.change = st.change;
      if (phase === 'post') Object.assign(body, { adverse: st.adverse, adverse_items: [...st.items], severity: st.severity, adverse_other: st.other.trim() });
      $('#submit').disabled = true; ST.busy = true;
      try { await stSubmit(t.id, body); stationDone(E.saved, K.saved); }
      catch (e) { ST.busy = false; fail(e); $('#submit').disabled = false; }
    };
  };
  draw();
}

/* ------------------------------------------------------------ intake form (new patient / update)
   Questions are shown in English and Korean together; answers are recorded in English.
   Health items are a required None / Yes choice, so "none" and "not answered" are never confused. */
const NONE_RX = /^\s*(none|nka|nkda|no known (drug )?allergies)\s*\.?\s*$/i;
const BI = (en, ko, req = false) => `<span class="bi-en">${esc(en)}${req ? ' <b class="req">*</b>' : ''}</span><span class="bi-ko">${esc(ko)}</span>`;
const HEALTH_ITEMS = [
  ['allergies', 'Allergies (medicine, food, latex, metal, adhesive tape)', '알레르기 (약, 음식, 라텍스, 금속, 반창고)'],
  ['medications', 'Medications and supplements you take now', '현재 복용 중인 약과 영양제'],
  ['current_conditions', 'Current health conditions', '현재 앓고 있는 질환'],
  ['medical_history', 'Past medical history', '과거 병력'],
  ['surgeries', 'Surgeries, injuries, hospital stays', '수술, 부상, 입원 경력'],
];
const RISKS_BI = Object.keys(STX.en.risks).map((k) => [k, STX.en.risks[k], STX.ko.risks[k]]);

function stationIntake(t) {
  if (t.kind === 'intake_update' && !t.verified) return stationVerify(t);
  const p = t.profile || {};
  const st = { f: { ...p }, yn: {}, risks: new Set(), ack: false };
  for (const [k] of HEALTH_ITEMS) {          // prefill the None / Yes choice when updating
    const v = String(p[k] || '').trim();
    if (v) { st.yn[k] = NONE_RX.test(v) ? 'no' : 'yes'; if (st.yn[k] === 'no') st.f[k] = ''; }
  }
  for (const [k, en] of RISKS_BI) if (String(p.risk_factors || '').includes(en)) st.risks.add(k);
  if (st.risks.size) st.f.risk_factors = String(p.risk_factors || '').split('; ').filter((x) => !RISKS_BI.some(([, en]) => en === x)).join('; ');

  const hint = (k) => `<div class="ko-hint" data-hint="${k}" ${HANGUL.test(st.f[k] || '') ? '' : 'hidden'}>${esc(EN_ONLY)}</div>`;
  const inp = (k, en, ko, { type = 'text', req = false, wide = false, ta = false } = {}) => `
    <label class="fld ${wide ? 'wide' : ''}"><span>${BI(en, ko, req)}</span>
      ${ta ? `<textarea data-f="${k}" rows="2" lang="en" autocapitalize="sentences">${esc(st.f[k] || '')}</textarea>` : `<input type="${type}" data-f="${k}" value="${esc(st.f[k] || '')}" lang="en">`}
      ${type === 'text' || ta ? hint(k) : ''}</label>`;
  const sel = (k, en, ko, opts) => `<label class="fld"><span>${BI(en, ko)}</span><select data-f="${k}">${opts.map(([v, l1, l2]) =>
    `<option value="${esc(v)}" ${v === (st.f[k] || '') ? 'selected' : ''}>${esc(l2 ? `${l1} / ${l2}` : l1)}</option>`).join('')}</select></label>`;
  const health = ([k, en, ko]) => `<div class="hq wide" data-h="${k}">
      <div class="hq-q">${BI(en, ko, true)}</div>
      <div class="opts"><button type="button" class="opt ${st.yn[k] === 'no' ? 'on' : ''}" data-yn="no">${BI('None', '없음')}</button>
        <button type="button" class="opt ${st.yn[k] === 'yes' ? 'on' : ''}" data-yn="yes">${BI('Yes – describe', '있음 – 기재')}</button></div>
      <div class="hq-text" ${st.yn[k] === 'yes' ? '' : 'hidden'}><textarea data-f="${k}" rows="2" lang="en" placeholder="Please describe in English / 영어로 적어 주세요">${esc(st.f[k] || '')}</textarea>${hint(k)}</div></div>`;

  render(`<div class="row"><b>${esc(t.clinic_name || '')}</b></div>
    <h1 style="margin-top:1rem">${BI(t.kind === 'intake_new' ? 'New patient form' : 'Please review your information', t.kind === 'intake_new' ? '신규 환자 정보' : '등록된 정보를 확인해 주세요')}</h1>
    <div class="banner info small">${BI('Questions are in English and Korean. Please answer in English only.', '질문은 영어와 한국어로 되어 있습니다. 답은 영어로만 적어 주세요.')}</div>
    <div class="card"><div class="section-title" style="margin-top:0">${BI('Privacy notice', '개인정보 안내')}</div>
      <p>${esc(STX.en.privacy)}</p><p class="muted">${esc(STX.ko.privacy)}</p>
      <label class="chk"><input type="checkbox" id="ack"><span>${BI('I have read the privacy notice.', '개인정보 안내를 읽었습니다.', true)}</span></label></div>
    <div class="card"><div class="section-title" style="margin-top:0">${BI('About you', '기본 정보')}</div><div class="grid">
      ${inp('first_name', 'Legal first name (as on your BC Services Card)', '이름 (BC Services Card의 영문 이름)', { req: true })}
      ${inp('last_name', 'Legal last name', '성 (영문)', { req: true })}
      ${inp('preferred_name', 'Preferred name (optional)', '불리고 싶은 이름 (선택)')}
      ${inp('dob', 'Date of birth', '생년월일', { type: 'date', req: true })}
      ${sel('sex', 'Sex', '성별', [['', '—'], ['Female', 'Female', '여성'], ['Male', 'Male', '남성'], ['Intersex', 'Intersex', '간성'], ['Prefer not to say', 'Prefer not to say', '밝히지 않음']])}
      ${inp('gender', 'Gender identity (optional)', '성 정체성 (선택)')}${inp('pronouns', 'Pronouns (optional)', '선호 대명사 (선택)')}</div></div>
    <div class="card"><div class="section-title" style="margin-top:0">${BI('Contact', '연락처')}</div><div class="grid">
      ${inp('phone', 'Mobile phone', '휴대전화', { type: 'tel', req: true })}${inp('email', 'Email', '이메일', { type: 'email' })}
      ${inp('address', 'Home address', '주소', { wide: true })}</div></div>
    <div class="card"><div class="section-title" style="margin-top:0">${BI('Emergency contact', '비상 연락처')}</div><div class="grid">
      ${inp('emergency_name', 'Name', '이름', { req: true })}${inp('emergency_relationship', 'Relationship to you', '관계')}
      ${inp('emergency_phone', 'Phone', '전화번호', { type: 'tel', req: true })}</div></div>
    <div class="card"><div class="section-title" style="margin-top:0">${BI('Your doctors', '주치의')}</div><div class="grid">
      ${inp('family_physician', 'Family doctor (name and clinic)', '주치의 (이름과 병원)')}${inp('referring_practitioner', 'Who referred you? (if anyone)', '소개해 준 의료인 (있는 경우)')}</div></div>
    <div class="card"><div class="section-title" style="margin-top:0">${BI('Your health', '건강 정보')}</div><div class="grid">
      ${HEALTH_ITEMS.map(health).join('')}</div>
      <div class="hq-q" style="margin-top:1rem">${BI('Do any of these apply to you? (tap all that apply)', '해당하는 항목을 모두 눌러 주세요')}</div>
      <div class="opts wrap">${RISKS_BI.map(([k, en, ko]) => `<button type="button" class="opt ${st.risks.has(k) ? 'on' : ''}" data-risk="${k}" style="min-width:0;text-align:left">${BI(en, ko)}</button>`).join('')}</div>
      <div class="grid" style="margin-top:.75rem">
        ${inp('risk_factors', 'Anything else your practitioner should know', '그 밖에 원장님이 알아야 할 사항', { ta: true, wide: true })}
        ${sel('pregnancy_status', 'Pregnancy / breastfeeding', '임신 / 수유', [['', '—'], ['Not applicable', 'Not applicable', '해당 없음'], ['Not pregnant', 'Not pregnant', '임신 아님'],
          ['Pregnant', 'Pregnant', '임신 중'], ['Possibly pregnant', 'Possibly pregnant', '임신 가능성 있음'], ['Breastfeeding', 'Breastfeeding', '수유 중']])}</div></div>
    <div class="card"><div class="section-title" style="margin-top:0">${BI('Insurance', '보험')}</div><div class="grid">
      ${inp('insurance_notes', 'ICBC claim number (if a car accident) and extended health plan', 'ICBC 클레임 번호 (교통사고인 경우)와 가입한 건강보험', { ta: true, wide: true })}</div></div>
    <div class="row end"><button class="primary" id="submit" style="min-width:220px">${BI('Submit', '제출')}</button></div>`, { nav: false });

  $$('[data-f]').forEach((el) => { const h = () => {
    st.f[el.dataset.f] = el.value;
    const hn = $(`[data-hint="${el.dataset.f}"]`); if (hn) hn.hidden = !HANGUL.test(el.value);
  }; el.oninput = h; el.onchange = h; });
  $$('[data-h]').forEach((box) => { $$('[data-yn]', box).forEach((b) => { b.onclick = () => {
    const k = box.dataset.h; st.yn[k] = b.dataset.yn;
    $$('[data-yn]', box).forEach((x) => x.classList.toggle('on', x === b));
    $('.hq-text', box).hidden = b.dataset.yn !== 'yes';
    if (b.dataset.yn === 'yes') $('textarea', box).focus();
  }; }); });
  $$('[data-risk]').forEach((b) => { b.onclick = () => { const k = b.dataset.risk; st.risks.has(k) ? st.risks.delete(k) : st.risks.add(k); b.classList.toggle('on'); }; });
  $('#ack').onchange = (e) => { st.ack = e.target.checked; };
  $('#submit').onclick = async () => {
    const f = st.f;
    const missing = ['first_name', 'last_name', 'dob', 'phone', 'emergency_name', 'emergency_phone'].filter((k) => !String(f[k] || '').trim());
    const unanswered = HEALTH_ITEMS.filter(([k]) => !st.yn[k] || (st.yn[k] === 'yes' && !String(f[k] || '').trim()));
    if (!st.ack || missing.length || unanswered.length) {
      const first = unanswered.length ? $(`[data-h="${unanswered[0][0]}"]`) : (missing.length ? $(`[data-f="${missing[0]}"]`) : $('#ack'));
      if (first) first.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return toast('Please complete the required items (*) · 필수 항목(*)을 모두 답해 주세요', 'warn');
    }
    const korean = $$('[data-f]').filter((el) => (el.tagName === 'TEXTAREA' || el.type === 'text') && HANGUL.test(el.value)
      && !(el.closest('.hq-text') && el.closest('.hq-text').hidden));
    if (korean.length) {
      korean[0].scrollIntoView({ block: 'center', behavior: 'smooth' }); korean[0].focus();
      return toast(EN_ONLY, 'warn');
    }
    const fields = { ...f };
    for (const [k] of HEALTH_ITEMS) fields[k] = st.yn[k] === 'no' ? 'None' : String(f[k] || '').trim();
    fields.risk_factors = [...[...st.risks].map((k) => STX.en.risks[k]), String(f.risk_factors || '').trim()].filter(Boolean).join('; ');
    $('#submit').disabled = true; ST.busy = true;
    try { await stSubmit(t.id, { fields, risk_codes: [...st.risks], lang: 'bi', privacy_ack: true }); stationDone(E.saved, K.saved); }
    catch (e) { ST.busy = false; fail(e); $('#submit').disabled = false; }
  };
}

function stationVerify(t) {
  render(`<div class="row"><b>${esc(t.clinic_name || '')}</b></div>
    <div class="card" style="max-width:520px;margin:3rem auto"><h1>${BI('Please review your information', '등록된 정보를 확인해 주세요')}</h1>
      <p>${esc(STX.en.verify(t.first_name || ''))}<br><span class="muted">${esc(STX.ko.verify(t.first_name || ''))}</span></p>
      <form id="vf" class="grid" style="grid-template-columns:1fr"><label class="fld"><span>${BI('Date of birth', '생년월일')}</span><input type="date" id="vdob"></label>
      <button class="primary">${BI('Continue', '계속')}</button></form></div>`, { nav: false });
  $('#vf').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('POST', `/api/station/tasks/${t.id}/verify`, { dob: $('#vdob').value });
      const s = await api('GET', '/api/station/state');
      if (s.task && s.task.id === t.id) stationIntake(s.task); else ST.taskId = undefined;
    } catch (err) { fail(err); if (String(err.message).includes('return the iPad')) { ST.taskId = undefined; } }
  };
}
