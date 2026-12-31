const path = require('path');
const crypto = require('crypto');
const express = require('express');
const config = require('./src/config');
const store = require('./src/store');
const payments = require('./src/payments');
const stripe = require('./src/stripe');
const { productionProblems } = require('./src/startup');
const mailer = require('./src/mailer');
const cleanup = require('./src/cleanup');
const events = require('./src/events');
const vouchers = require('./src/vouchers');
const { ticketsPdf } = require('./src/pdf');
const { discountLabel, euro, dateLong, typeLabel, escapeHtml, taxNote, organizerLine, orderLines, ticketLabels, orderNo } = require('./src/format');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Muss vor express.json() stehen: Die Signatur gilt für den unveränderten Body.
app.post(stripe.WEBHOOK_PATH, express.raw({ type: '*/*', limit: '1mb' }), async (req, res, next) => {
  if (!stripe.ready()) return res.status(503).json({ error: 'Stripe ist nicht eingerichtet' });
  let event;
  try { event = stripe.verify(req.body, req.headers['stripe-signature']); }
  catch { return res.status(400).json({ error: 'Ungültige Signatur' }); }
  try { await stripe.handleEvent(event, fulfil); res.json({ received: true }); }
  catch (err) { next(err); } // 500: Stripe stellt das Event später noch einmal zu
});

app.use(express.json({ limit: '20kb' }));
app.use(express.urlencoded({ extended: false, limit: '20kb' }));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  next();
});

const pub = (f) => path.join(__dirname, 'public', f);

// ---------- Anmeldung für Scanner & Admin (signiertes Cookie) ----------

const sign = (v) => crypto.createHmac('sha256', config.secrets.sessionSecret).update(v).digest('base64url');
const safeEq = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
function cookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
}
function setSession(res, role) {
  const exp = Date.now() + (role === 'admin' ? 12 : 18) * 3600 * 1000;
  const val = `${role}.${exp}`;
  res.setHeader('Set-Cookie', `jt_${role}=${val}.${sign(val)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${18 * 3600}${config.isProduction ? '; Secure' : ''}`);
}
function hasSession(req, role) {
  const raw = cookies(req)[`jt_${role}`];
  if (!raw) return false;
  const [r, exp, sig] = raw.split('.');
  return r === role && Number(exp) > Date.now() && safeEq(sig, sign(`${r}.${exp}`));
}
const requireRole = (...roles) => (req, res, next) =>
  roles.some((r) => hasSession(req, r)) ? next() : res.status(401).json({ error: 'Nicht angemeldet' });

// Einfache Bremse gegen Durchprobieren von PIN/Passwort
const attempts = new Map();
function loginLimiter(req, res, next) {
  const key = req.ip;
  const a = attempts.get(key) || { n: 0, until: 0 };
  if (a.until > Date.now()) return res.status(429).json({ error: 'Zu viele Versuche. Bitte kurz warten.' });
  req.loginFail = () => { a.n++; a.at = Date.now(); if (a.n >= 5) { a.until = Date.now() + 5 * 60000; a.n = 0; } attempts.set(key, a); };
  next();
}

app.post('/api/login/:role', loginLimiter, (req, res) => {
  const role = req.params.role;
  const expected = role === 'admin' ? config.secrets.adminPassword : role === 'scan' ? config.secrets.scanPin : null;
  if (!expected || !safeEq(req.body.secret || '', expected)) { req.loginFail(); return res.status(401).json({ error: 'Falsch' }); }
  attempts.delete(req.ip);
  setSession(res, role);
  res.json({ ok: true });
});
app.get('/api/session/:role', (req, res) => res.json({ ok: hasSession(req, req.params.role) }));

// ---------- Öffentliche API ----------

function publicDiscount() {
  const d = config.newsletterDiscount;
  return { enabled: d.enabled, percent: d.percent, appliesTo: d.appliesTo, notCombinableWith: d.notCombinableWith || [], maxTicketsPerCode: d.maxTicketsPerCode, rules: mailer.discountRulesText(d),
    codeField: d.enabled || vouchers.hasBatches() };
}

