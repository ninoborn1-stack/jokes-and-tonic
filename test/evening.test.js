// Einlass schließen, PDF-Tickets, Ticket-Mail über Brevo (nachgestellt), Admin-Suche und CSV.
require('./clock');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jt-abend-'));
Object.assign(process.env, { JT_NO_ENV_FILE: '1', DATA_DIR: tmp, ADMIN_PASSWORD: 'adminpw', SCAN_PIN: '9999', PAYMENT_PROVIDERS: 'mock' });

const config = require('../src/config');
const app = require('../server');
const store = require('../src/store');
const mailer = require('../src/mailer');
const { db } = require('../src/db');

const EV = '2027-01-07';
let server; let base; let admin; let scan;
const realFetch = globalThis.fetch;
let brevo = []; // Anfragen an die nachgestellte Brevo-API
let brevoStatus = 201;

const post = (url, body, cookie) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body), redirect: 'manual' });
const get = (url, cookie) => fetch(base + url, { headers: cookie ? { Cookie: cookie } : {} });
const login = async (role, secret) => (await post(`/api/login/${role}`, { secret })).headers.get('set-cookie').split(';')[0];
async function buy(items, name = 'Test Person', eventId = EV) {
  const r = await post('/api/checkout', { eventId, items, name, email: 'test@example.com', provider: 'mock', acceptTerms: true });
  const { redirect, error } = await r.json();
  assert.equal(r.status, 200, error);
  const id = redirect.split('/').pop();
  await post(`/pay/mock/${id}/confirm`, {});
  return store.getOrder(id);
}

before(async () => {
  globalThis.fetch = async (url, opts) => {
    if (!String(url).startsWith('https://api.brevo.com')) return realFetch(url, opts);
    brevo.push({ url: String(url), body: JSON.parse(opts.body) });
    return new Response(JSON.stringify({ messageId: 'x' }), { status: brevoStatus });
  };
  server = app.listen(0);
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  admin = await login('admin', 'adminpw');
  scan = await login('scan', '9999');
});
after(() => { server.close(); globalThis.fetch = realFetch; fs.rmSync(tmp, { recursive: true, force: true }); });

test('PDF: eine Seite pro Ticket, nur mit Bestell-ID und nur bezahlt', async () => {
  const o = await buy({ group: 1, normal: 1 });
  const r = await get(`/tickets/${o.id}/pdf`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'application/pdf');
  const pdf = Buffer.from(await r.arrayBuffer()).toString('latin1');
  assert.ok(pdf.startsWith('%PDF'));
  assert.equal(pdf.match(/\/Type \/Page\b(?!s)/g).length, 5);
  assert.equal((await get(`/tickets/${o.id.slice(0, 8)}/pdf`)).status, 404);
  const open = store.createOrder({ eventId: EV, items: { normal: 1 }, name: 'Offen', email: 'a@example.com', provider: 'mock' });
  assert.equal((await get(`/tickets/${open.id}/pdf`)).status, 404);
  store.cancelPending(open.id);
});

test('Ticket-Mail über Brevo: Absender, QR-Codes, Codes im Text, Links, PDF und Kalender', async () => {
  config.brevo.apiKey = 'fake'; brevo = [];
  const o = await buy({ normal: 2 });
  assert.equal(brevo.length, 1);
  const m = brevo[0].body;
  assert.equal(m.sender.name, 'Jokes & Tonic');
  assert.equal(m.replyTo.email, config.mail.replyTo);
  for (const t of o.tickets) {
    assert.ok(m.htmlContent.includes(`${config.baseUrl}/qr/${t.id}.png`));
    assert.ok(m.textContent.includes(t.id));
  }
  assert.ok(!m.htmlContent.includes('data:image') && !m.htmlContent.includes('cid:'));
  assert.ok(m.htmlContent.includes(`/bestellung/${o.id}`) && m.htmlContent.includes(`<a href="${config.baseUrl}"`));
  assert.deepEqual(m.attachment.map((a) => a.name), ['tickets.pdf', 'agb.pdf', 'jokes-and-tonic.ics']);
  assert.equal(m.replyTo.email, 'trojanski@jokesandtonic.de');
  assert.ok(m.textContent.length > 500 && m.textContent.includes('Einlass 18:30 Uhr'));
  for (const img of m.htmlContent.match(/<img[^>]*>/g)) assert.match(img, /alt="[^"]+".*width="\d+" height="\d+"|width="\d+" height="\d+".*alt="[^"]+"/);
  assert.ok(m.htmlContent.includes('alt="QR-Code Ticket 2 von 2"') && m.htmlContent.includes('alt="Jokes &amp; Tonic Logo"'));
  assert.doesNotMatch(JSON.stringify(m), /gmail/i);
  const ics = Buffer.from(m.attachment.at(-1).content, 'base64').toString();
  assert.match(ics, /DTSTART:20270107T183000Z\r\n/);
  await post(`/pay/mock/${o.id}/confirm`, {}); // zweite Bestätigung: keine zweite Mail
  assert.equal(brevo.length, 1);
});

