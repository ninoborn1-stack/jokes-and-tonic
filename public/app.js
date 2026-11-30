(() => {
  const $ = (s) => document.querySelector(s);
  const euro = (c) => (c / 100).toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
  const WD = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];
  const MONTHS = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
  const WD_LONG = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];
  const parts = (iso) => { const [y, m, d] = iso.split('-').map(Number); const i = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); return { y, m, d, wd: WD[i], wdl: WD_LONG[i] }; };
  const dateLabel = (iso) => { const p = parts(iso); return `${p.wd}, ${String(p.d).padStart(2, '0')}.${String(p.m).padStart(2, '0')}.${p.y}`; };

  let data = null;
  let demo = false; // Vorschau ohne Server (z. B. GitHub Pages): Beispieldaten, kein echter Kauf
  let selected = null;
  const qty = {};

  if (new URLSearchParams(location.search).has('abgebrochen')) {
    const el = $('#cancel-msg'); el.hidden = false; el.textContent = 'Die Zahlung wurde abgebrochen. Deine Reservierung ist aufgehoben, du kannst es einfach nochmal versuchen.';
    history.replaceState(null, '', location.pathname + '#tickets');
  }

  async function load(keepSelection) {
    let res = await fetch('api/events').catch(() => null);
    if (!res || !res.ok || !(res.headers.get('content-type') || '').includes('json')) {
      res = await fetch('demo-events.json');
      demo = true;
    }
    data = await res.json();
    const ev = keepSelection && data.events.find((e) => e.id === selected?.id);
    selected = ev || data.events.find((e) => e.salesOpen && !e.soldOut) || data.events[0] || null;
    if (!ev) Object.keys(qty).forEach((k) => delete qty[k]);
    for (const t of selected?.types || []) if (qty[t.id] > t.remaining) qty[t.id] = t.remaining;
    render();
  }

  function render() {
    renderStatic();
    renderTeaser();
    renderDates();
    renderTypes();
    renderSummary();
  }

  function renderStatic() {
    $('#box-office').textContent = `Abendkasse: ${euro(data.boxOfficePrice)}, nur solange Plätze frei sind.`;
    $('#faq-box-office').textContent = `Ja, für ${euro(data.boxOfficePrice)}, solange noch Plätze frei sind. Online ist es günstiger und du hast deinen Platz sicher.`;
    $('#tax-note').textContent = data.kleinunternehmer === true ? 'Gemäß § 19 UStG wird keine Umsatzsteuer berechnet.'
      : data.kleinunternehmer === false ? 'Alle Preise inkl. 7 % USt.' : '';

    const box = $('#pay-options');
    if (!box.dataset.done) {
      box.dataset.done = '1';
      data.payments.forEach((p, i) => {
        const l = document.createElement('label');
        l.className = 'pay-opt';
        l.innerHTML = `<input type="radio" name="provider" value="${p.id}" ${i === 0 ? 'checked' : ''}> <span></span>`;
        l.querySelector('span').textContent = p.label;
        box.append(l);
      });
    }
  }

  function pick(id) {
    const ev = data.events.find((e) => e.id === id);
    if (!ev || ev.cancelled) return;
    selected = ev; Object.keys(qty).forEach((k) => delete qty[k]); render();
  }

  function renderTeaser() {
    const ev = data.events.find((e) => !e.cancelled);
    const box = $('#next-show');
    if (!ev) { box.hidden = true; return; }
    const p = parts(ev.date);
    $('#ns-day').textContent = String(p.d).padStart(2, '0');
    $('#ns-weekday').textContent = p.wdl;
    $('#ns-month').textContent = `${MONTHS[p.m - 1]} ${p.y}`;
    $('#ns-meta').textContent = `Einlass ${ev.doors} · Beginn ${ev.start} · KamPBar`;
    const sold = ev.capacity - ev.remaining;
    $('#ns-bar').style.width = `${Math.round((sold / ev.capacity) * 100)}%`;
    const st = $('#ns-status');
    st.className = 'ns-status' + (ev.soldOut ? ' out' : ev.remaining <= 10 ? ' low' : '');
    st.textContent = ev.soldOut ? 'Ausverkauft' : !ev.salesOpen ? 'Nur Abendkasse' : `${ev.remaining} von ${ev.capacity} frei`;
    const min = Math.min(...ev.types.filter((t) => t.remaining > 0).map((t) => t.price));
    $('#ns-price').textContent = ev.soldOut || !ev.salesOpen || !isFinite(min) ? '–' : `ab ${euro(min)}`;
    const cta = $('#ns-cta');
    cta.textContent = ev.soldOut || !ev.salesOpen ? 'Andere Termine' : 'Tickets sichern';
    cta.onclick = () => { if (ev.salesOpen && !ev.soldOut) pick(ev.id); };
    const more = $('#ns-more');
    more.innerHTML = '';
    const next = data.events.filter((e) => e !== ev && !e.cancelled).slice(0, 3);
    if (next.length) {
      more.append('Danach: ');
      next.forEach((e, i) => {
        const q = parts(e.date);
        const a = document.createElement('a');
        a.href = '#tickets';
        a.textContent = `${q.d}. ${MONTHS[q.m - 1].slice(0, 3)}`;
        a.addEventListener('click', () => pick(e.id));
        if (i) more.append(' · ');
        more.append(a);
      });
    }
  }

  function renderDates() {
    const box = $('#dates');
    box.innerHTML = '';
    if (!data.events.length) { box.innerHTML = '<p class="muted">Aktuell sind keine Termine im Verkauf.</p>'; return; }
    for (const ev of data.events) {
      const p = parts(ev.date);
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'date-btn';
      b.setAttribute('aria-pressed', String(ev.id === selected?.id));
      let status;
      if (ev.cancelled) status = '<span class="left out">fällt aus</span>';
      else if (ev.soldOut) status = '<span class="left out">ausverkauft</span>';
      else if (!ev.salesOpen) status = '<span class="left out">nur Abendkasse</span>';
      else status = `<span class="left ${ev.remaining <= 10 ? 'low' : ''}">${ev.remaining} frei</span>`;
      b.innerHTML = `<span class="wd">${p.wdl}</span><span class="d">${p.d}. ${MONTHS[p.m - 1]}</span>${status}`;
      b.disabled = ev.cancelled;
      b.addEventListener('click', () => pick(ev.id));
      box.append(b);
    }
  }

  const totalQty = () => Object.values(qty).reduce((a, b) => a + b, 0);

  function renderTypes() {
    const box = $('#types');
    box.innerHTML = '';
    const cap = $('#capacity');
    if (!selected) { cap.hidden = true; return; }
    const open = selected.salesOpen && !selected.cancelled;
    for (const t of selected.types) {
      const n = qty[t.id] || 0;
      const row = document.createElement('div');
      const out = t.remaining === 0;
      row.className = 'type-row' + (out || !open ? ' disabled' : '');
      const note = out ? `<span class="tag">${t.label} vergriffen</span>`
        : [t.id === 'early' ? '' : t.note, t.limit ? `Max. ${t.limit} pro Abend · <span class="tag">noch ${t.remaining}</span>` : '']
          .filter(Boolean).join(' · ');
      row.innerHTML = `<div><span class="type-name"></span><span class="type-price">${euro(t.price)}</span><div class="type-note">${note}</div></div>
        <div class="stepper"><button type="button" aria-label="weniger">–</button><output aria-live="polite">${n}</output><button type="button" aria-label="mehr">+</button></div>`;
      row.querySelector('.type-name').textContent = t.label;
      const [minus, plus] = row.querySelectorAll('button');
      minus.disabled = !open || n === 0;
      plus.disabled = !open || n >= t.remaining || totalQty() >= Math.min(data.maxTicketsPerOrder, selected.remaining);
      minus.addEventListener('click', () => { qty[t.id] = n - 1; renderTypes(); renderSummary(); });
      plus.addEventListener('click', () => { qty[t.id] = n + 1; renderTypes(); renderSummary(); });
      box.append(row);
    }
    cap.hidden = false;
    const sold = selected.capacity - selected.remaining;
    $('#cap-bar').style.width = `${Math.round((sold / selected.capacity) * 100)}%`;
    $('#cap-text').textContent = selected.cancelled ? 'Dieser Termin fällt aus.'
      : selected.soldOut ? 'Ausverkauft'
      : !selected.salesOpen ? 'Online-Verkauf beendet'
      : `${dateLabel(selected.date)} · ${selected.remaining} von ${selected.capacity} Plätzen frei`;
  }

  function renderSummary() {
    const lines = $('#sum-lines');
    lines.innerHTML = '';
    let total = 0;
    if (selected) {
      $('#sum-date').textContent = `${dateLabel(selected.date)} · Einlass ${selected.doors}, Beginn ${selected.start}`;
      for (const t of selected.types) {
        const n = qty[t.id] || 0;
        if (!n) continue;
        total += n * t.price;
        const li = document.createElement('li');
        li.innerHTML = `<span>${n} × </span><span>${euro(n * t.price)}</span>`;
        li.firstChild.append(t.label);
        lines.append(li);
      }
    }
    if (!total) lines.innerHTML = '<li class="muted">Noch keine Tickets gewählt</li>';
    $('#sum-total').textContent = euro(total);
    const can = !!selected && selected.salesOpen && totalQty() > 0;
    $('#buy').disabled = !can;
  }

  $('#checkout').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const err = $('#form-error');
    err.textContent = '';
    if (!f.name.value.trim()) { err.textContent = 'Bitte gib deinen Namen an.'; f.name.focus(); return; }
    if (!f.email.checkValidity() || !f.email.value) { err.textContent = 'Bitte gib eine gültige E-Mail-Adresse an.'; f.email.focus(); return; }
    if (!f.acceptTerms.checked) { err.textContent = 'Bitte bestätige die AGB.'; return; }
    if (demo) { err.textContent = 'Vorschau: Hier geht es später zur Zahlung (PayPal oder Karte). In dieser Demo wird nichts gekauft.'; return; }
    const btn = $('#buy');
    btn.disabled = true; btn.textContent = 'Einen Moment …';
    try {
      const res = await fetch('api/checkout', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          eventId: selected.id, items: qty, name: f.name.value, email: f.email.value,
          provider: f.provider?.value || (f.querySelector('[name=provider]:checked') || {}).value, acceptTerms: true,
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Fehler');
      location.href = body.redirect;
    } catch (ex) {
      btn.textContent = 'Zahlungspflichtig bestellen';
      await load(true);
      err.textContent = ex.message;
    }
  });

  // ---------- Line-up-Links (aus site-config.js) ----------
  const cfg = window.JT_CONFIG || {};
  if (cfg.instagramUrl) $('#lineup-ig').href = cfg.instagramUrl;
  const sf = $('#lineup-spotifind');
  if (cfg.spotifindUrl) sf.href = cfg.spotifindUrl;
  else {
    sf.removeAttribute('href'); sf.setAttribute('aria-disabled', 'true');
    sf.insertAdjacentHTML('beforeend', ' <span class="soon">Link folgt</span>');
  }

  // ---------- Newsletter ----------
  // Der Anbieter wird nur in site-config.js gewählt. Double-Opt-in übernimmt der Anbieter.
  const nl = cfg.newsletter || { provider: 'demo' };
  const nlProviders = {
    demo: () => new Promise((r) => setTimeout(r, 600)),
    brevo: async (email) => {
      if (!nl.brevoFormUrl) throw new Error('config');
      const fd = new FormData();
      fd.append('EMAIL', email); fd.append('OPT_IN', '1'); fd.append('email_address_check', ''); fd.append('locale', 'de');
      await fetch(nl.brevoFormUrl, { method: 'POST', body: fd, mode: 'no-cors' });
    },
    endpoint: async (email) => {
      const res = await fetch(nl.endpointUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }) });
      if (!res.ok) throw new Error('send');
    },
  };
  $('#nl-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const err = $('#nl-error');
    err.textContent = '';
    if (f.website.value) return; // Spam-Schutz (Honeypot)
    if (!f.email.value || !f.email.checkValidity()) { err.textContent = 'Bitte gib eine gültige E-Mail-Adresse an.'; f.email.focus(); return; }
    if (!f.consent.checked) { err.textContent = 'Bitte bestätige die Einwilligung, damit wir dir schreiben dürfen.'; return; }
    const btn = f.querySelector('button');
    btn.disabled = true;
    try {
      await (nlProviders[nl.provider] || nlProviders.demo)(f.email.value.trim());
      f.hidden = true;
      $('#nl-demo').hidden = nl.provider !== 'demo' && !!nlProviders[nl.provider];
      const done = $('#nl-done'); done.hidden = false; done.focus();
    } catch {
      err.textContent = 'Das hat leider nicht geklappt. Versuch es bitte später noch einmal.';
      btn.disabled = false;
    }
  });

  load().catch(() => { $('#dates').innerHTML = '<p class="error">Termine konnten nicht geladen werden. Bitte Seite neu laden.</p>'; });
})();
