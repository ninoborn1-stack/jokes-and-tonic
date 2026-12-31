// Terminverwaltung: Migration, Anlegen, Ändern, Verschieben mit Mail, Absagen mit Stripe-Erstattung, Löschen.
require('./clock');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const Stripe = require('stripe');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jt-events-'));
Object.assign(process.env, {
  JT_NO_ENV_FILE: '1', DATA_DIR: tmp, ADMIN_PASSWORD: 'adminpw', SCAN_PIN: '9999',
  PAYMENT_PROVIDERS: 'stripe', STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_WEBHOOK_SECRET: 'whsec_fake',
});

const config = require('../src/config');
const app = require('../server');
const store = require('../src/store');
const stripe = require('../src/stripe');
const { db } = require('../src/db');

const sessions = new Map();
const refunds = [];
let refundFail = null;
let server; let fake; let base; let admin;

before(async () => {
  fake = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const body = Object.fromEntries(new URLSearchParams(raw));
    const url = req.url.split('?')[0];
    const send = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (req.method === 'POST' && url === '/v1/checkout/sessions') {
      const s = { id: `cs_${sessions.size + 1}`, object: 'checkout.session', status: 'open', payment_status: 'unpaid', payment_intent: null,
        client_reference_id: body.client_reference_id, metadata: { order_id: body['metadata[order_id]'] }, expires_at: Number(body.expires_at) };
      s.url = `https://checkout.stripe.test/${s.id}`;
      sessions.set(s.id, s);
      return send(200, s);
    }
    if (url === '/v1/refunds') {
      if (refundFail && body.payment_intent === refundFail) return send(400, { error: { type: 'invalid_request_error', message: 'abgelehnt' } });
      refunds.push(body.payment_intent);
      return send(200, { id: `re_${refunds.length}`, object: 'refund', status: 'succeeded' });
    }
    const s = sessions.get(url.split('/')[4]);
    if (!s) return send(404, { error: { type: 'invalid_request_error', code: 'resource_missing', message: 'fehlt' } });
    if (url.endsWith('/expire')) s.status = 'expired';
    return send(200, s);
  }).listen(0);
  server = app.listen(0);
  await Promise.all([fake, server].map((s) => s.listening || new Promise((r) => s.once('listening', r))));
  config.stripe.clientOptions = { host: '127.0.0.1', port: fake.address().port, protocol: 'http', maxNetworkRetries: 0 };
  base = `http://127.0.0.1:${server.address().port}`;
  config.baseUrl = base;
  admin = (await post('/api/login/admin', { secret: 'adminpw' })).headers.get('set-cookie').split(';')[0];
});
after(() => { server.close(); fake.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const post = (url, body, headers = {}) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), redirect: 'manual' });
const adminPost = async (url, body) => { const r = await post(url, body, { Cookie: admin }); return { status: r.status, body: await r.json() }; };
const overview = async () => (await (await fetch(`${base}/api/admin/overview`, { headers: { Cookie: admin } })).json()).events;
const publicEvents = async () => (await (await fetch(`${base}/api/events`)).json()).events;
const outbox = (tag) => { const d = path.join(tmp, 'outbox'); return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.includes(`_${tag}_`)).map((f) => fs.readFileSync(path.join(d, f), 'utf8')) : []; };
const decoded = (eml) => Buffer.from(eml.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8');

/** Kauf über Stripe, bezahlt per Webhook. */
async function buy(eventId, items, name = 'Kim Käufer') {
  const r = await post('/api/checkout', { eventId, items, name, email: `${name.split(' ')[0].toLowerCase()}@example.com`, provider: 'stripe', acceptTerms: true });
  assert.equal(r.status, 200, (await r.clone().json()).error);
  const s = [...sessions.values()].at(-1);
  Object.assign(s, { status: 'complete', payment_status: 'paid', payment_intent: `pi_${s.id}` });
  const payload = JSON.stringify({ id: 'evt_1', object: 'event', type: 'checkout.session.completed', data: { object: s } });
  const signature = new Stripe('sk_test_fake').webhooks.generateTestHeaderString({ payload, secret: 'whsec_fake' });
  await fetch(base + stripe.WEBHOOK_PATH, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signature }, body: payload });
  return store.getOrder(s.client_reference_id);
}
const scan = async (code, eventId) => (await post('/api/scan', { code, eventId }, { Cookie: admin })).json();