app.get('/api/events', (req, res) => {
  res.json({
    event: config.event,
    boxOffice: config.boxOffice,
    maxTicketsPerOrder: config.maxTicketsPerOrder,
    kleinunternehmer: config.kleinunternehmer,
    vatRate: config.vatRate,
    discount: publicDiscount(),
    payments: payments.enabled(),
    testMode: config.isProduction && config.stripe.testMode,
    events: store.upcomingEvents(),
  });
});

app.post('/api/checkout', async (req, res, next) => {
  try {
    if (!req.body.acceptTerms) throw new store.UserError('Bitte bestätige die AGB.');
    if (!payments.enabled().some((p) => p.id === req.body.provider)) throw new store.UserError('Diese Zahlungsart ist gerade nicht verfügbar.');
    const order = store.createOrder({
      eventId: req.body.eventId, items: req.body.items, name: req.body.name,
      email: req.body.email, provider: req.body.provider, discountCode: req.body.discountCode,
    });
    if (order.provider === 'voucher') { // Freikarte: nichts zu bezahlen, Tickets sofort ausstellen
      await fulfil(order.id);
      return res.json({ redirect: `${config.baseUrl}/bestellung/${order.id}` });
    }
    const redirect = await payments.providers[order.provider].createPayment(order);
    res.json({ redirect });
  } catch (err) { next(err); }
});

app.post('/api/discount/check', (req, res, next) => {
  try { res.json(store.checkDiscount(req.body.code, req.body.items, req.body.eventId)); }
  catch (err) { next(err); }
});

// ---------- Newsletter (Brevo, Double-Opt-in) ----------

const nlHits = new Map();
app.post('/api/newsletter', async (req, res, next) => {
  try {
    if (req.body.website) return res.json({ ok: true }); // Honeypot: Bots bekommen „ok“, passiert nichts
    if (!req.body.consent) throw new store.UserError('Bitte bestätige die Einwilligung, damit wir dir schreiben dürfen.');
    const h = nlHits.get(req.ip) || { n: 0, since: Date.now() };
    if (Date.now() - h.since > 3600e3) { h.n = 0; h.since = Date.now(); }
    if (++h.n > 5) throw new store.UserError('Zu viele Anmeldungen. Bitte versuch es später noch einmal.', 429);
    nlHits.set(req.ip, h);
    const { token, email } = store.createSignup(req.body.email);
    const r = await mailer.startDoubleOptIn(email, `${config.baseUrl}/newsletter/bestaetigt/${token}`);
    res.json({ ok: true, demo: r.demo });
  } catch (err) { next(err); }
});

app.get('/newsletter/bestaetigt/:token', async (req, res, next) => {
  try {
    const r = store.confirmSignup(req.params.token);
    if (!r) return res.status(404).send(plainPage('Link ungültig', '<p>Diesen Bestätigungslink kennen wir nicht. Melde dich bitte noch einmal an.</p><a class="btn" href="/#newsletter">Zum Newsletter</a>'));
    if (r.first) await mailer.addToNewsletter(r.email).catch(() => {}); // Fehler stehen im Log und in der Brevo-Diagnose
    let body = '<p>Danke, deine Anmeldung ist bestätigt. Ab jetzt erfährst du als Erste:r, wer auf der Bühne steht.</p>';
    if (r.code) {
      let mailed = !!r.code.sent_at;
      if (!mailed) {
        try { await mailer.sendDiscountCode({ email: r.email, code: r.code.code, percent: r.code.percent }); store.markCodeSent(r.code.code); mailed = true; }
        catch (err) { console.error('[mail] Rabattcode nicht verschickt für', r.code.code, err.message); }
      }
      body += r.code.used_at
        ? '<p class="muted">Deinen Rabattcode hast du schon eingelöst.</p>'
        : `<p>Dein persönlicher Code für ${r.code.percent} % Rabatt:</p><p class="code-box">${escapeHtml(r.code.code)}</p>
           <p class="muted">${mailed ? 'Wir haben ihn dir auch per Mail geschickt.' : 'Bitte notier ihn dir, die Mail ließ sich gerade nicht verschicken.'} Gib ihn im Checkout ins Feld „Rabattcode“ ein. ${escapeHtml(mailer.discountRulesText())}</p>`;
    }
    res.send(plainPage('Anmeldung bestätigt', body + '<a class="btn primary" href="/#tickets">Zu den Tickets</a>'));
  } catch (err) { next(err); }
});

