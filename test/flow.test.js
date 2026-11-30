// End-to-end-Tests gegen eine frische Datenbank in einem Temp-Ordner.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jt-test-'));
process.env.DATA_DIR = tmp;
process.env.ADMIN_PASSWORD = 'adminpw';
process.env.SCAN_PIN = '9999';
process.env.PORT = '0';

const app = require('../server');
const store = require('../src/store');
const { db } = require('../src/db');
const config = require('../src/config');

let server; let base;
before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  config.baseUrl = base;
});
after(() => { server.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const EV = '2027-01-07';
const post = (url, body, headers = {}) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), redirect: 'manual' });
const buyer = { eventId: EV, name: 'Test Person', email: 'test@example.com', provider: 'mock', acceptTerms: true };

test('erste Termine sind die ersten Donnerstage 2027', () => {
  assert.deepEqual(config.events.slice(0, 4).map((e) => e.date), ['2027-01-07', '2027-02-04', '2027-03-04', '2027-04-01']);
  const ev = store.getEvent(EV);
  assert.equal(ev.start_utc, '2027-01-07T18:30:00.000Z'); // 19:30 MEZ
  assert.equal(store.getEvent('2027-06-03').start_utc, '2027-06-03T17:30:00.000Z'); // 19:30 MESZ
});

test('Startseite liefert Termine mit 60 freien Plätzen', async () => {
  const d = await (await fetch(`${base}/api/events`)).json();
  assert.equal(d.events[0].id, EV);
  assert.equal(d.events[0].remaining, 60);
  assert.equal(d.events[0].types.find((t) => t.id === 'early').remaining, 15);
});

test('Kauf: Checkout → Testzahlung → Tickets + Mail', async () => {
  const r = await post('/api/checkout', { ...buyer, items: { normal: 2, reduced: 1 } });
  assert.equal(r.status, 200);
  const { redirect } = await r.json();
  const orderId = redirect.split('/').pop();

  let o = await (await fetch(`${base}/api/order/${orderId}`)).json();
  assert.equal(o.status, 'pending');
  assert.equal(o.tickets[0].id, undefined, 'keine Ticket-Codes vor Zahlung');

  const c = await fetch(`${base}/pay/mock/${orderId}/confirm`, { method: 'POST', redirect: 'manual' });
  assert.equal(c.status, 303);
  o = await (await fetch(`${base}/api/order/${orderId}`)).json();
  assert.equal(o.status, 'paid');
  assert.equal(o.tickets.length, 3);
  assert.equal(o.total, 2 * 1999 + 1699);
  assert.ok(o.emailSent);
  const outbox = fs.readdirSync(path.join(tmp, 'outbox'));
  assert.equal(outbox.length, 1);
  const eml = fs.readFileSync(path.join(tmp, 'outbox', outbox[0]), 'utf8');
  assert.match(eml, /To: test@example.com/);
  assert.match(eml, /Content-Type: image\/png/);

  const png = await fetch(`${base}${o.tickets[0].qr}`);
  assert.equal(png.headers.get('content-type'), 'image/png');

  // doppelte Bestätigung ändert nichts und schickt keine zweite Mail
  await fetch(`${base}/pay/mock/${orderId}/confirm`, { method: 'POST', redirect: 'manual' });
  assert.equal(fs.readdirSync(path.join(tmp, 'outbox')).length, 1);
});

test('Validierung: AGB, E-Mail, Menge', async () => {
  assert.equal((await post('/api/checkout', { ...buyer, acceptTerms: false, items: { normal: 1 } })).status, 400);
  assert.equal((await post('/api/checkout', { ...buyer, email: 'kaputt', items: { normal: 1 } })).status, 400);
  assert.equal((await post('/api/checkout', { ...buyer, items: { normal: 11 } })).status, 400);
  assert.equal((await post('/api/checkout', { ...buyer, items: { normal: 0 } })).status, 400);
  assert.equal((await post('/api/checkout', { ...buyer, items: { vip: 1 } })).status, 400);
  assert.equal((await post('/api/checkout', { ...buyer, items: { normal: 1.5 } })).status, 400);
});

test('Early Bird ist auf 15 begrenzt', () => {
  const ev2 = '2027-02-04';
  const a = store.createOrder({ ...buyer, eventId: ev2, items: { early: 10 } });
  store.markPaid(a.id);
  store.createOrder({ ...buyer, eventId: ev2, items: { early: 5 } }); // reserviert, nicht bezahlt
  assert.throws(() => store.createOrder({ ...buyer, eventId: ev2, items: { early: 1 } }), /Early Bird ist vergriffen/);
  const pub = store.publicEvent(store.getEvent(ev2));
  assert.equal(pub.types.find((t) => t.id === 'early').remaining, 0);
  assert.equal(pub.remaining, 45);
});

test('Ermäßigt ist auf 15 begrenzt', () => {
  const ev = '2027-05-06';
  store.markPaid(store.createOrder({ ...buyer, eventId: ev, items: { reduced: 10 } }).id);
  assert.throws(() => store.createOrder({ ...buyer, eventId: ev, items: { reduced: 6 } }), /Ermäßigt: nur noch 5 verfügbar/);
  store.createOrder({ ...buyer, eventId: ev, items: { reduced: 5, early: 2 } });
  assert.equal(store.publicEvent(store.getEvent(ev)).types.find((t) => t.id === 'reduced').remaining, 0);
});

