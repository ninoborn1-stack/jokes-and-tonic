(() => {
  const $ = (s) => document.querySelector(s);
  const video = $('#video');
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  let detector = null;
  let stream = null;
  let busy = false;
  let lastCode = '';
  let lastAt = 0;
  let eventId = null;

  const api = async (url, body) => {
    const res = await fetch(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
    if (res.status === 401) { showLogin(); throw new Error('Nicht angemeldet'); }
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Fehler');
    return data;
  };

  function showLogin() { $('#app').hidden = true; $('#login').hidden = false; $('#pin').focus(); stopCam(); }

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const res = await fetch('/api/login/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret: $('#pin').value }) });
    if (!res.ok) { $('#login-err').textContent = res.status === 429 ? 'Zu viele Versuche, bitte warten.' : 'PIN falsch.'; return; }
    $('#login').hidden = true; init();
  });

  async function init() {
    $('#app').hidden = false;
    const { today, events } = await api('/api/scan/events');
    const sel = $('#event');
    sel.innerHTML = events.map((e) => `<option value="${e.id}">${e.date === today ? 'HEUTE · ' : ''}${e.label}</option>`).join('');
    eventId = sel.value;
    sel.onchange = () => { eventId = sel.value; refresh(); };
    refresh();
    setInterval(refresh, 15000);
  }

  async function refresh() {
    if (!eventId) return;
    try {
      const s = await api(`/api/scan/stats/${eventId}`);
      $('#s-in').textContent = s.checkedIn;
      $('#s-sold').textContent = s.sold;
      $('#s-free').textContent = s.remaining;
      $('#s-door').textContent = s.doorSales;
    } catch { /* offline: Anzeige bleibt */ }
  }

  // ---------- Kamera ----------
  async function startCam() {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 } }, audio: false });
    } catch (err) {
      $('#cam-hint').innerHTML = `<p>Kamera nicht verfügbar (${err.name}).<br>Kamerazugriff erlauben und Seite über https öffnen. Oder Code unten eintippen.</p>`;
      return;
    }
    video.srcObject = stream;
    await video.play();
    $('#cam-hint').hidden = true;
    if ('BarcodeDetector' in window) {
      try { if ((await BarcodeDetector.getSupportedFormats()).includes('qr_code')) detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch { detector = null; }
    }
    requestAnimationFrame(tick);
  }
  function stopCam() { if (stream) stream.getTracks().forEach((t) => t.stop()); stream = null; }
  $('#start-cam').addEventListener('click', startCam);

  async function tick() {
    if (!stream) return;
    if (!busy && video.readyState >= 2 && $('#result').hidden) {
      const code = await readFrame();
      if (code && !(code === lastCode && Date.now() - lastAt < 4000)) {
        lastCode = code; lastAt = Date.now();
        await check(code);
      }
    }
    setTimeout(() => requestAnimationFrame(tick), 120);
  }

  async function readFrame() {
    try {
      if (detector) {
        const r = await detector.detect(video);
        return r[0]?.rawValue || null;
      }
      const w = video.videoWidth; const h = video.videoHeight;
      const size = Math.min(w, h, 720);
      canvas.width = size; canvas.height = size;
      const s = Math.min(w, h);
      ctx.drawImage(video, (w - s) / 2, (h - s) / 2, s, s, 0, 0, size, size);
      const img = ctx.getImageData(0, 0, size, size);
      const r = window.jsQR && window.jsQR(img.data, size, size, { inversionAttempts: 'dontInvert' });
      return r?.data || null;
    } catch { return null; }
  }

  // ---------- Prüfen ----------
  const fmtTime = (iso) => new Date(iso).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function feedback(ok) {
    try {
      navigator.vibrate?.(ok ? 80 : [120, 80, 120]);
      const ac = new (window.AudioContext || window.webkitAudioContext)();
      const o = ac.createOscillator(); const g = ac.createGain();
      o.frequency.value = ok ? 880 : 220; o.type = ok ? 'sine' : 'square';
      g.gain.value = 0.15; o.connect(g); g.connect(ac.destination);
      o.start(); o.stop(ac.currentTime + (ok ? 0.15 : 0.4));
    } catch { /* egal */ }
  }

  async function check(code) {
    busy = true;
    try {
      const r = await api('/api/scan', { code, eventId });
      showResult(r);
      if (r.result === 'ok') refresh();
    } catch (err) {
      showResult({ result: 'invalid', message: `Keine Verbindung: ${err.message}` });
    } finally { busy = false; }
  }

  function showResult(r) {
    const el = $('#result');
    const t = r.ticket;
    const titles = { ok: 'Gültig', used: 'Schon benutzt', invalid: 'Ungültig', wrong_event: 'Falscher Tag', refunded: 'Storniert' };
    el.className = `result ${r.result}`;
    el.innerHTML = `<div>
      <h1>${titles[r.result] || 'Fehler'}</h1>
      ${t ? `<p class="big-type">${esc(t.typeLabel)}</p><p>${esc(t.name)}</p>` : ''}
      ${t?.type === 'reduced' && r.result === 'ok' ? '<div class="alert">Ermäßigt: Studierendenausweis prüfen!</div>' : ''}
      <p>${esc(r.message)}${r.result === 'used' && r.checkedInAt ? ` um ${fmtTime(r.checkedInAt)} Uhr` : ''}</p>
      <div class="btns">
        <button class="btn" data-act="next">Weiter scannen</button>
        ${r.result === 'ok' ? '<button class="btn" data-act="undo">Rückgängig</button>' : ''}
      </div></div>`;
    el.hidden = false;
    feedback(r.result === 'ok');
    const close = () => { el.hidden = true; clearTimeout(timer); };
    const timer = setTimeout(close, r.result === 'ok' && t?.type !== 'reduced' ? 2500 : 6000);
    el.querySelector('[data-act=next]').onclick = close;
    const undo = el.querySelector('[data-act=undo]');
    if (undo) undo.onclick = async () => { await api('/api/scan/undo', { ticketId: t.id }); lastCode = ''; close(); refresh(); };
  }

  $('#manual').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('#code').value.trim();
    if (v) { check(v); $('#code').value = ''; }
  });

  async function door(delta) {
    try { const r = await api('/api/scan/door', { eventId, delta }); $('#s-door').textContent = r.doorSales; refresh(); }
    catch (err) { alert(err.message); }
  }
  $('#door-plus').addEventListener('click', () => door(1));
  $('#door-minus').addEventListener('click', () => door(-1));

  fetch('/api/session/scan').then((r) => r.json()).then(async (s) => {
    if (s.ok) return init();
    const a = await (await fetch('/api/session/admin')).json();
    return a.ok ? init() : showLogin();
  });
})();