const LEGAL_FOOTER = '<footer class="mini"><a href="/">Startseite</a><a href="/impressum">Impressum</a><a href="/datenschutz">Datenschutz</a><a href="/agb">AGB</a></footer>';
function plainPage(title, body) {
  return `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="robots" content="noindex"><title>${escapeHtml(title)} · Jokes &amp; Tonic</title><link rel="stylesheet" href="/styles.css"></head>
    <body class="plain"><main class="narrow card"><h1>${escapeHtml(title)}</h1>${body}</main>${LEGAL_FOOTER}</body></html>`;
}

async function fulfil(orderId, opts) {
  const { order } = store.markPaid(orderId, opts);
  await mailTickets(order.id);
  return order;
}

/** Verschickt die Ticket-Mail genau einmal. Klappt es nicht, bleibt die Bestellung bezahlt und es folgt später ein neuer Versuch. */
async function mailTickets(orderId) {
  if (!store.claimMail(orderId)) return;
  try { await mailer.sendTickets(store.getOrder(orderId)); store.markEmailSent(orderId); }
  catch (err) { console.error('[mail] Versand fehlgeschlagen für', orderId, err.message); }
}

// Die Bestellseite fragt alle paar Sekunden nach, bei Stripe reicht höchstens alle 3 Sekunden.
const lastSync = new Map();
async function syncWithStripe(order) {
  if (Date.now() - (lastSync.get(order.id) || 0) < 3000) return;
  lastSync.set(order.id, Date.now());
  setTimeout(() => lastSync.delete(order.id), 3000).unref();
  try { await stripe.sync(order, fulfil); }
  catch (err) { console.error('[stripe] Abfrage fehlgeschlagen für', order.id, err.message); }
}

// Zurück von Stripe ohne Zahlung: Session beenden, Plätze sofort frei. Wurde doch bezahlt, gibt es die Tickets.
app.get('/bezahlung/abbruch/:id', async (req, res) => {
  const o = store.getOrder(req.params.id);
  if (o) {
    try { await stripe.sync(o, fulfil, { close: true }); }
    catch (err) { console.error('[stripe] Abbruch fehlgeschlagen für', o.id, err.message); }
    if (store.getOrder(o.id).status === 'paid') return res.redirect(303, `/bestellung/${o.id}`);
  }
  res.redirect(303, '/?abgebrochen=1');
});

app.get('/api/order/:id', async (req, res) => {
  let o = store.getOrder(req.params.id);
  if (!o) return res.status(404).json({ error: 'Bestellung nicht gefunden' });
  if (o.status === 'pending' && o.stripe_session) { await syncWithStripe(o); o = store.getOrder(o.id); }
  res.json({
    id: o.id, status: o.status, name: o.name, email: o.email, total: o.total_cents,
    expiresAt: o.expires_at, emailSent: !!o.email_sent_at, discount: o.discount_cents || 0, discountCode: o.discount_code || null, discountLabel: discountLabel(o),
    taxNote: taxNote(o.total_cents), organizer: organizerLine(),
    event: { date: o.event.date, dateLong: dateLong(o.event.date), doors: o.event.doors, start: o.event.start },
    lines: orderLines(o.tickets).map((l) => ({ label: l.label, qty: l.qty, cents: l.cents })),
    tickets: (() => {
      const labels = ticketLabels(o.tickets);
      return o.status === 'paid'
        ? o.tickets.map((t, i) => ({ id: t.id, type: t.type, label: labels[i], qr: `/qr/${t.id}.png` }))
        : o.tickets.map((t, i) => ({ type: t.type, label: labels[i], price: t.price_cents }));
    })(),
  });
});

