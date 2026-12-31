// Gutschein-Pakete: Migration alter Datenbanken, Admin, Einlösen über Stripe, Freikarten ohne Stripe, Freigabe nach Abbruch und Erstattung.
require('./clock');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { DatabaseSync } = require('node:sqlite');
const Stripe = require('stripe');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jt-voucher-'));
Object.assign(process.env, {
  JT_NO_ENV_FILE: '1', DATA_DIR: tmp, ADMIN_PASSWORD: 'adminpw', SCAN_PIN: '9999',
  PAYMENT_PROVIDERS: 'stripe', STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_WEBHOOK_SECRET: 'whsec_fake',
});

// Datenbank im alten Stand, bevor der Server sie zum ersten Mal öffnet
const OLD_CODES = [
  ['JT-ALTAAA', 'offen@example.com', 20, '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:01.000Z', null, null],
  ['JT-ALTBBB', 'benutzt@example.com', 20, '2026-12-02T10:00:00.000Z', null, 'alte-bestellung', '2026-12-03T10:00:00.000Z'],
];
{
  const old = new DatabaseSync(path.join(tmp, 'tickets-test.db'));
  old.exec(`CREATE TABLE discount_codes (code TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, percent INTEGER NOT NULL,
    created_at TEXT NOT NULL, sent_at TEXT, used_order_id TEXT, used_at TEXT)`);
  const ins = old.prepare('INSERT INTO discount_codes VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const c of OLD_CODES) ins.run(...c);
  old.close();
}

const config = require('../src/config');
const app = require('../server');
const store = require('../src/store');
const stripe = require('../src/stripe');
const events = require('../src/events');
const vouchers = require('../src/vouchers');
const mailer = require('../src/mailer');
const { ticketsPdf } = require('../src/pdf');
const { db } = require('../src/db');

const berlin = (days) => new Date(Date.now() + days * 864e5).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
const newEvent = (days, extra) => events.createEvent({ date: berlin(days), status: 'on_sale', ...extra }).id;
const EV = newEvent(400);
const EV2 = newEvent(401);

const sessions = new Map();
const calls = [];
let server; let fake; let base; let cookie;
before(async () => {
  fake = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const body = Object.fromEntries(new URLSearchParams(raw));
    const url = req.url.split('?')[0];
    calls.push({ path: url, body });
    const send = (data) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (req.method === 'POST' && url === '/v1/checkout/sessions') {
      const s = { id: `cs_${sessions.size + 1}`, object: 'checkout.session', status: 'open', payment_status: 'unpaid', payment_intent: null,
        client_reference_id: body.client_reference_id, metadata: {}, expires_at: Number(body.expires_at) };
      s.url = `https://checkout.stripe.test/${s.id}`;
      sessions.set(s.id, s);
      return send(s);
    }
    if (url === '/v1/refunds') return send({ id: 're_1', object: 'refund', status: 'succeeded' });
    const s = sessions.get(url.split('/')[4]);
    if (url.endsWith('/expire')) s.status = 'expired';
    return send(s);
  }).listen(0);
  server = app.listen(0);
  await Promise.all([fake, server].map((s) => s.listening || new Promise((r) => s.once('listening', r))));
  config.stripe.clientOptions = { host: '127.0.0.1', port: fake.address().port, protocol: 'http', maxNetworkRetries: 0 };
  base = `http://127.0.0.1:${server.address().port}`;
  config.baseUrl = base;
  cookie = (await post('/api/login/admin', { secret: 'adminpw' })).headers.get('set-cookie').split(';')[0];
});
after(() => { server.close(); fake.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const post = (url, body, headers = {}) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), redirect: 'manual' });
const admin = async (url, body) => {
  const r = body ? await post(url, body, { Cookie: cookie }) : await fetch(base + url, { headers: { Cookie: cookie } });
  return { status: r.status, body: await r.json() };
};
const RULES = { name: 'Test', count: 10, kind: 'percent', value: 50, valid_from: berlin(-1), valid_until: berlin(30) };
const batch = (extra) => vouchers.createBatch({ ...RULES, ...extra });
const code = (extra) => batch(extra).codes[0].code;
const buyer = { eventId: EV, name: 'Test Person', email: 'test@example.com', provider: 'stripe', acceptTerms: true };
const buy = (items, discountCode, extra) => store.createOrder({ ...buyer, items, discountCode, ...extra });
const usedAt = (c) => db.prepare('SELECT used_at FROM discount_codes WHERE code = ?').get(c).used_at;
const free = (ev = EV) => store.publicEvent(store.getEvent(ev)).remaining;
const sessionCount = () => calls.filter((c) => c.path === '/v1/checkout/sessions').length;
const mails = () => (fs.existsSync(path.join(tmp, 'outbox')) ? fs.readdirSync(path.join(tmp, 'outbox')).filter((f) => f.includes('_tickets_')).length : 0);
const checkout = async (body) => { const r = await post('/api/checkout', { ...buyer, ...body }); return { status: r.status, body: await r.json() }; };
const lastSession = () => [...sessions.values()].at(-1);
function webhook(type, object) {
  const payload = JSON.stringify({ id: 'evt_1', object: 'event', type, data: { object } });
  const signature = new Stripe('sk_test_fake').webhooks.generateTestHeaderString({ payload, secret: 'whsec_fake' });
  return fetch(base + stripe.WEBHOOK_PATH, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signature }, body: payload });
}
const paidEvent = (s) => webhook('checkout.session.completed', Object.assign(s, { status: 'complete', payment_status: 'paid', payment_intent: `pi_${s.id}` }));