test('Migration: Termine aus der Config einmalig in der Datenbank, mit Vorgaben', async () => {
  const evs = await overview();
  assert.deepEqual(evs.map((e) => e.date), config.events.map((e) => e.date));
  for (const e of evs) {
    assert.equal(e.venue, 'KamPBar, Kamp 25, 33098 Paderborn');
    assert.equal(e.capacity, 60); assert.equal(e.early_limit, 15); assert.equal(e.reduced_limit, 15);
    assert.equal(e.status, 'on_sale');
  }
  assert.ok(db.prepare(`SELECT value FROM settings WHERE key = 'events_in_db'`).get());
});

test('Migration: alte Datenbank behält Bestellungen, ein zweiter Start ändert nichts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jt-mig-'));
  const env = { ...process.env, DATA_DIR: dir, STRIPE_SECRET_KEY: '', PAYMENT_PROVIDERS: 'mock' };
  const run = (code) => execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', code], { env, cwd: path.join(__dirname, '..'), encoding: 'utf8' });
  // Stand vor dieser Version: events ohne die neuen Spalten, eine bezahlte Bestellung
  run(`const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(${JSON.stringify(path.join(dir, 'tickets.db'))});
    db.exec("CREATE TABLE events (id TEXT PRIMARY KEY, date TEXT NOT NULL, doors TEXT NOT NULL, start TEXT NOT NULL, start_utc TEXT NOT NULL, cancelled INTEGER NOT NULL DEFAULT 0, door_sales INTEGER NOT NULL DEFAULT 0)");
    db.exec("INSERT INTO events VALUES ('2027-05-13','2027-05-13','18:30','19:30','2027-05-13T17:30:00.000Z',0,0)");
    db.exec("INSERT INTO events VALUES ('2027-04-01','2027-04-01','18:30','19:30','2027-04-01T17:30:00.000Z',1,0)");
    db.exec("CREATE TABLE orders (id TEXT PRIMARY KEY, event_id TEXT NOT NULL, name TEXT NOT NULL, email TEXT NOT NULL, status TEXT NOT NULL, total_cents INTEGER NOT NULL, provider TEXT NOT NULL, provider_ref TEXT, note TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, paid_at TEXT, email_sent_at TEXT)");
    db.exec("INSERT INTO orders (id, event_id, name, email, status, total_cents, provider, created_at, expires_at) VALUES ('alt1','2027-05-13','Alt','alt@example.com','paid',2300,'stripe','2026-12-01T10:00:00Z','2026-12-01T10:30:00Z')");`);
  const read = `const { db } = require('./src/db'); console.log(JSON.stringify({ ev: db.prepare('SELECT id, date, status, capacity, early_limit, venue FROM events ORDER BY id').all(), o: db.prepare('SELECT id, event_id, status FROM orders').all() }));`;
  const first = JSON.parse(run(read));
  assert.equal(first.ev.length, 6);
  assert.deepEqual(first.o, [{ id: 'alt1', event_id: '2027-05-13', status: 'paid' }]);
  assert.equal(first.ev.find((e) => e.id === '2027-04-01').status, 'cancelled');
  assert.equal(first.ev.find((e) => e.id === '2027-05-13').capacity, 60);
  // Termin löschen und im Admin geändertes Datum: ein neuer Start darf nichts zurückholen
  run(`const { db } = require('./src/db'); db.prepare("DELETE FROM events WHERE id = '2027-06-03'").run(); db.prepare("UPDATE events SET date = '2027-05-06' WHERE id = '2027-05-13'").run();`);
  const second = JSON.parse(run(read));
  assert.equal(second.ev.length, 5);
  assert.equal(second.ev.find((e) => e.id === '2027-05-13').date, '2027-05-06');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Neuer Termin: Vorgaben, Entwurf unsichtbar, im Verkauf sichtbar, Prüfungen', async () => {
  const d = await (await fetch(`${base}/api/admin/events/new`, { headers: { Cookie: admin } })).json();
  assert.equal(d.capacity, 60); assert.equal(d.venue, 'KamPBar, Kamp 25, 33098 Paderborn'); assert.equal(d.doors, '18:30');
  assert.equal((await post('/api/admin/events', { date: '2027-07-01' })).status, 401);

  let r = await adminPost('/api/admin/events', { date: '2027-07-01', doors: '18:30', start: '19:30', status: 'draft', note: 'Line-up folgt' });
  assert.equal(r.status, 200, r.body.error);
  assert.ok(!(await publicEvents()).some((e) => e.date === '2027-07-01'), 'Entwurf nicht auf der Startseite');
  assert.equal((await post('/api/checkout', { eventId: r.body.id, items: { normal: 1 }, name: 'A B', email: 'a@example.com', provider: 'stripe', acceptTerms: true })).status, 400);

  r = await adminPost(`/api/admin/events/${r.body.id}`, { status: 'on_sale', capacity: 40, early_limit: 5 });
  assert.equal(r.status, 200, r.body.error);
  const ev = (await publicEvents()).find((e) => e.date === '2027-07-01');
  assert.equal(ev.remaining, 40); assert.equal(ev.note, 'Line-up folgt');
  assert.equal(ev.types.find((t) => t.id === 'early').remaining, 5);
  assert.match(ev.types.find((t) => t.id === 'early').note, /Die ersten 5/);

  assert.match((await adminPost('/api/admin/events', { date: '2027-07-01' })).body.error, /schon einen Termin/);
  assert.match((await adminPost('/api/admin/events', { date: '2020-01-01' })).body.error, /Vergangenheit/);
  assert.match((await adminPost('/api/admin/events', { date: '2027-02-30' })).body.error, /gültiges Datum/);
  assert.match((await adminPost('/api/admin/events', { date: '2027-08-05', doors: '20:00', start: '19:30' })).body.error, /Einlass/);
  assert.match((await adminPost('/api/admin/events', { date: '2027-08-05', status: 'cancelled' })).body.error, /Status/);
});

