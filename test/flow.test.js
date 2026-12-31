// End-to-end-Tests gegen eine frische Datenbank in einem Temp-Ordner.
require('./clock');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jt-test-'));
process.env.DATA_DIR = tmp;
process.env.JT_NO_ENV_FILE = '1';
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

test('Termine 2027: sechs Donnerstage, je 60 Plätze', () => {
  assert.deepEqual(config.events.map((e) => e.date), ['2027-01-07', '2027-02-11', '2027-03-04', '2027-04-01', '2027-05-13', '2027-06-03']);
  for (const e of config.events) {
    assert.equal(new Date(`${e.date}T12:00:00Z`).getUTCDay(), 4, `${e.date} ist ein Donnerstag`);
    assert.equal(e.doors, '18:30'); assert.equal(e.start, '19:30');
  }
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
  assert.equal(o.total, 2 * 2300 + 1999);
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
  const ev2 = '2027-02-11';
  const a = store.createOrder({ ...buyer, eventId: ev2, items: { early: 10 } });
  store.markPaid(a.id);
  store.createOrder({ ...buyer, eventId: ev2, items: { early: 5 } }); // reserviert, nicht bezahlt
  assert.throws(() => store.createOrder({ ...buyer, eventId: ev2, items: { early: 1 } }), /Early Bird ist vergriffen/);
  const pub = store.publicEvent(store.getEvent(ev2));
  assert.equal(pub.types.find((t) => t.id === 'early').remaining, 0);
  assert.equal(pub.remaining, 45);
});

test('Ermäßigt ist auf 15 begrenzt', () => {
  const ev = '2027-05-13';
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

  assert.equal((await scan(code, '2027-02-11')).result, 'wrong_event');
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

test('Preise aus der Config: Early Bird 16,99, Ermäßigt 19,99, Normal 23,00, Rudel 80,00, Abendkasse 25 (final)', async () => {
  const d = await (await fetch(`${base}/api/events`)).json();
  const price = Object.fromEntries(d.events[0].types.map((t) => [t.id, t.price]));
  assert.deepEqual(price, { early: 1699, reduced: 1999, normal: 2300, group: 8000 });
  const group = d.events[0].types.find((t) => t.id === 'group');
  assert.equal(group.seats, 4);
  assert.equal(group.icon, 'users');
  assert.equal(group.note, '4 Tickets für 80 €, ihr spart 12 €');
  assert.equal(d.boxOffice.price, 2500);
  assert.equal(d.boxOffice.final, true);
  assert.equal(d.discount.percent, 20);
  assert.equal(d.events.length, 6);
});

test('Kontingente gelten pro Termin', () => {
  const a = '2027-06-03';
  for (const items of [{ early: 10 }, { early: 5, reduced: 5 }, { reduced: 10 }]) store.markPaid(store.createOrder({ ...buyer, eventId: a, items }).id);
  const pa = store.publicEvent(store.getEvent(a));
  assert.equal(pa.types.find((t) => t.id === 'early').remaining, 0);
  assert.equal(pa.types.find((t) => t.id === 'reduced').remaining, 0);
  assert.equal(pa.remaining, 30);
  // anderer Termin bleibt unberührt: dort ist noch kein Early Bird verkauft
  assert.equal(store.publicEvent(store.getEvent(EV)).types.find((t) => t.id === 'early').remaining, 15);
});

test('USt: inkl. 7 % aus dem Bruttobetrag', () => {
  const { taxNote, vatCents, organizerLine } = require('../src/format');
  assert.equal(config.kleinunternehmer, false);
  assert.equal(config.vatRate, 7);
  assert.match(organizerLine(), /Steuernummer 31\/564\/03441/);
  assert.equal(vatCents(10700), 700);
  assert.equal(vatCents(2300), 150); // 23,00 € enthält 1,50 € USt.
  assert.equal(vatCents(1699), 111);
  assert.equal(taxNote(4600), 'Gesamtbetrag inkl. 7 % USt.: 3,01\u00a0€');
  assert.doesNotMatch(taxNote(1999), /PLATZHALTER/);
});

test('Newsletter: Double-Opt-in → persönlicher 20 %-Code per Mail', async () => {
  const before = fs.readdirSync(path.join(tmp, 'outbox')).length;
  assert.equal((await post('/api/newsletter', { email: 'fan@example.com', consent: false })).status, 400);
  const r = await post('/api/newsletter', { email: 'Fan@Example.com', consent: true });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).demo, true);
  const optin = fs.readdirSync(path.join(tmp, 'outbox')).filter((f) => f.includes('newsletter-optin'));
  assert.equal(optin.length, 1);
  const link = fs.readFileSync(path.join(tmp, 'outbox', optin[0]), 'utf8').replace(/=\r?\n/g, '').match(/\/newsletter\/bestaetigt\/([A-Za-z0-9_-]+)/);
  assert.ok(link, 'Bestätigungslink in der Mail');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM discount_codes').get().n, 0, 'vor der Bestätigung noch kein Code');

  const page = await (await fetch(`${base}/newsletter/bestaetigt/${link[1]}`)).text();
  const code = db.prepare(`SELECT * FROM discount_codes WHERE email = 'fan@example.com'`).get();
  assert.match(code.code, /^JT-[A-Z2-9]{6}$/);
  assert.equal(code.percent, 20);
  assert.ok(code.sent_at);
  assert.match(page, new RegExp(code.code));
  // nochmal klicken oder neu anmelden: kein zweiter Code
  await fetch(`${base}/newsletter/bestaetigt/${link[1]}`);
  const again = store.confirmSignup(store.createSignup('fan@example.com').token);
  assert.equal(again.code.code, code.code);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM discount_codes').get().n, 1);
  assert.equal(fs.readdirSync(path.join(tmp, 'outbox')).filter((f) => f.includes('rabattcode')).length, 1);
  assert.ok(fs.readdirSync(path.join(tmp, 'outbox')).length > before);
  assert.equal((await fetch(`${base}/newsletter/bestaetigt/gibtsnicht`)).status, 404);
});