test('Migration: alte Newsletter-Codes bleiben unverändert und gültig, vorher gibt es ein Backup', () => {
  const rows = db.prepare('SELECT * FROM discount_codes WHERE batch_id IS NULL ORDER BY code').all();
  assert.deepEqual(rows.map((r) => [r.code, r.email, r.percent, r.created_at, r.sent_at, r.used_order_id, r.used_at]), OLD_CODES);
  assert.equal(store.priceOrder([{ type: 'normal', qty: 3 }], 'JT-ALTAAA').discountCents, 920);
  assert.throws(() => store.priceOrder([{ type: 'normal', qty: 1 }], 'JT-ALTBBB'), /schon eingelöst/);
  assert.equal(store.confirmSignup(store.createSignup('offen@example.com').token).code.code, 'JT-ALTAAA');

  const files = fs.readdirSync(path.join(tmp, 'backups'));
  assert.equal(files.length, 1);
  const copy = new DatabaseSync(path.join(tmp, 'backups', files[0]), { readOnly: true });
  assert.equal(copy.prepare('SELECT COUNT(*) n FROM discount_codes').get().n, 2);
  assert.ok(!copy.prepare('PRAGMA table_info(discount_codes)').all().some((c) => c.name === 'batch_id'));
  copy.close();
});