test('Ändern: Kapazität und Kontingente nicht unter Verkauftem, Status steuert den Verkauf', async () => {
  const id = '2027-02-11';
  await buy(id, { early: 2, normal: 3 });
  assert.match((await adminPost(`/api/admin/events/${id}`, { capacity: 4, early_limit: 2, reduced_limit: 0 })).body.error, /nicht unter 5/);
  assert.match((await adminPost(`/api/admin/events/${id}`, { early_limit: 1 })).body.error, /Early Bird/);
  assert.equal((await adminPost(`/api/admin/events/${id}`, { capacity: 50, venue: 'KamPBar, Kamp 25, 33098 Paderborn' })).status, 200);
  assert.equal(store.publicEvent(store.getEvent(id)).remaining, 45);

  await adminPost(`/api/admin/events/${id}`, { status: 'sold_out' });
  let ev = (await publicEvents()).find((e) => e.id === id);
  assert.equal(ev.soldOut, true); assert.equal(ev.salesOpen, false);
  await adminPost(`/api/admin/events/${id}`, { status: 'closed' });
  ev = (await publicEvents()).find((e) => e.id === id);
  assert.equal(ev.salesOpen, false); assert.equal(ev.soldOut, false);
  await adminPost(`/api/admin/events/${id}`, { status: 'on_sale' });
  assert.equal((await publicEvents()).find((e) => e.id === id).salesOpen, true);

  const log = (await overview()).find((e) => e.id === id).changes;
  assert.ok(log.some((c) => c.actor === 'Admin' && /Kapazität: 60 → 50/.test(c.detail) && c.at));
});

