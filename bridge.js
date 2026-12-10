/* Runs inside the chart screen. Every /api/ request goes to the in-page server through the shell (postMessage);
   nothing leaves the device except the encrypted uploads the shell makes. */
(function () {
  const pending = new Map(); let seq = 0;
  window.addEventListener('message', (ev) => {
    if (ev.source !== parent) return;
    const m = ev.data; if (!m || !pending.has(m.id)) return;
    const done = pending.get(m.id); pending.delete(m.id);
    if (m.cp === 'shell-res') return done(m.res);
    if (m.cp !== 'res') return;
    const bin = atob(m.res.body); const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    done(new Response(bytes, { status: m.res.status, headers: m.res.headers }));
  });
  const ask = (msg) => new Promise((resolve) => { const id = ++seq; pending.set(id, resolve); parent.postMessage({ ...msg, id }, location.origin); });
  const realFetch = window.fetch.bind(window);
  window.fetch = (u, o) => {
    const url = typeof u === 'string' ? u : u.url; o = o || {};
    if (!url.startsWith('/api/')) return realFetch(u, o);
    return ask({ cp: 'req', method: o.method || 'GET', url, headers: o.headers || {}, body: o.body || '' });
  };
  window.CP_PHONE = { shell: (op, arg) => ask({ cp: 'shell', op, arg }) };
  // Files (PDFs) come from the in-page server too: open them as a local blob, never as a web address.
  document.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a[href^="/api/"]');
    if (!a) return;
    e.preventDefault();
    const w = window.open('', '_blank');               // opened inside the tap so the browser allows it
    fetch(a.getAttribute('href')).then((r) => r.blob()).then((b) => {
      const url = URL.createObjectURL(b);
      if (w) w.location.href = url; else location.href = url;
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }).catch(() => { if (w) w.close(); });
  }, true);
  // Activity keeps the shell's inactivity lock from firing.
  let last = 0;
  const poke = () => { const t = Date.now(); if (t - last > 15000) { last = t; parent.postMessage({ cp: 'activity' }, location.origin); } };
  ['pointerdown', 'keydown'].forEach((k) => document.addEventListener(k, poke, true));
})();
