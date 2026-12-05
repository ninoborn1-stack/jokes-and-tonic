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
  let today = '';
  let eventClosed = false;

  const api = async (url, body) => {
    const res = await fetch(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
    if (res.status === 401) { showLogin(); throw new Error('Nicht angemeldet'); }
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Fehler');
    return data;
  };

  function showLogin() { $('#app').hidden = true; $('#login').hidden = false; $('#pin').focus(); stopCam(); setCam('off'); }

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const res = await fetch('/api/login/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret: $('#pin').value }) });
    if (!res.ok) { $('#login-err').textContent = res.status === 429 ? 'Zu viele Versuche, bitte warten.' : 'PIN falsch.'; return; }
    $('#login').hidden = true; init();
  });

  async function init() {
    $('#app').hidden = false;
    const { today: t, events } = await api('/api/scan/events');
    today = t;
    const sel = $('#event');
    sel.innerHTML = events.map((e) => `<option value="${e.id}">${e.date === today ? 'HEUTE · ' : ''}${e.label}</option>`).join('');
    eventId = sel.value;
    sel.onchange = () => { eventId = sel.value; refresh(); };
    clearInterval(timer);
    timer = setInterval(refresh, 15000);
    await refresh();
    if (await cameraAllowed()) startCam();
  }
  let timer;

  async function refresh() {
    if (!eventId) return;
    const id = eventId;
    try {
      const s = await api(`/api/scan/stats/${id}`);
      if (id !== eventId) return; // inzwischen anderen Termin gewählt
      showClosed(s);
      $('#s-in').textContent = s.checkedIn;
      $('#s-sold').textContent = s.sold;
      $('#s-free').textContent = s.remaining;
      $('#s-door').textContent = s.doorSales;
    } catch { /* offline: Anzeige bleibt */ }
  }

  // ---------- Einlass schließen ----------
  const euro = (c) => (c / 100).toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });

  function showClosed(s) {
    eventClosed = !!s.closedAt;
    $('#open').hidden = eventClosed;
    $('#closed').hidden = !eventClosed;
    if (!eventClosed) { if (wanted && cam === 'off') startCam(); return; }
    if (cam !== 'off') { stopCam(); setCam('off'); }
    const m = s.summary;
    const rows = [['Online verkauft', m.online], ...(m.guests ? [['Gästeliste', m.guests]] : []), ['Abendkasse verkauft', m.door], ['Eingecheckt', m.checkedIn], ['Nicht erschienen', m.noShows],
      ['Umsatz online', euro(m.onlineRevenue)], ['Umsatz Abendkasse', euro(m.doorRevenue)]];
    $('#closed').innerHTML = `<h2><svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>Einlass geschlossen</h2>
      <p class="muted">Seit ${new Date(s.closedAt).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' })} Uhr</p>
      <dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}<dt class="sum">Gesamt</dt><dd class="sum">${euro(m.totalRevenue)}</dd></dl>
      <p class="muted" style="margin:0;font-size:.9rem">Aus Versehen geschlossen? Im Admin lässt sich der Termin wieder öffnen.</p>`;
  }

  $('#close-event').addEventListener('click', async () => {
    const label = $('#event').selectedOptions[0].textContent;
    const early = eventId > today ? '\n\nAchtung: Diese Show ist noch nicht heute!' : '';
    if (!confirm(`Einlass schließen?\n\n${label}\n\nScanner, Abendkasse und Online-Verkauf enden für diesen Termin.${early}`)) return;
    try { await api('/api/scan/close', { eventId }); await refresh(); } catch (err) { alert(err.message); }
  });

  // ---------- Kamera ----------
  // Die Anzeige folgt dem echten Videostream: off | starting | running | paused | denied | error
  let cam = 'off';
  let wanted = false; // Kamera soll laufen, z. B. nach Rückkehr in den Tab
  let run = 0; // zählt Startversuche, damit ein überholter Start nichts mehr ändert
  const CAM_TEXT = {
    off: ['Kamera ist aus.', 'Kamera starten'],
    starting: ['Kamera startet …', ''],
    paused: ['Kamera ist pausiert.', 'Kamera fortsetzen'],
    denied: ['Keine Berechtigung für die Kamera. Erlaube den Zugriff in den Einstellungen des Browsers oder tipp den Code unten ein.', 'Noch einmal versuchen'],
    error: ['Die Kamera ist gerade nicht verfügbar. Schließ andere Apps mit Kamera oder tipp den Code unten ein.', 'Noch einmal versuchen'],
  };
  function setCam(state) {
    cam = state;
    const on = state === 'running';
    $('#cam-hint').hidden = on;
    $('#cam-bar').hidden = !on;
    if (on) return;
    const [text, button] = CAM_TEXT[state];
    $('#cam-text').textContent = text;
    $('#start-cam').textContent = button;
    $('#start-cam').hidden = !button;
  }
  setCam('off');

  const remember = (ok) => { try { ok ? localStorage.setItem('jt_cam', '1') : localStorage.removeItem('jt_cam'); } catch { /* privater Modus */ } };
  async function cameraAllowed() {
    try {
      const p = await navigator.permissions.query({ name: 'camera' });
      if (p.state === 'denied') setCam('denied');
      if (p.state !== 'prompt') return p.state === 'granted';
    } catch { /* Browser kennt die Abfrage nicht */ }
    try { return localStorage.getItem('jt_cam') === '1'; } catch { return false; } // Safari meldet oft nur „prompt“
  }

  async function startCam() {
    wanted = true;
    if (eventClosed || document.hidden || cam === 'starting' || cam === 'running') return;
    stopCam();
    const me = run;
    setCam('starting');
    let s;
    try {
      s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 } }, audio: false });
      if (me !== run) return s.getTracks().forEach((t) => t.stop());
      stream = s;
      remember(true);
      const [track] = s.getVideoTracks();
      track.onended = () => { if (me === run) { stopCam(); setCam('error'); } };
      track.onmute = () => { if (me === run) setCam('error'); }; // z. B. Anruf auf dem iPhone
      track.onunmute = () => { if (me === run) video.play().then(() => me === run && setCam('running'), () => {}); };
      video.srcObject = s;
      await video.play();
    } catch (err) {
      if (me !== run) return;
      stopCam();
      const denied = err.name === 'NotAllowedError';
      if (denied) { wanted = false; remember(false); }
      setCam(denied ? 'denied' : 'error');
      return;
    }
    if (me !== run) return;
    if (!detector && 'BarcodeDetector' in window) {
      try { if ((await BarcodeDetector.getSupportedFormats()).includes('qr_code')) detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch { detector = null; }
      if (me !== run) return;
    }
    setCam('running');
    tick(me);
  }
  function stopCam() {
    run++;
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
    video.srcObject = null;
  }
  $('#start-cam').addEventListener('click', startCam);
  $('#pause-cam').addEventListener('click', () => { wanted = false; stopCam(); setCam('paused'); });

  // Tab-Wechsel oder Sperrbildschirm: Kamera freigeben, beim Zurückkommen wieder starten
  function onVisibility() {
    if (document.hidden) { if (wanted) { stopCam(); setCam('off'); } }
    else if (wanted && !$('#app').hidden) startCam();
  }
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', () => { if (wanted) { stopCam(); setCam('off'); } });
  window.addEventListener('pageshow', (e) => { if (e.persisted) onVisibility(); });

  async function tick(me) {
    if (me !== run) return;
    if (!busy && video.readyState >= 2 && $('#result').hidden) {
      const code = await readFrame();
      if (me !== run) return;
      if (code && !(code === lastCode && Date.now() - lastAt < 4000)) {
        lastCode = code; lastAt = Date.now();
        await check(code);
      }
    }
    setTimeout(() => requestAnimationFrame(() => tick(me)), 120);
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
      if (r.result === 'ok' || r.result === 'closed') refresh();
    } catch (err) {
      showResult({ result: 'invalid', message: `Keine Verbindung: ${err.message}` });
    } finally { busy = false; }
  }

  function showResult(r) {
    const el = $('#result');
    const t = r.ticket;
    const titles = { ok: 'Gültig', used: 'Schon benutzt', invalid: 'Ungültig', wrong_event: 'Falscher Tag', refunded: 'Storniert', closed: 'Einlass geschlossen', cancelled: 'Termin abgesagt' };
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