test('Verschieben mit verkauften Tickets: Bestätigung, Mail mit neuem Datum, .ics, Erstattungshinweis, QR bleibt gültig', async () => {
  const id = '2027-05-13';
  const a = await buy(id, { normal: 2 }, 'Anna Alpha');
  const b = await buy(id, { reduced: 1 }, 'Ben Beta');
  const before = outbox('verlegung').length;

  let r = await adminPost(`/api/admin/events/${id}`, { date: '2027-05-06' });
  assert.equal(r.status, 409);
  assert.equal(r.body.needsConfirm, 2);
  assert.equal(store.getEvent(id).date, '2027-05-13', 'ohne Bestätigung unverändert');

  r = await adminPost(`/api/admin/events/${id}`, { date: '2027-05-06', confirmMove: 2 });
  assert.equal(r.status, 200, r.body.error);
  assert.deepEqual(r.body.mails, { sent: 2, failed: [] });
  const ev = store.getEvent(id);
  assert.equal(ev.date, '2027-05-06'); assert.equal(ev.start_utc, '2027-05-06T17:30:00.000Z'); assert.equal(ev.ics_seq, 1);

  const mails = outbox('verlegung').slice(before).map(decoded);
  assert.equal(mails.length, 2);
  const m = mails.find((x) => x.includes('Anna Alpha'));
  assert.match(m, /Subject: Neuer Termin: Jokes & Tonic am Donnerstag, 06\.05\.2027/);
  assert.match(m, /vom Donnerstag, 13\.05\.2027 auf Donnerstag, 06\.05\.2027 verlegt/);
  assert.match(m, /bis zum Beginn des neuen Termins \(Donnerstag, 06\.05\.2027, 19:30 Uhr\)/);
  assert.match(m, /trojanski@jokesandtonic\.de/);
  assert.match(m, /AGB Ziffer 9/);
  assert.match(m, /QR-Codes bleiben gültig/);
  assert.match(m, /filename=tickets\.pdf/);
  const ics = Buffer.from(m.split('filename=jokes-and-tonic.ics')[1].split('\n\n')[1].split('\n--')[0].replace(/\s/g, ''), 'base64').toString();
  assert.match(ics, /UID:2027-05-13@jokesandtonic\.de/);
  assert.match(ics, /SEQUENCE:1/);
  assert.match(ics, /DTSTART:20270506T173000Z/);

  // QR-Codes gelten weiter, am neuen Tag
  assert.equal((await scan(a.tickets[0].id, id)).result, 'ok');
  assert.equal((await fetch(`${base}/qr/${b.tickets[0].id}.png`)).status, 200);
  assert.ok((await publicEvents()).some((e) => e.id === id && e.date === '2027-05-06'));

  // Nur Uhrzeit ändern ohne Bestellungen: keine Bestätigung nötig
  assert.equal((await adminPost('/api/admin/events/2027-03-04', { start: '20:00', doors: '19:00' })).status, 200);
  assert.match((await adminPost(`/api/admin/events/${id}`, { date: '2027-01-07', confirmMove: 2 })).body.error, /schon einen Termin/);
});

