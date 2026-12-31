(() => {
  const $ = (s) => document.querySelector(s);
  const euro = (c) => (c / 100).toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
  const WD = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];
  const MONTHS = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
  const WD_LONG = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];
  const parts = (iso) => { const [y, m, d] = iso.split('-').map(Number); const i = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); return { y, m, d, wd: WD[i], wdl: WD_LONG[i] }; };
  const dateLabel = (iso) => { const p = parts(iso); return `${p.wd}, ${String(p.d).padStart(2, '0')}.${String(p.m).padStart(2, '0')}.${p.y}`; };

  let data = null;
  let demo = false; // Vorschau ohne Server: Beispieldaten, kein echter Kauf
  let selected = null;
  const qty = {};
  let discount = null; // { code, percent, discountCents, total } nach erfolgreichem „Einlösen“

  if (new URLSearchParams(location.search).has('abgebrochen')) {
    const el = $('#cancel-msg'); el.hidden = false; el.textContent = 'Die Zahlung wurde abgebrochen. Deine Reservierung ist aufgehoben, du kannst es einfach nochmal versuchen.';
    history.replaceState(null, '', location.pathname + '#tickets');
  }

  // Mit „Zurück“ von der Bezahlseite: Seite frisch laden, sonst bleibt der Button gesperrt
  addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });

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
    renderDateList();
    renderTeaser();
    renderDates();
    renderTypes();
    renderSummary();
  }

  // FAQ „Wann sind die nächsten Shows?“: aus den Terminen der Datenbank
  function renderFaqDates() {
    const el = $('#faq-dates');
    if (!el) return;
    const evs = data.events.filter((e) => !e.cancelled);
    if (!evs.length) { el.textContent = 'Die nächsten Termine stehen bald fest. Melde dich zum Newsletter an, dann erfährst du es als Erste:r.'; return; }
    const d = (iso) => { const p = parts(iso); return `${String(p.d).padStart(2, '0')}.${String(p.m).padStart(2, '0')}.${p.y}`; };
    const list = evs.map((e) => d(e.date));
    const times = new Set(evs.map((e) => `${e.doors}|${e.start}`));
    el.textContent = `Die nächsten Termine: ${list.length > 1 ? `${list.slice(0, -1).join(', ')} und ${list.at(-1)}` : list[0]}. `
      + (times.size === 1 ? `Einlass ${evs[0].doors}, Beginn ${evs[0].start}. ` : 'Einlass und Beginn stehen beim jeweiligen Termin. ')
      + 'Jeder Termin ist einzeln buchbar.';
  }

  function renderStatic() {
    renderFaqDates();
    const bo = data.boxOffice;
    const boPrice = `${bo.final ? '' : 'voraussichtlich '}${euro(bo.price)}`;
    $('#box-office').textContent = `Abendkasse: ${boPrice}, nur solange Plätze frei sind.`;
    $('#faq-box-office').textContent = `Ja, ${boPrice}, solange noch Plätze frei sind. Online ist es günstiger und du hast deinen Platz sicher.`;
    $('#tax-note').textContent = data.kleinunternehmer ? 'Gemäß § 19 UStG wird keine Umsatzsteuer berechnet.' : `Alle Preise inkl. ${data.vatRate} % USt.`;
    const dc = data.discount || {};
    document.querySelectorAll('.js-pct').forEach((el) => { el.textContent = dc.percent; });
    $('#code-field').hidden = !(dc.codeField ?? dc.enabled);
    document.querySelectorAll('.nl-perk').forEach((el) => { el.hidden = !dc.enabled; });

    const tm = $('#test-mode');
    tm.hidden = !data.testMode;
    const box = $('#pay-options');
    box.hidden = !data.payments.length;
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
    selected = ev; Object.keys(qty).forEach((k) => delete qty[k]); discountChanged(); render();
  }

  function renderDateList() {
    const box = $('#date-list-items');
    box.innerHTML = '';
    const years = [...new Set(data.events.map((e) => e.date.slice(0, 4)))];
    $('#date-list-title').textContent = years.length === 1 ? `Termine ${years[0]}` : 'Termine';
    const active = data.events.filter((e) => !e.cancelled);
    const same = (f) => active.length && active.every((e) => f(e) === f(active[0]));
    $('#date-list-meta').textContent = !active.length ? 'Neue Termine folgen bald.'
      : [same((e) => parts(e.date).wd) ? `jeweils ${parts(active[0].date).wd}` : '', same((e) => `${e.doors}|${e.start}`) ? `Einlass ${active[0].doors}, Beginn ${active[0].start}` : 'Uhrzeiten beim Termin'].filter(Boolean).join(', ');
    data.events.forEach((ev, i) => {
      const p = parts(ev.date);
      const a = document.createElement('a');
      a.href = '#tickets';
      a.textContent = `${String(p.d).padStart(2, '0')}.${String(p.m).padStart(2, '0')}.`;
      if (ev.cancelled) a.className = 'off';
      a.addEventListener('click', (e) => { e.preventDefault(); pick(ev.id); });
      if (i) box.append(' · ');
      box.append(a);
    });
  }

  function renderTeaser() {
    const ev = data.events.find((e) => !e.cancelled);
    const box = $('#next-show');
    if (!ev) { box.hidden = true; return; }
    const p = parts(ev.date);
    $('#ns-day').textContent = String(p.d).padStart(2, '0');
    $('#ns-weekday').textContent = p.wdl;
    $('#ns-month').textContent = `${MONTHS[p.m - 1]} ${p.y}`;
    $('#ns-meta').textContent = `Einlass ${ev.doors} · Beginn ${ev.start} · ${(ev.venue || 'KamPBar').split(',')[0]}${ev.note ? ` · ${ev.note}` : ''}`;
    const sold = ev.capacity - ev.remaining;
    $('#ns-bar').style.width = `${Math.round((sold / ev.capacity) * 100)}%`;
    const st = $('#ns-status');
    st.className = 'ns-status' + (ev.soldOut ? ' out' : ev.remaining <= 10 ? ' low' : '');
    st.textContent = ev.soldOut ? 'Ausverkauft' : ev.closed ? 'Beendet' : !ev.salesOpen ? 'Nur Abendkasse' : `${ev.remaining} von ${ev.capacity} frei`;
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
      if (ev.cancelled) status = '<span class="left out">abgesagt</span>';
      else if (ev.soldOut) status = '<span class="left out">ausverkauft</span>';
      else if (ev.closed) status = '<span class="left out">beendet</span>';
      else if (!ev.salesOpen) status = '<span class="left out">nur Abendkasse</span>';
      else status = `<span class="left ${ev.remaining <= 10 ? 'low' : ''}">${ev.remaining} frei</span>`;
      b.innerHTML = `<span class="wd">${p.wdl}</span><span class="d">${p.d}. ${MONTHS[p.m - 1]}</span>${status}`;
      b.disabled = ev.cancelled;
      b.addEventListener('click', () => pick(ev.id));
      box.append(b);
    }
  }

  const totalQty = () => Object.values(qty).reduce((a, b) => a + b, 0);
  // Plätze: ein Rudelticket belegt 4 Plätze
  const seatsOf = (id) => (selected?.types || []).find((t) => t.id === id)?.seats || 1;
  const totalSeats = () => Object.entries(qty).reduce((a, [id, n]) => a + n * seatsOf(id), 0);
  const lineLabel = (t) => (t.seats > 1 ? `${t.label} (${t.seats} Personen)` : t.label);
  const ICON_USERS = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>';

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
      const note = out ? `<span class="tag">${t.seats > 1 ? `${t.label}: weniger als ${t.seats} Plätze frei` : `${t.label} vergriffen`}</span>`
        : [t.note, t.limit ? `${t.id === 'early' ? '' : `Max. ${t.limit} pro Abend · `}<span class="tag">noch ${t.remaining}</span>` : '']
          .filter(Boolean).join(' · ');
      row.innerHTML = `<div>${t.icon === 'users' ? ICON_USERS : ''}<span class="type-name"></span><span class="type-price">${euro(t.price)}</span><div class="type-note">${note}</div></div>
        <div class="stepper"><button type="button" aria-label="weniger">–</button><output aria-live="polite">${n}</output><button type="button" aria-label="mehr">+</button></div>`;
      row.querySelector('.type-name').textContent = t.label;
      const [minus, plus] = row.querySelectorAll('button');
      minus.disabled = !open || n === 0;
      plus.disabled = !open || n >= t.remaining || totalSeats() + (t.seats || 1) > Math.min(data.maxTicketsPerOrder, selected.remaining);
      minus.addEventListener('click', () => { qty[t.id] = n - 1; discountChanged(); renderTypes(); renderSummary(); });
      plus.addEventListener('click', () => { qty[t.id] = n + 1; discountChanged(); renderTypes(); renderSummary(); });
      box.append(row);
    }
    cap.hidden = false;
    const sold = selected.capacity - selected.remaining;
    $('#cap-bar').style.width = `${Math.round((sold / selected.capacity) * 100)}%`;
    $('#cap-text').textContent = selected.cancelled ? 'Dieser Termin ist abgesagt.'
      : selected.soldOut ? 'Ausverkauft'
      : !selected.salesOpen ? 'Online-Verkauf beendet'
      : `${dateLabel(selected.date)} · ${selected.remaining} von ${selected.capacity} Plätzen frei`;
    const nb = $('#ev-note');
    const extra = [selected.venue && !/^KamPBar, Kamp 25/.test(selected.venue) ? `Ort: ${selected.venue}` : '', selected.note || ''].filter(Boolean).join(' · ');
    nb.hidden = !extra; nb.textContent = extra;
  }

  const buyLabel = (free) => (free ? 'Kostenlos bestellen' : 'Zahlungspflichtig bestellen');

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
        li.firstChild.append(lineLabel(t));
        lines.append(li);
      }
    }
    if (!total) lines.innerHTML = '<li class="muted">Noch keine Tickets gewählt</li>';
    if (total && discount) {
      const li = document.createElement('li');
      li.className = 'discount';
      li.innerHTML = `<span>${discount.percent ? `Rabatt ${discount.percent} %` : 'Rabatt'} · </span><span>−${euro(discount.discountCents)}</span>`;
      li.firstChild.append(discount.code);
      lines.append(li);
      const d = document.createElement('li');
      d.className = 'discount-detail';
      d.textContent = appliedText(discount);
      lines.append(d);
      total = discount.total;
    }
    $('#sum-total').textContent = euro(total);
    const can = !!selected && selected.salesOpen && totalQty() > 0 && data.payments.length > 0;
    $('#buy').disabled = !can;
    const free = totalQty() > 0 && total === 0; // Freikarte: keine Zahlung nötig
    $('#pay-options').hidden = free || !data.payments.length;
    $('#buy').textContent = data.payments.length ? buyLabel(free) : 'Online-Verkauf startet bald';
  }

  $('#checkout').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const err = $('#form-error');
    err.textContent = '';
    if (!f.name.value.trim()) { err.textContent = 'Bitte gib deinen Namen an.'; f.name.focus(); return; }
    if (!f.email.checkValidity() || !f.email.value) { err.textContent = 'Bitte gib eine gültige E-Mail-Adresse an.'; f.email.focus(); return; }
    if (!f.acceptTerms.checked) { err.textContent = 'Bitte bestätige die AGB.'; return; }
    if (demo) { err.textContent = 'Vorschau: Hier geht es später zur Bezahlseite von Stripe. In dieser Demo wird nichts gekauft.'; return; }
    const btn = $('#buy');
    btn.disabled = true; btn.textContent = 'Einen Moment …';
    try {
      const res = await fetch('api/checkout', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          eventId: selected.id, items: qty, name: f.name.value, email: f.email.value,
          provider: f.provider?.value || (f.querySelector('[name=provider]:checked') || {}).value, acceptTerms: true,
          discountCode: discount?.code || undefined,
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Fehler');
      location.href = body.redirect;
    } catch (ex) {
      btn.textContent = buyLabel(false);
      await load(true);
      if (discount) await applyCode(true);
      err.textContent = ex.message;
    }
  });

  // ---------- Rabattcode ----------
  const codeMsg = (text, ok) => { const m = $('#code-msg'); m.textContent = text; m.className = 'code-msg' + (ok ? ' ok' : text ? ' bad' : ''); };

  /** „angerechnet auf 2 Tickets: 1 × Normal, 1 × Ermäßigt“ – zeigt, wofür der Rabatt gilt. */
  function appliedText(d) {
    const list = (d.applied || []).map((a) => `${a.count} × ${a.label}`).join(', ');
    const n = (d.applied || []).reduce((s, a) => s + a.count, 0);
    const chosen = selected ? selected.types.filter((t) => (d.appliesTo || data.discount.appliesTo || []).includes(t.id)).reduce((s, t) => s + (qty[t.id] || 0), 0) : 0;
    const more = chosen - n;
    const rest = more > 0 ? ` ${more === 1 ? '1 weiteres Ticket' : `${more} weitere Tickets`} zum vollen Preis (max. ${d.maxTickets} pro Code).` : '';
    return `Angerechnet auf ${n === 1 ? '1 Ticket' : `${n} Tickets`}: ${list}.${rest}`;
  }

  const NOT_COMBINABLE = { early: 'Early-Bird-Tickets', group: 'dem Rudelticket' };

  /** Demo ohne Server: Regeln aus der Config im Browser nachrechnen, jeder Code im Format JT-XXXXXX gilt. */
  function demoCheck(code) {
    const dc = data.discount;
    if (!/^JT-[A-Z2-9]{6}$/.test(code)) throw new Error('Diesen Rabattcode gibt es nicht. Bitte prüf die Schreibweise.');
    const blocked = selected.types.find((t) => qty[t.id] && (dc.notCombinableWith || []).includes(t.id));
    if (blocked) throw new Error(`Der Rabattcode lässt sich nicht mit ${NOT_COMBINABLE[blocked.id] || blocked.label} kombinieren.`);
    const chosen = selected.types.flatMap((t) => Array(qty[t.id] || 0).fill(t));
    let elig = chosen.filter((t) => dc.appliesTo.includes(t.id)).sort((a, b) => b.price - a.price);
    if (!elig.length) throw new Error('Der Rabattcode gilt nur für Normal- und Ermäßigt-Tickets.');
    if (dc.maxTicketsPerCode) elig = elig.slice(0, dc.maxTicketsPerCode);
    const by = {};
    let off = 0;
    for (const t of elig) {
      const o = Math.round((t.price * dc.percent) / 100);
      off += o;
      by[t.id] = by[t.id] || { type: t.id, label: t.label, count: 0, cents: 0 };
      by[t.id].count++; by[t.id].cents += o;
    }
    const sum = chosen.reduce((s, t) => s + t.price, 0);
    return { code, percent: dc.percent, discountCents: off, total: sum - off, applied: Object.values(by), maxTickets: dc.maxTicketsPerCode || null };
  }

  async function applyCode(silent) {
    const code = $('#discount-code').value.trim().toUpperCase().replace(/\s+/g, '');
    discount = null;
    if (!code) { codeMsg(silent ? '' : 'Bitte gib einen Rabattcode ein.'); renderSummary(); return; }
    if (!totalQty()) { codeMsg('Wähl zuerst deine Tickets, dann kannst du den Code einlösen.'); renderSummary(); return; }
    try {
      if (demo) discount = demoCheck(code);
      else {
        const res = await fetch('api/discount/check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, items: qty, eventId: selected?.id }) });
        const body = await res.json();
        if (!res.ok) throw new Error(body.error || 'Fehler');
        discount = body;
      }
      codeMsg(`${discount.percent ? `${discount.percent} % ` : ''}Rabatt eingelöst: −${euro(discount.discountCents)}${demo ? ' (Vorschau)' : ''}`, true);
    } catch (ex) { codeMsg(ex.message); }
    renderSummary();
  }

  let recheck;
  function discountChanged() {
    if (!discount && !$('#discount-code').value.trim()) return;
    if (!totalQty()) { discount = null; codeMsg(''); return; }
    clearTimeout(recheck);
    recheck = setTimeout(() => applyCode(true), 250);
  }

  $('#code-apply').addEventListener('click', () => applyCode(false));
  $('#discount-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applyCode(false); } });
  $('#discount-code').addEventListener('input', () => { if (discount) { discount = null; codeMsg(''); renderSummary(); } });

  // ---------- Line-up-Link (aus site-config.js) ----------
  const cfg = window.JT_CONFIG || {};
  if (cfg.instagramUrl) $('#lineup-ig').href = cfg.instagramUrl;

  // ---------- Newsletter ----------
  // Anmeldung läuft über den eigenen Server (/api/newsletter), der Brevo samt Double-Opt-in anspricht.
  // In der Vorschau ohne Server oder mit provider 'demo' wird nichts verschickt.
  const nl = cfg.newsletter || { provider: 'server' };
  const nlDemo = () => demo || nl.provider === 'demo';
  async function nlSubscribe(f) {
    if (nlDemo()) return new Promise((r) => setTimeout(r, 600));
    const res = await fetch('api/newsletter', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: f.email.value.trim(), consent: f.consent.checked, website: f.website.value }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || 'send');
  }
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
      await nlSubscribe(f);
      f.hidden = true;
      $('#nl-demo').hidden = !nlDemo();
      const done = $('#nl-done'); done.hidden = false; done.focus();
    } catch (ex) {
      err.textContent = ex.message && ex.message !== 'send' ? ex.message : 'Das hat leider nicht geklappt. Versuch es bitte später noch einmal.';
      btn.disabled = false;
    }
  });

  load().catch(() => { $('#dates').innerHTML = '<p class="error">Termine konnten nicht geladen werden. Bitte Seite neu laden.</p>'; });
})();