test('Ticket-Mail: Fehler lässt die Bestellung bezahlt, später folgt genau ein neuer Versand', async () => {
  brevo = []; brevoStatus = 500;
  const o = await buy({ normal: 1 });
  assert.equal(o.status, 'paid');
  assert.equal(o.email_sent_at, null);
  assert.equal(brevo.length, 1);
  brevoStatus = 201;
  assert.equal(store.claimMail(o.id), false, 'Wartezeit läuft noch');
  db.prepare(`UPDATE orders SET mail_next_at = '2000-01-01' WHERE id = ?`).run(o.id);
  assert.deepEqual(store.mailsDue(), [o.id]);
  await post(`/pay/mock/${o.id}/confirm`, {});
  await post(`/pay/mock/${o.id}/confirm`, {});
  assert.equal(brevo.length, 2);
  assert.ok(store.getOrder(o.id).email_sent_at);
});

test('Testmail nur für Admin, mit ladbarem QR-Bild, das am Einlass nicht gilt', async () => {
  brevo = [];
  assert.equal((await post('/api/admin/testmail', { email: 'a@example.com' }, scan)).status, 401);
  assert.equal((await post('/api/admin/testmail', { email: 'kaputt' }, admin)).status, 400);
  assert.equal((await post('/api/admin/testmail', { email: 'a@example.com' }, admin)).status, 200);
  assert.match(brevo[0].body.subject, /^Testmail/);
  assert.equal((await get(`/qr/${mailer.SAMPLE_TICKET}.png`)).status, 200);
  assert.equal(store.checkIn(mailer.SAMPLE_TICKET, EV).result, 'invalid');
  config.brevo.apiKey = null;
});

test('Admin: Suche nach Name, E-Mail, Bestellnummer, Ticketcode und CSV ohne Formeln', async () => {
  const o = await buy({ normal: 1 }, '=Änne Ölschläger');
  const search = async (q) => (await (await post('/api/admin/search', { q }, admin)).json()).map((x) => x.id);
  for (const q of ['änne öl', o.id.slice(0, 8), o.tickets[0].id, `JT1:${o.tickets[0].id}`]) assert.deepEqual(await search(q), [o.id], q);
  assert.ok((await search('test@example')).includes(o.id));
  assert.deepEqual(await search('%'), []);
  assert.equal((await post('/api/admin/search', { q: 'test' }, scan)).status, 401);
  const csv = await (await get(`/api/admin/orders/${EV}.csv`, admin)).text();
  assert.ok(csv.includes(`"'=Änne Ölschläger"`) && csv.includes(o.tickets[0].id));
});

test('Einlass schließen: alles gesperrt, Abschluss stimmt, Admin öffnet wieder', async () => {
  const ev = '2027-02-11';
  const a = await buy({ normal: 2 }, 'Da', ev);
  await buy({ group: 1 }, 'Weg', ev);
  const open = store.createOrder({ eventId: ev, items: { normal: 1 }, name: 'Offen', email: 'a@example.com', provider: 'mock' });
  await post('/api/scan/door', { eventId: ev, delta: 1 }, scan);
  assert.equal(store.checkIn(a.tickets[0].id, ev).result, 'ok');

  assert.equal((await post('/api/scan/close', { eventId: ev })).status, 401);
  assert.equal((await post('/api/scan/close', { eventId: ev }, scan)).status, 200);
  assert.equal(store.getOrder(open.id).status, 'cancelled');
  assert.equal(store.checkIn(a.tickets[1].id, ev).result, 'closed');
  assert.equal((await post('/api/scan/door', { eventId: ev, delta: 1 }, scan)).status, 409);
  assert.equal((await post('/api/checkout', { eventId: ev, items: { normal: 1 }, name: 'Zu Spät', email: 'a@example.com', provider: 'mock', acceptTerms: true })).status, 400);
  assert.equal(store.checkIn(a.tickets[1].id, EV).result, 'wrong_event', 'andere Termine bleiben offen');

  const s = await (await get(`/api/scan/stats/${ev}`, scan)).json();
  assert.ok(s.closedAt);
  assert.deepEqual(s.summary, { online: 6, guests: 0, door: 1, checkedIn: 1, noShows: 5, onlineRevenue: 12600, doorRevenue: 2500, totalRevenue: 15100 });

  assert.equal((await post('/api/admin/reopen', { eventId: ev }, scan)).status, 401);
  assert.equal((await post('/api/admin/reopen', { eventId: ev }, admin)).status, 200);
  assert.equal(store.checkIn(a.tickets[1].id, ev).result, 'ok');
  assert.deepEqual(store.eventLog(ev).map((l) => [l.action, l.role]), [['closed', 'scan'], ['reopened', 'admin']]);
});