test('Kapazität: nie mehr als 60, Reservierungen verfallen', () => {
  const ev3 = '2027-03-04';
  for (let i = 0; i < 5; i++) store.markPaid(store.createOrder({ ...buyer, eventId: ev3, items: { normal: 10 } }).id);
  const pending = store.createOrder({ ...buyer, eventId: ev3, items: { normal: 8 } });
  assert.throws(() => store.createOrder({ ...buyer, eventId: ev3, items: { normal: 3 } }), /nur noch 2 Plätze/);
  // Reservierung künstlich ablaufen lassen
  db.prepare(`UPDATE orders SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?`).run(pending.id);
  store.expireStale();
  assert.equal(store.publicEvent(store.getEvent(ev3)).remaining, 10);
  // Abendkasse zählt mit
  for (let i = 0; i < 10; i++) store.adjustDoorSales(ev3, 1);
  const pub = store.publicEvent(store.getEvent(ev3));
  assert.equal(pub.soldOut, true);
  assert.throws(() => store.adjustDoorSales(ev3, 1), /Ausverkauft/);
  assert.throws(() => store.createOrder({ ...buyer, eventId: ev3, items: { normal: 1 } }), /ausverkauft/i);
});

test('Späte Zahlung nach Ablauf bei vollem Abend wird als ÜBERBUCHT markiert', () => {
  const ev = '2027-04-01';
  const late = store.createOrder({ ...buyer, eventId: ev, items: { normal: 5 } });
  db.prepare(`UPDATE orders SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?`).run(late.id);
  store.expireStale();
  for (let i = 0; i < 6; i++) store.markPaid(store.createOrder({ ...buyer, eventId: ev, items: { normal: 10 } }).id);
  const { order } = store.markPaid(late.id);
  assert.equal(order.status, 'paid');
  assert.match(order.note, /ÜBERBUCHT/);
});

test('Scanner: Login nötig, Einlass einmalig, falscher Tag, Undo', async () => {
  assert.equal((await post('/api/scan', { code: 'x' })).status, 401);
  assert.equal((await post('/api/login/scan', { secret: 'falsch' })).status, 401);
  const login = await post('/api/login/scan', { secret: '9999' });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const scan = async (code, eventId = EV) => (await post('/api/scan', { code, eventId }, { Cookie: cookie })).json();

  const o = store.createOrder({ ...buyer, items: { reduced: 1 } });
  store.markPaid(o.id);
  const code = `JT1:${o.tickets[0].id}`;

  let r = await scan(code);
  assert.equal(r.result, 'ok');
  assert.equal(r.ticket.type, 'reduced');
  r = await scan(code);
  assert.equal(r.result, 'used');
  assert.ok(r.checkedInAt);

  await post('/api/scan/undo', { ticketId: o.tickets[0].id }, { Cookie: cookie });
  assert.equal((await scan(code)).result, 'ok');

  assert.equal((await scan(code, '2027-02-04')).result, 'wrong_event');
  assert.equal((await scan('JT1:AAAAAAAAAAAAAAAA')).result, 'invalid');
  assert.equal((await scan('irgendwas')).result, 'invalid');

  const unpaid = store.createOrder({ ...buyer, items: { normal: 1 } });
  assert.equal((await scan(`JT1:${unpaid.tickets[0].id}`)).result, 'invalid');

  // Scanner-Session darf nicht ins Admin
  assert.equal((await fetch(`${base}/api/admin/overview`, { headers: { Cookie: cookie } })).status, 401);
});

test('Admin: Übersicht, Gästeliste, CSV, gefälschtes Cookie', async () => {
  assert.equal((await fetch(`${base}/api/admin/overview`, { headers: { Cookie: 'jt_admin=admin.99999999999999.fake' } })).status, 401);
  const login = await post('/api/login/admin', { secret: 'adminpw' });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const ov = await (await fetch(`${base}/api/admin/overview`, { headers: { Cookie: cookie } })).json();
  assert.ok(ov.events.find((e) => e.id === EV).sold >= 3);

  const g = await post('/api/admin/guest', { eventId: EV, name: 'Comedian +1', qty: 2 }, { Cookie: cookie });
  assert.equal(g.status, 200);
  const csv = await (await fetch(`${base}/api/admin/orders/${EV}.csv`, { headers: { Cookie: cookie } })).text();
  assert.match(csv, /Comedian \+1/);
  assert.match(csv, /Test Person/);
});

test('Login-Bremse nach 5 Fehlversuchen', async () => {
  for (let i = 0; i < 5; i++) await post('/api/login/admin', { secret: 'nope' });
  assert.equal((await post('/api/login/admin', { secret: 'adminpw' })).status, 429);
});

test('Belege: Steuernummer und USt-Platzhalter', () => {
  const { taxNote, organizerLine } = require('../src/format');
  const config = require('../src/config');
  assert.match(organizerLine(), /Steuernummer 31\/564\/03441/);
  const before = config.kleinunternehmer;
  config.kleinunternehmer = null; assert.match(taxNote(1999), /PLATZHALTER Umsatzsteuer/);
  config.kleinunternehmer = true; assert.match(taxNote(1999), /§ 19 UStG/);
  config.kleinunternehmer = false; assert.match(taxNote(10700), /7 % USt\. enthalten \(7,00/);
  config.kleinunternehmer = before;
});
