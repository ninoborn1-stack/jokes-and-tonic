// Stripe-Tests gegen einen nachgebauten Stripe-Server. Die echte Stripe-Bibliothek läuft mit, auch die Signaturprüfung.
require('./clock');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const Stripe = require('stripe');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jt-stripe-'));
Object.assign(process.env, {
  JT_NO_ENV_FILE: '1', DATA_DIR: tmp, ADMIN_PASSWORD: 'adminpw', SCAN_PIN: '9999',
  PAYMENT_PROVIDERS: 'stripe', STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_WEBHOOK_SECRET: 'whsec_fake',
});

const config = require('../src/config');
const app = require('../server');
const store = require('../src/store');
const stripe = require('../src/stripe');
const { db } = require('../src/db');

const EV = '2027-01-07';
const buyer = { eventId: EV, name: 'Test Person', email: 'test@example.com', provider: 'stripe', acceptTerms: true };
const sessions = new Map();
const calls = []; // { path, body, key }
let refundError = null;
let failCreate = false;
let server; let fake; let base; let adminCookie;

before(async () => {
  fake = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const body = Object.fromEntries(new URLSearchParams(raw));
    const url = req.url.split('?')[0];
    calls.push({ method: req.method, path: url, body });
    const send = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    const id = url.split('/')[4];
    if (req.method === 'POST' && url === '/v1/checkout/sessions') {
      if (failCreate) return send(400, { error: { type: 'invalid_request_error', message: 'kaputt' } });
      const s = {
        id: `cs_${sessions.size + 1}`, object: 'checkout.session', status: 'open', payment_status: 'unpaid', payment_intent: null,
        client_reference_id: body.client_reference_id, metadata: { order_id: body['metadata[order_id]'] }, expires_at: Number(body.expires_at),
      };
      s.url = `https://checkout.stripe.test/${s.id}`;
      sessions.set(s.id, s);
      return send(200, s);
    }
    if (url === '/v1/refunds') return refundError ? send(400, { error: refundError }) : send(200, { id: 're_1', object: 'refund', status: 'succeeded' });
    const s = sessions.get(id);
    if (!s) return send(404, { error: { type: 'invalid_request_error', code: 'resource_missing', message: 'fehlt' } });
    if (url.endsWith('/expire')) s.status = 'expired';
    return send(200, s);
  }).listen(0);
  server = app.listen(0);
  await Promise.all([fake, server].map((s) => s.listening || new Promise((r) => s.once('listening', r))));
  config.stripe.clientOptions = { host: '127.0.0.1', port: fake.address().port, protocol: 'http', maxNetworkRetries: 0 };
  base = `http://127.0.0.1:${server.address().port}`;
  config.baseUrl = base;
  adminCookie = (await post('/api/login/admin', { secret: 'adminpw' })).headers.get('set-cookie').split(';')[0];
});
after(() => { server.close(); fake.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const post = (url, body, headers = {}) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), redirect: 'manual' });
const free = (ev = EV) => store.publicEvent(store.getEvent(ev)).remaining;
const mails = () => (fs.existsSync(path.join(tmp, 'outbox')) ? fs.readdirSync(path.join(tmp, 'outbox')).filter((f) => f.includes('_tickets_')).length : 0);
const order = async (id) => (await fetch(`${base}/api/order/${id}`)).json();

async function checkout(items, extra = {}) {
  const r = await post('/api/checkout', { ...buyer, items, ...extra });
  const body = await r.json();
  assert.equal(r.status, 200, body.error);
  const s = [...sessions.values()].at(-1);
  assert.equal(body.redirect, s.url);
  return { session: s, id: s.client_reference_id, params: calls.filter((c) => c.path === '/v1/checkout/sessions').at(-1).body };
}
function pay(s) { Object.assign(s, { status: 'complete', payment_status: 'paid', payment_intent: `pi_${s.id}` }); }
function webhook(type, object, secret = 'whsec_fake') {
  const payload = JSON.stringify({ id: 'evt_1', object: 'event', type, data: { object } });
  const signature = new Stripe('sk_test_fake').webhooks.generateTestHeaderString({ payload, secret });
  return fetch(base + stripe.WEBHOOK_PATH, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signature }, body: payload });
}