test('Rabattcode: 20 % auf Normal/Ermäßigt, nicht mit Early Bird, einmal einlösbar', async () => {
  const { code } = store.confirmSignup(store.createSignup('rabatt@example.com').token).code;
  const ev = EV;
  // Vorschau im Checkout
  let r = await post('/api/discount/check', { code: code.toLowerCase(), items: { normal: 1, reduced: 1 } });
  assert.equal(r.status, 200);
  let d = await r.json();
  assert.equal(d.discountCents, 460 + 400); // 20 % von 23,00 und 19,99
  assert.equal(d.total, 2300 + 1999 - 860);
  // nicht mit Early Bird kombinierbar
  r = await post('/api/discount/check', { code, items: { normal: 1, early: 1 } });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /Early-Bird/);
  assert.throws(() => store.createOrder({ ...buyer, eventId: ev, items: { early: 1 }, discountCode: code }), /Early-Bird/);
  // falscher Code
  assert.equal((await post('/api/discount/check', { code: 'JT-XXXXXX', items: { normal: 1 } })).status, 400);

  // Bestellung mit Code: Preise pro Ticket gespeichert, Code reserviert
  const o = store.createOrder({ ...buyer, eventId: ev, items: { normal: 2 }, discountCode: ` ${code} ` });
  assert.equal(o.total_cents, 2 * 1840);
  assert.equal(o.discount_cents, 920);
  assert.deepEqual(o.tickets.map((t) => t.price_cents), [1840, 1840]);
  assert.throws(() => store.createOrder({ ...buyer, eventId: ev, items: { normal: 1 }, discountCode: code }), /offenen Bestellung/);
  store.markPaid(o.id);
  assert.ok(db.prepare('SELECT used_at FROM discount_codes WHERE code = ?').get(code).used_at);
  assert.throws(() => store.createOrder({ ...buyer, eventId: ev, items: { normal: 1 }, discountCode: code }), /schon eingelöst/);

  // abgelaufene Reservierung gibt den Code wieder frei
  const c2 = store.confirmSignup(store.createSignup('rabatt2@example.com').token).code.code;
  const p = store.createOrder({ ...buyer, eventId: ev, items: { reduced: 1 }, discountCode: c2 });
  db.prepare(`UPDATE orders SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?`).run(p.id);
  store.expireStale();
  const p2 = store.createOrder({ ...buyer, eventId: ev, items: { reduced: 1 }, discountCode: c2 });
  assert.equal(p2.total_cents, 1599);
});

test('Rabatt-Regeln sind in der Config änderbar', () => {
  const dc = config.newsletterDiscount;
  const saved = { ...dc };
  try {
    const code = store.confirmSignup(store.createSignup('regeln@example.com').token).code.code;
    dc.maxTicketsPerCode = 1;
    let p = store.priceOrder([{ type: 'normal', qty: 3 }], code);
    assert.equal(p.discountCents, 460);
    dc.maxTicketsPerCode = null; dc.notCombinableWith = ['group'];
    p = store.priceOrder([{ type: 'normal', qty: 1 }, { type: 'early', qty: 1 }], code);
    assert.equal(p.discountCents, 460); // Early Bird selbst bleibt unrabattiert
    dc.appliesTo = ['normal'];
    assert.throws(() => store.priceOrder([{ type: 'reduced', qty: 1 }], code), /gilt nur für Normal/);
  } finally { Object.assign(dc, saved); }
});