// Wie die Bestellseite: Der Link enthält die zufällige Bestell-ID (128 Bit) und ist damit nicht erratbar.
app.get('/tickets/:id/pdf', async (req, res, next) => {
  try {
    const o = store.getOrder(req.params.id);
    if (!o || o.status !== 'paid') return res.status(404).sendFile(pub('404.html'));
    const pdf = await ticketsPdf(o);
    res.type('pdf').setHeader('Content-Disposition', `inline; filename="jokes-and-tonic-${o.event.date}-${orderNo(o.id)}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Robots-Tag', 'noindex');
    res.send(pdf);
  } catch (err) { next(err); }
});

app.get('/qr/:id.png', async (req, res) => {
  // Nur für gültige Tickets; die Ticket-ID ist selbst das Geheimnis (96 Bit Zufall).
  const id = req.params.id;
  if (!/^[A-Za-z0-9_-]{16}$/.test(id)) return res.sendStatus(404);
  const t = require('./src/db').db.prepare(`SELECT status FROM tickets WHERE id = ?`).get(id);
  if (id !== mailer.SAMPLE_TICKET && t?.status !== 'valid') return res.sendStatus(404);
  res.type('png').setHeader('Cache-Control', 'private, max-age=86400');
  res.send(await mailer.qrPng(id));
});

// ---------- Testzahlung ----------

if (!config.isProduction && config.paymentProviders.includes('mock')) {
  app.get('/pay/mock/:id', (req, res) => {
    const o = store.getOrder(req.params.id);
    if (!o) return res.status(404).send('Bestellung nicht gefunden');
    if (o.status === 'paid') return res.redirect(`/bestellung/${o.id}`);
    res.send(`<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Testzahlung</title><link rel="stylesheet" href="/styles.css"></head>
      <body class="plain"><main class="narrow card">
      <p class="badge warn">TESTMODUS · kein echtes Geld</p>
      <h1>Testzahlung</h1>
      <p>${escapeHtml(o.name)} · ${escapeHtml(o.email)}<br>${dateLong(o.event.date)}</p>
      <ul>${orderLines(o.tickets).map((l) => `<li>${l.qty} × ${escapeHtml(l.label)}</li>`).join('')}</ul>
      ${o.discount_cents ? `<p>${discountLabel(o)} (${escapeHtml(o.discount_code)}): −${euro(o.discount_cents)}</p>` : ''}
      <p class="total">Summe: ${euro(o.total_cents)}</p>
      ${o.status !== 'pending' ? `<p class="error">Diese Bestellung ist ${o.status === 'expired' ? 'abgelaufen' : 'storniert'}.</p>` : ''}
      <form method="post" action="/pay/mock/${o.id}/confirm"><button class="btn primary" ${o.status === 'cancelled' ? 'disabled' : ''}>Zahlung erfolgreich simulieren</button></form>
      <form method="post" action="/pay/mock/${o.id}/cancel"><button class="btn ghost">Zahlung abbrechen</button></form>
      </main></body></html>`);
  });
  app.post('/pay/mock/:id/confirm', async (req, res, next) => {
    try { const o = await fulfil(req.params.id, { providerRef: `mock-${Date.now()}` }); res.redirect(303, `/bestellung/${o.id}`); }
    catch (err) { next(err); }
  });
  app.post('/pay/mock/:id/cancel', (req, res) => {
    store.cancelPending(req.params.id);
    res.redirect(303, '/?abgebrochen=1');
  });
}

// ---------- Einlass-Scanner ----------

app.get('/api/scan/events', requireRole('scan', 'admin'), (req, res) => {
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const from = new Date(Date.now() - 6 * 3600e3).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' }); // der Abend zählt bis 6 Uhr früh
  const evs = store.allEvents().filter((e) => e.date >= from && e.status !== 'draft' && e.status !== 'cancelled').slice(0, 4);
  res.json({ today, events: evs.map((e) => ({ id: e.id, date: e.date, label: dateLong(e.date) })) });
});
app.get('/api/scan/stats/:eventId', requireRole('scan', 'admin'), (req, res) => {
  const s = store.eventStats(req.params.eventId);
  if (!s) return res.status(404).json({ error: 'Termin nicht gefunden' });
  res.json({ sold: s.sold, checkedIn: s.checkedIn, doorSales: s.doorSales, remaining: s.remaining, capacity: s.capacity,
    closedAt: s.event.closed_at, summary: store.eventSummary(req.params.eventId) });
});
app.post('/api/scan', requireRole('scan', 'admin'), (req, res) => {
  res.json(store.checkIn(req.body.code, req.body.eventId));
});
app.post('/api/scan/undo', requireRole('scan', 'admin'), (req, res) => {
  store.undoCheckIn(req.body.ticketId);
  res.json({ ok: true });
});
app.post('/api/scan/door', requireRole('scan', 'admin'), (req, res, next) => {
  try { res.json({ doorSales: store.adjustDoorSales(req.body.eventId, Number(req.body.delta)) }); }
  catch (err) { next(err); }
});

app.post('/api/scan/close', requireRole('scan', 'admin'), async (req, res, next) => {
  try {
    const id = req.body.eventId;
    store.setClosed(id, true, hasSession(req, 'admin') ? 'admin' : 'scan');
    // Wer gerade noch auf der Bezahlseite ist, kann nicht mehr bezahlen. Schon Bezahltes bleibt gültig.
    await Promise.all(store.pendingOrders(id).map(async (orderId) => {
      const o = store.getOrder(orderId);
      if (!o.stripe_session) return store.cancelPending(orderId);
      try { await stripe.sync(o, fulfil, { close: true }); }
      catch (err) { console.error('[stripe] Abbruch fehlgeschlagen für', orderId, err.message); }
    }));
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// ---------- Admin ----------

app.post('/api/admin/reopen', requireRole('admin'), (req, res, next) => {
  try { store.setClosed(req.body.eventId, false, 'admin'); res.json({ ok: true }); }
  catch (err) { next(err); }
});

app.get('/api/admin/overview', requireRole('admin'), (req, res) => {
  res.json({
    events: store.allEvents().map((e) => {
      const s = store.eventStats(e.id);
      return { ...events.adminView(e), cancelled: e.status === 'cancelled', sold: s.sold, doorSales: s.doorSales,
        remaining: s.remaining, revenue: s.revenueCents, checkedIn: s.checkedIn, byType: s.byType,
        closedAt: e.closed_at, summary: store.eventSummary(e.id), log: store.eventLog(e.id) };
    }),
    payments: config.paymentProviders, paymentsReady: payments.enabled().length > 0, stripeTest: config.stripe.testMode, mail: !!config.brevo.apiKey, cleanup: cleanup.last(),
  });
});
const adminOrder = (o) => ({
  id: o.id, no: orderNo(o.id), eventId: o.event_id, name: o.name, email: o.email, status: o.status, qty: o.qty, checkedIn: o.checked_in,
  total: o.total_cents, provider: o.provider, createdAt: o.created_at, emailSent: !!o.email_sent_at, note: o.note,
});
// Terminverwaltung
const eventInput = (b) => ({ date: b.date, doors: b.doors, start: b.start, venue: b.venue, capacity: b.capacity,
  early_limit: b.early_limit, reduced_limit: b.reduced_limit, status: b.status, note: b.note });
const confirmError = (err, res, next) => (err.needsConfirm != null ? res.status(409).json({ error: err.message, needsConfirm: err.needsConfirm }) : next(err));
app.get('/api/admin/events/new', requireRole('admin'), (req, res) => {
  const d = require('./src/db').EVENT_DEFAULTS;
  res.json({ doors: config.eventDefaults.doors, start: config.eventDefaults.start, venue: d.venue, capacity: d.capacity, early_limit: d.early, reduced_limit: d.reduced, statuses: store.STATUS });
});
app.post('/api/admin/events', requireRole('admin'), (req, res, next) => {
  try { res.json({ ok: true, id: events.createEvent(eventInput(req.body)).id }); }
  catch (err) { next(err); }
});
app.post('/api/admin/events/:id', requireRole('admin'), async (req, res, next) => {
  try {
    const r = events.updateEvent(req.params.id, eventInput(req.body), { confirmMove: req.body.confirmMove });
    const mails = r.notify.length ? await events.notifyMoved(mailer, r) : null;
    res.json({ ok: true, moved: r.moved, mails });
  } catch (err) { confirmError(err, res, next); }
});
app.post('/api/admin/events/:id/cancel', requireRole('admin'), async (req, res, next) => {
  try { res.json({ ok: true, ...(await events.cancelEvent(req.params.id, { confirm: req.body.confirm }, { stripe, mailer, fulfil })) }); }
  catch (err) { confirmError(err, res, next); }
});
app.post('/api/admin/events/:id/delete', requireRole('admin'), (req, res, next) => {
  try { events.deleteEvent(req.params.id); res.json({ ok: true }); }
  catch (err) { next(err); }
});

// Ein führendes = + - @ würde Excel als Formel ausführen
const csvCell = (v) => `"${String(v ?? '').replace(/^(?=[=+\-@\t\r])/, "'").replace(/"/g, '""')}"`;
const csvWhen = (iso) => new Date(iso).toLocaleString('de-DE', { timeZone: 'Europe/Berlin', dateStyle: 'short', timeStyle: 'short' });

const csvDay = (iso) => iso.split('-').reverse().join('.');

// Gutscheine
app.get('/api/admin/vouchers', requireRole('admin'), (req, res) => res.json({ batches: vouchers.listBatches(), options: vouchers.formOptions() }));
app.post('/api/admin/vouchers', requireRole('admin'), (req, res, next) => {
  try { res.json({ ok: true, id: vouchers.createBatch(req.body).id }); }
  catch (err) { next(err); }
});
app.get('/api/admin/vouchers/:id.csv', requireRole('admin'), (req, res, next) => {
  try {
    const b = vouchers.getBatch(req.params.id);
    const status = (c) => (c.usedAt ? 'eingelöst' : c.active && b.active ? 'offen' : 'deaktiviert');
    const csv = ['Code;Status;Eingelöst am;Bestellung;Rabatt;Gültig von;Gültig bis;Paket']
      .concat(b.codes.map((c) => [c.code, status(c), c.usedAt && csvWhen(c.usedAt), c.orderNo, b.discount, csvDay(b.validFrom), csvDay(b.validUntil), b.name].map(csvCell).join(';')))
      .join('\r\n');
    const file = b.name.toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    res.type('text/csv; charset=utf-8').attachment(`gutscheine-${file || b.id}.csv`).send('\ufeff' + csv);
  } catch (err) { next(err); }
});
app.get('/api/admin/vouchers/:id', requireRole('admin'), (req, res, next) => {
  try { res.json(vouchers.getBatch(req.params.id)); }
  catch (err) { next(err); }
});
app.post('/api/admin/vouchers/:id/active', requireRole('admin'), (req, res, next) => {
  try { vouchers.setBatchActive(req.params.id, req.body.active === true); res.json({ ok: true }); }
  catch (err) { next(err); }
});
// Code im Body, damit er nicht in Server-Logs landet
app.post('/api/admin/vouchers/:id/code', requireRole('admin'), (req, res, next) => {
  try { vouchers.setCodeActive(req.params.id, req.body.code, req.body.active === true); res.json({ ok: true }); }
  catch (err) { next(err); }
});
app.post('/api/admin/vouchers/:id/delete', requireRole('admin'), (req, res, next) => {
  try { vouchers.deleteBatch(req.params.id); res.json({ ok: true }); }
  catch (err) { next(err); }
});

app.get('/api/admin/orders/:eventId.csv', requireRole('admin'), (req, res) => {
  const rows = store.listOrders(req.params.eventId).filter((o) => o.status === 'paid');
  const csv = ['Bestellung;Name;E-Mail;Tickets;Eingecheckt;Summe;Zahlart;Datum;Notiz;Ticketcodes']
    .concat(rows.map((o) => [orderNo(o.id), o.name, o.email, o.qty, o.checked_in, (o.total_cents / 100).toFixed(2).replace('.', ','), o.provider, csvWhen(o.created_at), o.note,
      store.getOrder(o.id).tickets.map((t) => t.id).join(' ')].map(csvCell).join(';')))
    .join('\r\n');
  res.type('text/csv; charset=utf-8').attachment(`gaesteliste-${store.getEvent(req.params.eventId)?.date || req.params.eventId}.csv`).send('﻿' + csv);
});
app.get('/api/admin/orders/:eventId', requireRole('admin'), (req, res) => {
  res.json(store.listOrders(req.params.eventId).map(adminOrder));
});
// POST, damit Namen und E-Mail-Adressen nicht in Server-Logs landen
app.post('/api/admin/search', requireRole('admin'), (req, res) => res.json(store.searchOrders(req.body.q).map(adminOrder)));
app.get('/api/admin/brevo', requireRole('admin'), async (req, res, next) => {
  try { res.json({ checks: await mailer.brevoDiagnosis(), errors: mailer.brevoErrors }); }
  catch (err) { next(err); }
});
app.post('/api/admin/testmail', requireRole('admin'), async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new store.UserError('Bitte gib eine gültige E-Mail-Adresse an.');
    try { await mailer.sendTestMail(email, store.allEvents()[0]); }
    catch (err) { throw new store.UserError(`Versand fehlgeschlagen: ${err.message}`, 502); }
    res.json({ ok: true, outbox: !config.brevo.apiKey });
  } catch (err) { next(err); }
});
app.post('/api/admin/resend/:orderId', requireRole('admin'), async (req, res, next) => {
  try {
    const o = store.getOrder(req.params.orderId);
    if (!o || o.status !== 'paid') throw new store.UserError('Nur bezahlte Bestellungen.');
    if (!o.email) throw new store.UserError('Keine E-Mail-Adresse hinterlegt.');
    try { await mailer.sendTickets(o); store.markEmailSent(o.id); }
    catch (err) { throw new store.UserError(`Versand fehlgeschlagen: ${err.message}`, 502); }
    res.json({ ok: true });
  } catch (err) { next(err); }
});
app.post('/api/admin/refund/:orderId', requireRole('admin'), async (req, res, next) => {
  try {
    const o = store.getOrder(req.params.orderId);
    if (o?.provider === 'voucher' && o.status === 'paid') store.markRefunded(o.id); // Freikarte: kein Geld geflossen
    else await stripe.refund(o);
    res.json({ ok: true });
  }
  catch (err) { next(err); }
});
app.post('/api/admin/guest', requireRole('admin'), async (req, res, next) => {
  try {
    const o = store.createGuestTickets(req.body);
    await mailTickets(o.id);
    res.json({ ok: true, orderId: o.id });
  } catch (err) { next(err); }
});

// ---------- Seiten ----------

app.get('/bestellung/:id', (req, res) => res.sendFile(pub('order.html')));
app.get('/scan', (req, res) => res.sendFile(pub('scan.html')));
app.get('/admin', (req, res) => res.sendFile(pub('admin.html')));
for (const p of ['impressum', 'datenschutz', 'agb']) app.get(`/${p}`, (req, res) => res.sendFile(pub(`${p}.html`)));
// Für den Health-Check des Hosters
app.get('/healthz', (req, res) => {
  try { require('./src/db').db.prepare('SELECT 1').get(); res.json({ ok: true }); }
  catch { res.status(500).json({ ok: false }); }
});

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'], maxAge: config.isProduction ? '1h' : 0 }));

app.use((req, res) => res.status(404).sendFile(pub('404.html')));

app.use((err, req, res, _next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  const message = status < 500 || err instanceof store.UserError ? err.message : 'Da ist etwas schiefgelaufen. Bitte versuch es nochmal.';
  if (req.path.startsWith('/api/')) return res.status(status).json({ error: message });
  res.status(status).send(`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"><body class="plain"><main class="narrow card"><h1>Hoppla</h1><p>${escapeHtml(message)}</p><a class="btn" href="/">Zur Startseite</a></main>${LEGAL_FOOTER}</body>`);
});

// IP-Adressen stehen nur im Arbeitsspeicher und höchstens eine Stunde (siehe Datenschutzerklärung, Speicherdauer)
function pruneIps(now = Date.now()) {
  for (const [ip, a] of attempts) if (now - (a.at || 0) > 3600e3 && a.until < now) attempts.delete(ip);
  for (const [ip, h] of nlHits) if (now - h.since > 3600e3) nlHits.delete(ip);
}

// Abgelaufene Reservierungen regelmäßig freigeben
setInterval(() => {
  pruneIps();
  try { store.expireStale(); } catch (e) { console.error(e); }
  if (stripe.ready()) stripe.syncStale(fulfil).catch((e) => console.error(e));
  (async () => { for (const id of store.mailsDue()) await mailTickets(id); })().catch((e) => console.error(e));
}, 60 * 1000).unref();

if (require.main === module) {
  const problems = productionProblems(config);
  if (problems.length) {
    console.error(`Start abgebrochen (siehe DEPLOY.md):\n- ${problems.join('\n- ')}`);
    process.exit(1);
  }
  if (config.isProduction) {
    // Einmal am Tag: erst sichern, dann bereinigen. Ohne aktuelles Backup wird nichts gelöscht.
    const daily = async () => {
      try { const f = require('./src/backup').runIfDue(); if (f) console.log(`[backup] ${f}`); }
      catch (e) { console.error('[backup] fehlgeschlagen:', e.message); return; }
      try { const d = await cleanup.runIfDue(); if (d) console.log('[bereinigung]', JSON.stringify(d)); }
      catch (e) { console.error('[bereinigung] fehlgeschlagen:', e.message); }
    };
    daily();
    setInterval(daily, 3600 * 1000).unref();
    if (!config.baseUrl.startsWith('https://')) console.warn('Warnung: BASE_URL sollte mit https:// beginnen, sonst funktioniert der Scanner auf dem Handy nicht.');
  }
  app.listen(config.port, () => {
    console.log(`Jokes & Tonic Tickets läuft auf ${config.baseUrl}`);
    if (!payments.enabled().length) console.warn('Online-Verkauf geschlossen: STRIPE_SECRET_KEY und STRIPE_WEBHOOK_SECRET fehlen.');
    console.log(`Zahlung: ${config.paymentProviders.join(', ')}${config.stripe.testMode ? ' (Stripe-Testmodus)' : ''} · Mail: ${config.brevo.apiKey ? 'Brevo' : 'nur Datei (data/outbox)'}`);
    if (!config.isProduction) console.log(`Dev-Zugänge: Admin-Passwort "${config.secrets.adminPassword}", Scanner-PIN "${config.secrets.scanPin}"`);
  });
}

module.exports = app;