test('Stripe: Session hat Betrag, Bestellnummer, Adressen und Ablauf, aber keine Stripe Tax', async () => {
  const { session, id, params } = await checkout({ normal: 2 });
  assert.equal(params['line_items[0][price_data][unit_amount]'], '2300');
  assert.equal(params['line_items[0][quantity]'], '2');
  assert.equal(params['line_items[0][price_data][currency]'], 'eur');
  assert.equal(params['metadata[order_id]'], id);
  assert.equal(params.locale, 'de');
  assert.equal(params['allowed_payment_method_types[0]'], 'card');
  assert.equal(params['allowed_payment_method_types[1]'], undefined);
  assert.equal(params.success_url, `${base}/bestellung/${id}`);
  assert.equal(params.cancel_url, `${base}/bezahlung/abbruch/${id}`);
  assert.ok(!Object.keys(params).some((k) => k.startsWith('automatic_tax')));
  const minutes = (session.expires_at - Date.now() / 1000) / 60;
  assert.ok(minutes > 30 && minutes < 32, `Ablauf in ${minutes} Minuten`);
  assert.equal(store.getOrder(id).expires_at, new Date(session.expires_at * 1000).toISOString());
  await fetch(`${base}/bezahlung/abbruch/${id}`, { redirect: 'manual' });
});

test('Stripe: Erfolg über die Bestellseite, auch ohne Webhook', async () => {
  const { session, id } = await checkout({ normal: 1 });
  const n = mails();
  assert.equal((await order(id)).status, 'pending');
  pay(session);
  await new Promise((r) => setTimeout(r, 3100)); // Abfrage bei Stripe ist auf alle 3 Sekunden begrenzt
  const o = await order(id);
  assert.equal(o.status, 'paid');
  assert.equal((await fetch(base + o.tickets[0].qr)).status, 200);
  assert.equal(mails(), n + 1);
  await webhook('checkout.session.completed', session); // Webhook kommt später: nichts doppelt
  assert.equal(mails(), n + 1);
});

test('Stripe: Erfolg nur über Webhook, doppelter Webhook ohne zweite Mail', async () => {
  const { session, id } = await checkout({ reduced: 1 });
  const n = mails();
  pay(session);
  assert.equal((await webhook('checkout.session.completed', session)).status, 200);
  assert.equal(store.getOrder(id).status, 'paid');
  assert.equal(store.getOrder(id).provider_ref, session.payment_intent);
  assert.equal((await webhook('checkout.session.completed', session)).status, 200);
  assert.equal(mails(), n + 1);
});

test('Stripe: spätere Zahlungsarten geben Tickets erst nach Zahlungseingang', async () => {
  const before = free();
  const { session, id } = await checkout({ normal: 1 });
  Object.assign(session, { status: 'complete', payment_intent: 'pi_spaet' });
  await webhook('checkout.session.completed', session);
  assert.equal(store.getOrder(id).status, 'pending');
  session.payment_status = 'paid';
  await webhook('checkout.session.async_payment_succeeded', session);
  assert.equal(store.getOrder(id).status, 'paid');

  const b = await checkout({ normal: 1 });
  await webhook('checkout.session.async_payment_failed', b.session);
  assert.equal(store.getOrder(b.id).status, 'cancelled');
  assert.equal(free(), before - 1);
});

test('Stripe: ungültige Signatur wird abgelehnt', async () => {
  const { session, id } = await checkout({ normal: 1 });
  pay(session);
  assert.equal((await webhook('checkout.session.completed', session, 'whsec_falsch')).status, 400);
  assert.equal((await post(stripe.WEBHOOK_PATH, { type: 'checkout.session.completed' })).status, 400);
  assert.equal(store.getOrder(id).status, 'pending');
});

test('Stripe: Abbruch beendet die Session und gibt Plätze sofort frei', async () => {
  const before = free();
  const { session, id } = await checkout({ normal: 3 });
  assert.equal(free(), before - 3);
  const r = await fetch(`${base}/bezahlung/abbruch/${id}`, { redirect: 'manual' });
  assert.equal(r.headers.get('location'), '/?abgebrochen=1');
  assert.equal(session.status, 'expired');
  assert.equal(free(), before);
  // schon bezahlt und trotzdem auf „Zurück“: Tickets statt Abbruch
  const b = await checkout({ normal: 1 });
  pay(b.session);
  const r2 = await fetch(`${base}/bezahlung/abbruch/${b.id}`, { redirect: 'manual' });
  assert.equal(r2.headers.get('location'), `/bestellung/${b.id}`);
  assert.equal(store.getOrder(b.id).status, 'paid');
});