test('Newsletter-Rabatt gilt für max. 2 Tickets, die teuersten zuerst', () => {
  const code = store.confirmSignup(store.createSignup('zwei@example.com').token).code.code;
  let p = store.priceOrder([{ type: 'normal', qty: 3 }], code);
  assert.equal(p.discountCents, 2 * 460);
  assert.equal(p.total, 3 * 2300 - 920);
  assert.deepEqual(p.applied.map((a) => [a.type, a.count]), [['normal', 2]]);
  assert.deepEqual(p.tickets.map((t) => t.price), [1840, 1840, 2300]);
  p = store.priceOrder([{ type: 'reduced', qty: 2 }, { type: 'normal', qty: 1 }], code);
  assert.equal(p.discountCents, 460 + 400); // Normal + ein Ermäßigt, das zweite Ermäßigt voll
  assert.deepEqual(p.applied.map((a) => [a.type, a.count]).sort(), [['normal', 1], ['reduced', 1]]);
});

test('Rudelticket: 80 € für 4, belegt 4 Plätze, 4 QR-Codes, USt korrekt', async () => {
  const { orderLines, ticketLabels, taxNote } = require('../src/format');
  const mailer = require('../src/mailer');
  const ev = '2027-06-03'; // nach dem Kontingent-Test sind hier noch 30 Plätze frei
  const before = store.publicEvent(store.getEvent(ev));
  assert.equal(before.remaining, 30);
  assert.equal(before.types.find((t) => t.id === 'group').remaining, 7); // 30 Plätze → 7 Rudeltickets

  const o = store.createOrder({ ...buyer, eventId: ev, items: { group: 2 } });
  assert.equal(o.total_cents, 16000);
  assert.equal(o.tickets.length, 8);
  assert.deepEqual(o.tickets.map((t) => t.price_cents), Array(8).fill(2000));
  store.markPaid(o.id);
  const paid = store.getOrder(o.id);
  assert.equal(new Set(paid.tickets.map((t) => t.id)).size, 8); // jede Person eigener QR-Code
  assert.equal(store.publicEvent(store.getEvent(ev)).remaining, 22);

  // Beleg: als Paket gezählt, USt aus 80 €
  assert.deepEqual(orderLines(paid.tickets).map((l) => [l.qty, l.label, l.cents]), [[2, 'Rudelticket (4 Personen)', 16000]]);
  assert.equal(ticketLabels(paid.tickets)[3], 'Rudelticket · Person 4 von 4');
  assert.equal(taxNote(8000), 'Gesamtbetrag inkl. 7 % USt.: 5,23 €');
  const html = mailer.ticketMailHtml(paid);
  assert.match(html, /2 × Rudelticket \(4 Personen\): 160,00/);
  assert.match(html, /inkl\. 7 % USt\.: 10,47/);
  assert.equal((html.match(/cid:qr-/g) || []).length, 8);
  const api = await (await fetch(`${base}/api/order/${o.id}`)).json();
  assert.equal(api.tickets.length, 8);
  assert.equal(api.lines[0].qty, 2);

  // max. 10 Plätze pro Bestellung: 3 Rudeltickets = 12 Plätze
  assert.throws(() => store.createOrder({ ...buyer, eventId: ev, items: { group: 3 } }), /Maximal 10 Plätze/);
});

test('Rudelticket ist ausverkauft, wenn weniger als 4 Plätze frei sind', () => {
  const ev = '2027-06-03'; // 22 frei
  store.markPaid(store.createOrder({ ...buyer, eventId: ev, items: { normal: 10 } }).id);
  store.markPaid(store.createOrder({ ...buyer, eventId: ev, items: { normal: 8 } }).id);
  let pe = store.publicEvent(store.getEvent(ev));
  assert.equal(pe.remaining, 4);
  assert.equal(pe.types.find((t) => t.id === 'group').remaining, 1);
  store.markPaid(store.createOrder({ ...buyer, eventId: ev, items: { normal: 1 } }).id);
  pe = store.publicEvent(store.getEvent(ev));
  assert.equal(pe.remaining, 3);
  assert.equal(pe.types.find((t) => t.id === 'group').remaining, 0);
  assert.equal(pe.types.find((t) => t.id === 'normal').remaining, 3);
  assert.equal(pe.soldOut, false);
  assert.throws(() => store.createOrder({ ...buyer, eventId: ev, items: { group: 1 } }), /nur, solange noch 4 Plätze frei/);
});

test('Rudelticket ist nicht mit dem Rabattcode kombinierbar', async () => {
  const code = store.confirmSignup(store.createSignup('rudel@example.com').token).code.code;
  assert.throws(() => store.priceOrder([{ type: 'group', qty: 1 }], code), /nicht mit dem Rudelticket/);
  assert.throws(() => store.priceOrder([{ type: 'group', qty: 1 }, { type: 'normal', qty: 1 }], code), /nicht mit dem Rudelticket/);
  const r = await post('/api/discount/check', { code, items: { group: 1 } });
  assert.equal(r.status, 400);
  assert.throws(() => store.createOrder({ ...buyer, eventId: '2027-02-11', items: { group: 1 }, discountCode: code }), /Rudelticket/);
  assert.equal(db.prepare('SELECT used_at FROM discount_codes WHERE code = ?').get(code).used_at, null);
});