test('Absagen: Bestätigung, Stripe-Erstattung, Absage-Mail, QR ungültig, kein Verkauf, Wiederholung nach Fehler', async () => {
  const id = '2027-06-03';
  const a = await buy(id, { normal: 1 }, 'Cara Ceta');
  const b = await buy(id, { normal: 1 }, 'Dan Delta');
  const guest = store.createGuestTickets({ eventId: id, name: 'Gast Gamma', email: 'gast@example.com', qty: 1 });
  refundFail = b.provider_ref;

  let r = await adminPost(`/api/admin/events/${id}/cancel`, { confirm: -1 });
  assert.equal(r.status, 409); assert.equal(r.body.needsConfirm, 3);
  assert.equal(store.getEvent(id).status, 'on_sale');

  r = await adminPost(`/api/admin/events/${id}/cancel`, { confirm: 3 });
  assert.equal(r.status, 200, r.body.error);
  assert.equal(r.body.refunded, 1); assert.equal(r.body.voided, 1); assert.equal(r.body.failed.length, 1); assert.equal(r.body.mailed, 2);
  assert.equal(store.getEvent(id).status, 'cancelled');
  assert.deepEqual(refunds.slice(-1), [a.provider_ref]);
  assert.equal(store.getOrder(a.id).status, 'refunded');
  assert.equal(store.getOrder(guest.id).status, 'refunded');
  assert.equal(store.getOrder(b.id).status, 'paid', 'fehlgeschlagene Erstattung: Bestellung bleibt bezahlt');

  const cancelMail = decoded(outbox('absage').find((x) => decoded(x).includes('Cara Ceta')));
  assert.match(cancelMail, /Subject: Abgesagt: Jokes & Tonic am Donnerstag, 03\.06\.2027/);
  assert.match(cancelMail, /erstatten wir dir automatisch über Stripe/);
  assert.match(cancelMail, /QR-Codes für diesen Termin sind damit ungültig/);
  assert.ok(!decoded(outbox('absage').find((x) => decoded(x).includes('Gast Gamma'))).includes('Stripe'), 'Gast: kein Geld-Hinweis');

  assert.equal((await scan(a.tickets[0].id)).result, 'cancelled');
  assert.equal((await scan(b.tickets[0].id)).result, 'cancelled');
  assert.equal((await fetch(`${base}/qr/${a.tickets[0].id}.png`)).status, 404);
  const pub = (await publicEvents()).find((e) => e.id === id);
  assert.equal(pub.cancelled, true); assert.equal(pub.salesOpen, false);
  assert.equal((await post('/api/checkout', { eventId: id, items: { normal: 1 }, name: 'A B', email: 'a@example.com', provider: 'stripe', acceptTerms: true })).status, 400);
  assert.match((await adminPost(`/api/admin/events/${id}`, { note: 'x' })).body.error, /abgesagt/);

  // Zweiter Durchlauf: nur die offene Erstattung, keine doppelten Mails
  refundFail = null;
  const mailsBefore = outbox('absage').length;
  r = await adminPost(`/api/admin/events/${id}/cancel`, { confirm: 1 });
  assert.equal(r.body.refunded, 1); assert.equal(r.body.mailed, 1);
  assert.equal(outbox('absage').length, mailsBefore + 1);
  assert.equal(store.getOrder(b.id).status, 'refunded');
  assert.ok((await overview()).find((e) => e.id === id).changes.some((c) => c.action === 'cancelled' && /Absage erneut ausgeführt/.test(c.detail)));
});

test('Löschen nur ohne Bestellungen, Scanner zeigt keine Entwürfe und Absagen', async () => {
  assert.match((await adminPost('/api/admin/events/2027-05-13/delete', {})).body.error, /Bestellungen/);
  const r = await adminPost('/api/admin/events', { date: '2027-09-02', status: 'draft' });
  const scanEvents = (await (await fetch(`${base}/api/scan/events`, { headers: { Cookie: admin } })).json()).events;
  assert.ok(!scanEvents.some((e) => e.id === r.body.id || e.id === '2027-06-03'));
  assert.equal((await adminPost(`/api/admin/events/${r.body.id}/delete`, {})).status, 200);
  assert.equal(store.getEvent(r.body.id), undefined);
  assert.ok(db.prepare(`SELECT 1 FROM event_changes WHERE event_id = ? AND action = 'deleted'`).get(r.body.id), 'Löschung steht im Protokoll');
});