test('Stripe: Ablauf gibt Plätze erst frei, wenn Stripe die Session beendet hat', async () => {
  const before = free();
  const a = await checkout({ normal: 2 });
  await webhook('checkout.session.expired', { ...a.session, status: 'expired' });
  assert.equal(store.getOrder(a.id).status, 'expired');
  assert.equal(free(), before);

  const past = '2000-01-01T00:00:00.000Z';
  const open = await checkout({ normal: 2 });
  const paid = await checkout({ normal: 1 });
  db.prepare('UPDATE orders SET expires_at = ? WHERE id IN (?, ?)').run(past, open.id, paid.id);
  store.expireStale();
  assert.equal(free(), before - 3, 'bleibt reserviert, bis Stripe gefragt wurde');
  pay(paid.session); // bezahlt, Webhook ging verloren
  const fulfil = async (id, opts) => store.markPaid(id, opts).order;
  await stripe.syncStale(fulfil);
  assert.equal(open.session.status, 'expired');
  assert.equal(store.getOrder(open.id).status, 'expired');
  assert.equal(store.getOrder(paid.id).status, 'paid');
  assert.equal(store.getOrder(paid.id).note, null);
  assert.equal(free(), before - 1);
});

test('Stripe: nicht erreichbar → verständliche Meldung, Plätze frei', async () => {
  const before = free();
  failCreate = true;
  const r = await post('/api/checkout', { ...buyer, items: { normal: 2 } });
  failCreate = false;
  assert.equal(r.status, 502);
  assert.match((await r.json()).error, /Bezahlseite/);
  assert.equal(free(), before);
});

test('Stripe: Rabattcode und Rudelticket stehen richtig im Betrag', async () => {
  const total = (p) => [0, 1, 2, 3].reduce((s, i) => s + Number(p[`line_items[${i}][quantity]`] || 0) * Number(p[`line_items[${i}][price_data][unit_amount]`] || 0), 0);
  const ev = '2027-02-11';
  const code = store.confirmSignup(store.createSignup('stripe@example.com').token).code.code;
  const a = await checkout({ normal: 3 }, { eventId: ev, discountCode: code });
  assert.equal(total(a.params), 3 * 2300 - 920);
  assert.equal(total(a.params), store.getOrder(a.id).total_cents);
  assert.equal(a.params['line_items[0][price_data][unit_amount]'], '1840');
  assert.equal(a.params['line_items[0][quantity]'], '2');
  assert.match(a.params['line_items[0][price_data][product_data][name]'], /Newsletter-Rabatt/);
  const b = await checkout({ group: 2, normal: 1 }, { eventId: ev });
  assert.equal(total(b.params), 2 * 8000 + 2300);
  assert.equal(b.params['line_items[0][price_data][unit_amount]'], '8000');
  assert.equal(b.params['line_items[0][price_data][product_data][name]'], 'Rudelticket (4 Personen)');
});

test('Stripe: Erstattung im Admin macht Tickets ungültig, Scanner zeigt storniert', async () => {
  const before = free();
  const { session, id } = await checkout({ normal: 2 });
  pay(session);
  await webhook('checkout.session.completed', session);
  const ticket = store.getOrder(id).tickets[0].id;
  assert.equal((await post(`/api/admin/refund/${id}`, {})).status, 401);

  refundError = { type: 'invalid_request_error', message: 'Guthaben reicht nicht' };
  assert.equal((await post(`/api/admin/refund/${id}`, {}, { Cookie: adminCookie })).status, 502);
  assert.equal(store.getOrder(id).status, 'paid');
  refundError = null;

  assert.equal((await post(`/api/admin/refund/${id}`, {}, { Cookie: adminCookie })).status, 200);
  assert.equal(calls.filter((c) => c.path === '/v1/refunds').at(-1).body.payment_intent, session.payment_intent);
  const scan = await (await post('/api/scan', { code: `JT1:${ticket}`, eventId: EV }, { Cookie: adminCookie })).json();
  assert.equal(scan.result, 'refunded');
  assert.equal((await fetch(`${base}/qr/${ticket}.png`)).status, 404);
  assert.equal(free(), before);
  await webhook('checkout.session.completed', session); // verspätetes Event macht sie nicht wieder gültig
  assert.equal(store.getOrder(id).status, 'refunded');
  assert.equal((await post(`/api/admin/refund/${id}`, {}, { Cookie: adminCookie })).status, 400);
});