test('Paket: 10, 25, 50 oder 100 eindeutige, gut lesbare Codes mit optionalem Präfix', () => {
  const all = new Set();
  for (const count of [10, 25, 50, 100]) {
    const b = batch({ count, prefix: count === 10 ? '' : ' jt- ' });
    assert.equal(b.total, count);
    for (const c of b.codes) {
      assert.match(c.code, count === 10 ? /^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/ : /^JT-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
      all.add(c.code);
    }
  }
  assert.equal(all.size, 185);
});

test('Paket: Vorgaben und Prüfung der Eingaben', () => {
  const b = batch();
  assert.equal(b.maxTickets, 2);
  assert.deepEqual(b.types, ['Normal', 'Ermäßigt']);
  assert.equal(b.events, null);
  for (const [bad, msg] of [
    [{ name: ' ' }, /Namen/], [{ count: 11 }, /Anzahl/], [{ kind: 'x' }, /Prozent oder/], [{ value: 0 }, /1 bis 100/], [{ value: 101 }, /1 bis 100/], [{ value: 12.5 }, /1 bis 100/],
    [{ kind: 'amount', value: '0' }, /Betrag/], [{ kind: 'amount', value: '-5' }, /Betrag/], [{ kind: 'amount', value: 'abc' }, /Betrag/],
    [{ valid_from: '' }, /von wann/], [{ valid_until: '2027-02-31' }, /von wann/], [{ valid_from: berlin(5), valid_until: berlin(4) }, /liegt vor/], [{ valid_from: berlin(-9), valid_until: berlin(-1) }, /Vergangenheit/],
    [{ max_tickets: 0 }, /Max\. Tickets/], [{ max_tickets: 11 }, /Max\. Tickets/], [{ types: [] }, /Ticketart/], [{ types: ['vip'] }, /Ticketart/],
    [{ events: [] }, /Termin/], [{ events: ['x'] }, /Termin/], [{ prefix: 'Ä!' }, /Präfix/],
    [{ value: 98 }, /Unter 0,50/], [{ kind: 'amount', value: '22,80' }, /Unter 0,50/],
  ]) assert.throws(() => batch(bad), msg, JSON.stringify(bad));
});

test('Prozent-Rabatt: pro Ticket, höchstens so viele Tickets wie erlaubt, teuerste zuerst', () => {
  const c = code({ value: 50, max_tickets: 2 });
  const o = buy({ normal: 2, reduced: 1 }, c);
  assert.equal(o.discount_cents, 2300);
  assert.equal(o.total_cents, 2300 + 1999);
  assert.deepEqual(o.tickets.map((t) => [t.price_cents, t.discount_cents]), [[1150, 1150], [1150, 1150], [1999, 0]]);
  store.cancelPending(o.id);
});

test('Fester Betrag: einmal pro Bestellung, auf den Cent verteilt, nie mehr als der Preis', () => {
  const c = code({ kind: 'amount', value: '10,01' });
  let p = store.priceOrder([{ type: 'normal', qty: 3 }], c, EV);
  assert.equal(p.discountCents, 1001);
  assert.equal(p.tickets.reduce((s, t) => s + t.price, 0), p.total);
  assert.equal(p.tickets.filter((t) => t.discount).length, 2);
  p = store.priceOrder([{ type: 'normal', qty: 1 }], code({ kind: 'amount', value: '50' }), EV);
  assert.equal(p.discountCents, 2300);
  assert.equal(p.total, 0);
  // 45,80 € auf zwei Normal-Tickets: 20 Cent Rest kann Stripe nicht abrechnen
  assert.throws(() => store.priceOrder([{ type: 'normal', qty: 2 }], code({ kind: 'amount', value: '45,80' }), EV), /unter 0,50/);
});

test('Ticketarten: Early Bird und Rudelticket sind ausgeschlossen, lassen sich aber freigeben', () => {
  const c = code();
  assert.throws(() => store.priceOrder([{ type: 'early', qty: 1 }], c, EV), /Early-Bird/);
  assert.throws(() => store.priceOrder([{ type: 'group', qty: 1 }, { type: 'normal', qty: 1 }], c, EV), /Rudelticket/);
  assert.throws(() => store.priceOrder([{ type: 'reduced', qty: 1 }], code({ types: ['normal'] }), EV), /gilt nur für Normal/);
  // Rudelticket: zählt als ein Ticket, der Rabatt verteilt sich auf die 4 Plätze
  const p = store.priceOrder([{ type: 'group', qty: 2 }], code({ types: ['group'], value: 25, max_tickets: 1 }), EV);
  assert.equal(p.discountCents, 2000);
  assert.deepEqual(p.tickets.map((t) => t.price), [1500, 1500, 1500, 1500, 2000, 2000, 2000, 2000]);
  assert.equal(p.applied[0].count, 1);
});

test('Klare Meldungen: abgelaufen, noch nicht gültig, deaktiviert, falscher Termin, unbekannt', async () => {
  const check = async (c, eventId = EV) => { const r = await post('/api/discount/check', { code: c, items: { normal: 1 }, eventId }); return [r.status, (await r.json()).error]; };
  const expect = async (c, msg, ev) => { const [status, error] = await check(c, ev); assert.equal(status, 400); assert.match(error, msg); assert.throws(() => buy({ normal: 1 }, c, { eventId: ev || EV }), msg); };

  const old = batch();
  db.prepare('UPDATE voucher_batches SET valid_from = ?, valid_until = ? WHERE id = ?').run(berlin(-9), berlin(-1), old.id);
  await expect(old.codes[0].code, /abgelaufen/);
  await expect(code({ valid_from: berlin(2) }), /gilt erst ab/);
  assert.equal((await check(code({ valid_from: berlin(0), valid_until: berlin(0) })))[0], 200, 'erster und letzter Tag zählen mit');

  const b = batch();
  vouchers.setCodeActive(b.id, b.codes[0].code, false);
  await expect(b.codes[0].code, /nicht mehr aktiv/);
  assert.equal((await check(b.codes[1].code))[0], 200);
  vouchers.setBatchActive(b.id, false);
  await expect(b.codes[1].code, /nicht mehr aktiv/);
  vouchers.setBatchActive(b.id, true);
  assert.equal((await check(b.codes[1].code))[0], 200);

  const only = code({ events: [EV2] });
  await expect(only, /gilt nur für den Termin am/);
  assert.equal((await check(only, EV2))[0], 200);
  await expect('JT-GIBTS-NICHT', /gibt es nicht/);
});

test('Checkout: Kleinschreibung und fehlende Bindestriche sind egal, Preis kommt vom Server', async () => {
  const c = code({ prefix: 'JT' });
  const typed = ` ${c.toLowerCase().replace(/-/g, '')} `;
  const o = buy({ normal: 1 }, typed);
  assert.equal(o.discount_code, c);
  assert.throws(() => buy({ normal: 1 }, c), /offenen Bestellung/);
  store.cancelPending(o.id);
  const r = await checkout({ items: { normal: 1 }, discountCode: c, total: 1, discountCents: 2299, percent: 100 });
  assert.equal(r.status, 200);
  assert.equal(store.getOrder(lastSession().client_reference_id).total_cents, 1150);
});

test('Stripe: reduzierter Preis, eingelöst erst nach Zahlung, nach Abbruch wieder frei', async () => {
  const c = code();
  let r = await checkout({ items: { normal: 3 }, discountCode: c });
  assert.equal(r.status, 200);
  const params = calls.filter((x) => x.path === '/v1/checkout/sessions').at(-1).body;
  assert.equal(params['line_items[0][price_data][unit_amount]'], '1150');
  assert.equal(params['line_items[0][quantity]'], '2');
  assert.match(params['line_items[0][price_data][product_data][name]'], /mit Gutschein/);
  assert.equal(params['line_items[1][price_data][unit_amount]'], '2300');
  assert.equal(usedAt(c), null);
  r = await checkout({ items: { normal: 1 }, discountCode: c });
  assert.equal(r.status, 409);

  await fetch(`${base}/bezahlung/abbruch/${lastSession().client_reference_id}`, { redirect: 'manual' });
  assert.equal(usedAt(c), null);
  r = await checkout({ items: { normal: 1 }, discountCode: c });
  assert.equal(r.status, 200);
  const s = lastSession();
  await paidEvent(s);
  assert.ok(usedAt(c));
  assert.match((await checkout({ items: { normal: 1 }, discountCode: c })).body.error, /schon eingelöst/);

  // Teilerstattung ändert nichts, volle Erstattung gibt den Code frei
  const charge = { id: 'ch_1', object: 'charge', payment_intent: s.payment_intent, metadata: {}, refunded: false, amount_refunded: 100 };
  await webhook('charge.refunded', charge);
  assert.ok(usedAt(c));
  assert.equal((await admin(`/api/admin/refund/${s.client_reference_id}`, {})).status, 200);
  assert.equal(usedAt(c), null);
  assert.equal((await checkout({ items: { normal: 1 }, discountCode: c })).status, 200);
  // ein verspätetes, doppeltes Erstattungs-Event gibt die neue Einlösung nicht frei
  await paidEvent(lastSession());
  await webhook('charge.refunded', { ...charge, refunded: true });
  assert.ok(usedAt(c));
});

test('Stripe: teils kostenlos, teils bezahlt', async () => {
  const c = code({ value: 100, max_tickets: 2 });
  assert.equal((await checkout({ items: { normal: 3 }, discountCode: c })).status, 200);
  const params = calls.filter((x) => x.path === '/v1/checkout/sessions').at(-1).body;
  assert.equal(params['line_items[0][price_data][unit_amount]'], '2300');
  assert.equal(params['line_items[0][quantity]'], '1');
  assert.equal(params['line_items[1][quantity]'], undefined);
  const id = lastSession().client_reference_id;
  await paidEvent(lastSession());
  assert.equal(store.getOrder(id).tickets.filter((t) => t.status === 'valid').length, 3);
});

test('Stripe: rabattiertes und volles Rudelticket stehen getrennt in der Rechnung', async () => {
  const c = code({ types: ['group'], value: 25, max_tickets: 1 });
  assert.equal((await checkout({ items: { group: 2 }, discountCode: c })).status, 200);
  const params = calls.filter((x) => x.path === '/v1/checkout/sessions').at(-1).body;
  assert.deepEqual([0, 1].map((i) => params[`line_items[${i}][price_data][unit_amount]`]), ['6000', '8000']);
  store.cancelPending(lastSession().client_reference_id);
});

test('Freikarte: ohne Stripe, Ticket per Mail, belegt einen Platz, Storno gibt Code und Platz frei', async () => {
  const c = code({ value: 100 });
  const before = { sessions: sessionCount(), free: free(), mails: mails() };
  const r = await checkout({ items: { normal: 2 }, discountCode: c });
  assert.equal(r.status, 200, r.body.error);
  const id = r.body.redirect.match(/\/bestellung\/(.+)$/)[1];
  assert.equal(sessionCount(), before.sessions);
  assert.equal(mails(), before.mails + 1);
  assert.equal(free(), before.free - 2);
  assert.ok(usedAt(c));
  const o = await (await fetch(`${base}/api/order/${id}`)).json();
  assert.equal(o.status, 'paid'); assert.equal(o.total, 0); assert.equal(o.discount, 4600); assert.equal(o.discountLabel, 'Gutschein');
  assert.equal((await fetch(base + o.tickets[0].qr)).status, 200);
  const list = (await admin(`/api/admin/orders/${EV}`)).body.find((x) => x.id === id);
  assert.equal(list.provider, 'voucher');

  assert.equal((await post(`/api/admin/refund/${id}`, {})).status, 401);
  assert.equal((await admin(`/api/admin/refund/${id}`, {})).status, 200);
  assert.equal(calls.filter((x) => x.path === '/v1/refunds').some((x) => x.body['metadata[order_id]'] === id), false);
  assert.equal(usedAt(c), null);
  assert.equal(free(), before.free);
  const scan = await (await post('/api/scan', { code: o.tickets[0].id, eventId: EV }, { Cookie: cookie })).json();
  assert.equal(scan.result, 'refunded'); assert.match(scan.message, /storniert/);
  assert.equal((await checkout({ items: { normal: 1 }, discountCode: c })).status, 200);
});

test('Freikarte: Platzlimit und Kontingent gelten weiter', async () => {
  const ev = newEvent(402, { capacity: 3, early_limit: 0, reduced_limit: 1 });
  const b = batch({ value: 100 });
  const go = (i, items) => checkout({ eventId: ev, items, discountCode: b.codes[i].code });
  assert.equal((await go(0, { normal: 2 })).status, 200);
  assert.match((await go(1, { normal: 2 })).body.error, /nur noch 1 Plätze/);
  assert.equal(usedAt(b.codes[1].code), null);
  assert.equal((await go(1, { reduced: 1 })).status, 200);
  assert.match((await go(2, { normal: 1 })).body.error, /ausverkauft/);
  assert.equal(free(ev), 0);
});

test('Absage eines Termins gibt eingelöste Gutscheine wieder frei', async () => {
  const ev = newEvent(403);
  const c = code({ value: 100 });
  await checkout({ eventId: ev, items: { normal: 1 }, discountCode: c });
  assert.ok(usedAt(c));
  const r = await admin(`/api/admin/events/${ev}/cancel`, { confirm: 1 });
  assert.equal(r.body.voided, 1);
  assert.equal(usedAt(c), null);
});

test('Mail und PDF zeigen Rabatt und enthaltene USt.', async () => {
  const o = buy({ normal: 1 }, code());
  store.markPaid(o.id);
  const paid = store.getOrder(o.id);
  const html = mailer.ticketMailHtml(paid);
  assert.match(html, /Summe 11,50.€ \(Gutschein −11,50.€\)/);
  assert.match(html, /inkl\. 7 % USt\.: 0,75/);
  const text = async (order) => { // Text aus den komprimierten Seiteninhalten, Schrift ist als Glyphen kodiert: verglichen wird die Menge
    const pdf = (await ticketsPdf(order)).toString('latin1');
    assert.equal(pdf.match(/\/Type \/Page\b(?!s)/g).length, 1);
    return [...pdf.matchAll(/FlateDecode[\s\S]*?stream\n([\s\S]*?)\nendstream/g)].map((m) => { try { return zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1'); } catch { return ''; } })
      .join('').match(/ T[jJ]\b|\] TJ/g).length;
  };
  const plain = { ...paid, tickets: paid.tickets.map((t) => ({ ...t, discount_cents: 0 })) };
  assert.equal(await text(paid), (await text(plain)) + 1, 'eine zusätzliche Zeile mit dem Rabatt');
});

test('Newsletter-Code läuft wie bisher: bleibt nach Erstattung eingelöst, unabhängig von Gutscheinen', () => {
  const { code: c } = store.confirmSignup(store.createSignup('neu@example.com').token).code;
  assert.match(c, /^JT-[A-Z2-9]{6}$/);
  const o = buy({ normal: 3 }, c);
  assert.equal(o.discount_cents, 920);
  assert.equal(o.discount_kind, null);
  store.markPaid(o.id);
  assert.match(mailer.ticketMailHtml(store.getOrder(o.id)), /Newsletter-Rabatt −9,20/);
  store.markRefunded(o.id);
  assert.ok(usedAt(c));
  // Newsletter-Aktion abgeschaltet: Gutscheine gelten weiter
  config.newsletterDiscount.enabled = false;
  try {
    assert.throws(() => store.priceOrder([{ type: 'normal', qty: 1 }], 'JT-ALTAAA', EV), /nicht aktiv/);
    assert.equal(store.priceOrder([{ type: 'normal', qty: 1 }], code(), EV).discountCents, 1150);
  } finally { config.newsletterDiscount.enabled = true; }
});

test('Admin: nur mit Anmeldung, Liste, Codes mit Status, CSV, Deaktivieren und Löschen', async () => {
  for (const url of ['/api/admin/vouchers', '/api/admin/vouchers/x', '/api/admin/vouchers/x.csv']) assert.equal((await fetch(base + url)).status, 401);
  for (const url of ['/api/admin/vouchers', '/api/admin/vouchers/x/active', '/api/admin/vouchers/x/code', '/api/admin/vouchers/x/delete']) assert.equal((await post(url, {})).status, 401);

  const made = await admin('/api/admin/vouchers', { ...RULES, name: '=Gewinnspiel März', count: '25', value: '100', max_tickets: '1', prefix: 'JT-', types: ['normal'], events: [EV] });
  assert.equal(made.status, 200, made.body.error);
  const url = `/api/admin/vouchers/${made.body.id}`;
  const { codes } = (await admin(url)).body;
  assert.equal(codes.length, 25);
  const r = await checkout({ items: { normal: 1 }, discountCode: codes[0].code });
  const orderId = r.body.redirect.split('/').pop();
  assert.equal((await admin(`${url}/code`, { code: codes[1].code, active: false })).status, 200);
  assert.equal((await admin(`${url}/code`, { code: codes[0].code, active: false })).status, 409);

  const row = (await admin('/api/admin/vouchers')).body.batches.find((b) => b.id === made.body.id);
  assert.deepEqual([row.total, row.used, row.active, row.discount, row.validUntil], [25, 1, true, '100 % (Freikarte)', berlin(30)]);
  const after = (await admin(url)).body.codes;
  assert.equal(after[0].orderNo, orderId.slice(0, 8)); assert.ok(after[0].usedAt);
  assert.equal(after[1].active, false);

  const res = await fetch(`${base}${url}.csv`, { headers: { Cookie: cookie } });
  assert.match(res.headers.get('content-disposition'), /gutscheine-gewinnspiel-maerz\.csv/);
  const lines = (await res.text()).split('\r\n');
  assert.equal(lines.length, 26);
  assert.match(lines[1], new RegExp(`^"${codes[0].code}";"eingelöst";.*"'?${orderId.slice(0, 8)}"`));
  assert.match(lines[2], /"deaktiviert"/); assert.match(lines[3], /"offen"/);
  assert.match(lines[1], /"'=Gewinnspiel März"$/, 'keine Formel in Excel');

  assert.match((await admin(`${url}/delete`, {})).body.error, /schon ein Code eingelöst/);
  assert.equal((await admin(`${url}/active`, { active: false })).status, 200);
  assert.equal((await admin('/api/admin/vouchers')).body.batches.find((b) => b.id === made.body.id).active, false);

  const b = batch();
  const open = buy({ normal: 1 }, b.codes[0].code);
  assert.equal((await admin(`/api/admin/vouchers/${b.id}/delete`, {})).status, 409, 'offene Bestellung');
  store.cancelPending(open.id);
  assert.equal((await admin(`/api/admin/vouchers/${b.id}/delete`, {})).status, 200);
  assert.equal((await admin(`/api/admin/vouchers/${b.id}`)).status, 404);
  assert.throws(() => buy({ normal: 1 }, b.codes[0].code), /gibt es nicht/);
});
