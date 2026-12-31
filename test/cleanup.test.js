// Tägliche Bereinigung: Fristen, Abgleich der Abmeldungen mit Brevo, Backups, Löschen der Testdaten, AGB als PDF.
require('./clock');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('node:child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jt-clean-'));
Object.assign(process.env, { JT_NO_ENV_FILE: '1', DATA_DIR: tmp, PAYMENT_PROVIDERS: 'mock', BREVO_API_KEY: 'x', BREVO_LIST_ID: '3', BREVO_DOI_TEMPLATE_ID: '1' });

const store = require('../src/store');
const cleanup = require('../src/cleanup');
const backup = require('../src/backup');
const { db } = require('../src/db');
const { agbPdf } = require('../src/pdf');

const EV = '2027-01-07';
const DAY = 864e5;
const realFetch = globalThis.fetch;
let contacts = [];
let brevoDown = false;
before(() => { globalThis.fetch = async () => new Response(JSON.stringify({ contacts }), { status: brevoDown ? 500 : 200 }); });
after(() => { globalThis.fetch = realFetch; fs.rmSync(tmp, { recursive: true, force: true }); });

const count = (table, where = '1') => db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE ${where}`).get().n;
const order = () => store.createOrder({ eventId: EV, items: { normal: 1 }, name: 'Test', email: 'a@example.com', provider: 'mock' });

test('Nicht bezahlte Bestellungen und unbestätigte Anmeldungen: nach 30 Tagen weg, Bezahltes bleibt', () => {
  const paid = order(); store.markPaid(paid.id);
  const refunded = order(); store.markPaid(refunded.id); store.markRefunded(refunded.id);
  const open = order();
  const gone = order(); store.cancelPending(gone.id);
  store.createSignup('offen@example.com');
  assert.deepEqual(cleanup.clean(Date.now() + 29 * DAY), { orders: 0, signups: 0, consents: 0, scans: 0 });
  assert.deepEqual(cleanup.clean(Date.now() + 31 * DAY), { orders: 1, signups: 1, consents: 0, scans: 0 });
  assert.equal(store.getOrder(gone.id), null);
  for (const o of [paid, refunded, open]) assert.ok(store.getOrder(o.id));
  store.cancelPending(open.id);
});

test('Einwilligung: Abmeldung kommt aus Brevo, Löschung drei Jahre nach Ende des Jahres', async () => {
  for (const e of ['bleibt@example.com', 'weg@example.com', 'gesperrt@example.com']) store.confirmSignup(store.createSignup(e).token);
  const at = Date.parse('2027-05-10T12:00:00Z');
  contacts = [{ email: 'Bleibt@example.com' }, { email: 'gesperrt@example.com', emailBlacklisted: true }];
  brevoDown = true;
  await assert.rejects(cleanup.syncWithdrawals(at));
  assert.equal(count('newsletter_signups', 'withdrawn_at IS NOT NULL'), 0); // Ausfall von Brevo ist keine Abmeldung
  brevoDown = false;
  await cleanup.syncWithdrawals(at);
  assert.equal(count('newsletter_signups', 'withdrawn_at IS NOT NULL'), 2);
  assert.equal(cleanup.clean(Date.parse('2030-12-31T12:00:00Z')).consents, 0);
  assert.equal(cleanup.clean(Date.parse('2031-01-01T12:00:00Z')).consents, 2);
  assert.deepEqual(db.prepare('SELECT email FROM discount_codes').all().map((r) => r.email), ['bleibt@example.com']);
});

test('Ticket-Scans: nach dem Jahr der Show bleibt nur die Gesamtzahl', () => {
  // Der vorige Test lief schon bis 2031, deshalb hier mit frischem Stand
  db.exec('UPDATE events SET checked_in_total = NULL');
  const o = order(); store.markPaid(o.id);
  const code = store.getOrder(o.id).tickets[0].id;
  assert.equal(store.checkIn(code, EV).result, 'ok');
  assert.equal(cleanup.clean(Date.parse('2027-12-31T20:00:00Z')).scans, 0);
  assert.equal(cleanup.clean(Date.parse('2028-01-01T12:00:00Z')).scans, 1);
  assert.equal(count('tickets', 'checked_in_at IS NOT NULL'), 0);
  assert.equal(store.eventStats(EV).checkedIn, 1);
  assert.equal(store.eventSummary(EV).checkedIn, 1);
  assert.equal(store.listOrders(EV).find((x) => x.id === o.id).checked_in, null);
  assert.equal(store.checkIn(code, EV).result, 'closed'); // das Ticket wird dadurch nicht wieder gültig
});

test('Backups: älter als 30 Tage gelöscht, das neueste bleibt, Protokoll für den Admin', async () => {
  const newest = backup.run();
  const dir = path.dirname(newest);
  const old = ['tickets-2026-01-01-000000.db', 'tickets-test-2026-01-01-000000.db', 'fremd.db'];
  for (const f of old) { fs.writeFileSync(path.join(dir, f), ''); fs.utimesSync(path.join(dir, f), 1, 1); }
  const d = await cleanup.run();
  assert.equal(d.backups, 2);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['fremd.db', path.basename(newest)].sort());
  assert.deepEqual(cleanup.last().deleted, d);
  assert.equal(await cleanup.runIfDue(), null);
  assert.equal(backup.prune(Date.now() + 99 * DAY), 0);
});

test('Testdaten löschen: nur nach „ja“, nie im Testbetrieb, Live-Datenbank bleibt', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'shell-'));
  fs.mkdirSync(path.join(dir, 'backups')); fs.mkdirSync(path.join(dir, 'outbox'));
  const live = ['tickets.db', 'tickets.db-wal', 'backups/tickets-2026-12-04-100000.db'];
  const testFiles = ['tickets-test.db', 'tickets-test.db-wal', 'backups/tickets-test-2026-12-04-100000.db', 'outbox/a.eml'];
  for (const f of [...live, ...testFiles]) fs.writeFileSync(path.join(dir, f), 'x');
  const run = (input, env = {}) => spawnSync(process.execPath, ['scripts/delete-testdata.js'], { cwd: path.join(__dirname, '..'), input, encoding: 'utf8', env: { PATH: process.env.PATH, JT_NO_ENV_FILE: '1', DATA_DIR: dir, ...env } });
  const left = (files) => files.filter((f) => fs.existsSync(path.join(dir, f)));
  assert.equal(run('ja\nja\n', { STRIPE_SECRET_KEY: 'sk_test_x' }).status, 1);
  run('nein\n\n');
  run('');
  assert.deepEqual(left(testFiles), testFiles);
  run('ja\nnein\n');
  assert.deepEqual(left(testFiles), ['outbox/a.eml']);
  run('ja\n');
  assert.deepEqual(left(testFiles), []);
  assert.deepEqual(left(live), live);
});

test('AGB als PDF', async () => {
  const pdf = await agbPdf();
  assert.ok(pdf.subarray(0, 4).toString() === '%PDF' && pdf.length > 10000);
});