test('Stripe: Erstattung im Dashboard kommt per Webhook an, Teilerstattung lässt Tickets gültig', async () => {
  const before = free();
  const { session, id } = await checkout({ normal: 2 });
  pay(session);
  await webhook('checkout.session.completed', session);
  const charge = { id: 'ch_1', object: 'charge', payment_intent: session.payment_intent, metadata: {}, refunded: false, amount_refunded: 1000 };
  await webhook('charge.refunded', charge);
  await webhook('charge.refunded', charge);
  assert.equal(store.getOrder(id).status, 'paid');
  assert.equal(store.getOrder(id).note.match(/Teilerstattung/g).length, 1);
  await webhook('charge.refunded', { ...charge, refunded: true, amount_refunded: 4600 });
  assert.equal(store.getOrder(id).status, 'refunded');
  assert.equal(free(), before);
  assert.equal((await webhook('charge.refunded', { ...charge, payment_intent: 'pi_fremd' })).status, 200);
});

test('Testkäufe liegen in einer eigenen Datenbank', () => {
  assert.equal(path.basename(config.dbFile), 'tickets-test.db');
});

// ---------- Produktion ----------

function start(env) {
  const dir = fs.mkdtempSync(path.join(tmp, 'prod-'));
  const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, '..', 'server.js')], {
    env: {
      PATH: process.env.PATH, JT_NO_ENV_FILE: '1', NODE_ENV: 'production', DATA_DIR: dir, BASE_URL: 'https://example.test',
      ADMIN_PASSWORD: 'a', SCAN_PIN: 'b', SESSION_SECRET: 'c', PORT: '0', ...env,
    },
  });
  let out = '';
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
  return { p, dir, out: () => out, exit: new Promise((r) => p.once('exit', r)) };
}

test('Produktion startet nicht mit Testzahlung oder ohne Zahlungsanbieter', async () => {
  for (const PAYMENT_PROVIDERS of ['mock', 'stripe,mock', 'Mock', '', undefined, 'paypal']) {
    const s = start({ PAYMENT_PROVIDERS });
    assert.equal(await s.exit, 1, `PAYMENT_PROVIDERS=${PAYMENT_PROVIDERS}`);
    assert.match(s.out(), /PAYMENT_PROVIDERS/);
  }
  const s = start({ NODE_ENV: '', RENDER: 'true', PAYMENT_PROVIDERS: 'mock' }); // auf Render auch ohne NODE_ENV
  assert.equal(await s.exit, 1);
});

test('Produktion: läuft mit Stripe, ohne /pay/mock, mit Backup, Verkauf zu ohne Schlüssel', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const s = start({ PAYMENT_PROVIDERS: 'stripe', PORT: String(port) });
  const url = `http://127.0.0.1:${port}`;
  try {
    let ok = false;
    for (let i = 0; i < 50 && !ok; i++) { ok = await fetch(`${url}/healthz`).then((r) => r.ok, () => false); if (!ok) await new Promise((r) => setTimeout(r, 100)); }
    assert.ok(ok, s.out());
    assert.equal((await fetch(`${url}/pay/mock/x`)).status, 404);
    assert.equal((await fetch(`${url}/pay/mock/x/confirm`, { method: 'POST' })).status, 404);
    assert.deepEqual((await (await fetch(`${url}/api/events`)).json()).payments, []);
    const r = await fetch(`${url}/api/checkout`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...buyer, items: { normal: 1 } }) });
    assert.equal(r.status, 400);
    assert.equal(fs.readdirSync(path.join(s.dir, 'backups')).length, 1);
  } finally { s.p.kill(); await s.exit; }
});
