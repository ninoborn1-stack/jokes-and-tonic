// Newsletter über Brevo (nachgestellt): Double-Opt-in, doppelte Anmeldung, Fehler von Brevo, Rabattcode, Diagnose.
require('./clock');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jt-news-'));
Object.assign(process.env, {
  JT_NO_ENV_FILE: '1', DATA_DIR: tmp, ADMIN_PASSWORD: 'adminpw', PAYMENT_PROVIDERS: 'mock', BASE_URL: 'https://jokesandtonic.de',
  BREVO_API_KEY: 'geheimer-key', BREVO_LIST_ID: '3', BREVO_DOI_TEMPLATE_ID: '1',
});

const app = require('../server');
const mailer = require('../src/mailer');
const { db } = require('../src/db');

const DOI = 'POST /contacts/doubleOptinConfirmation';
const realFetch = globalThis.fetch;
const realError = console.error;
let server; let base; let calls; let answers; let logged;

const reply = (status, body) => new Response(status === 204 ? null : JSON.stringify(body ?? {}), { status });
const signup = (email) => fetch(`${base}/api/newsletter`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, consent: true }) });
const called = (key) => calls.filter((c) => c.key === key);
const confirmPage = async (url) => (await fetch(url.replace('https://jokesandtonic.de', base))).text();
const linkIn = (mail) => mail.textContent.match(/https:\S+\/newsletter\/bestaetigt\/\S+/)[0];

before(async () => {
  console.error = (...a) => logged.push(a.join(' '));
  globalThis.fetch = async (url, opts = {}) => {
    if (!String(url).startsWith('https://api.brevo.com/v3')) return realFetch(url, opts);
    const key = `${opts.method} ${String(url).slice('https://api.brevo.com/v3'.length)}`;
    calls.push({ key, body: opts.body && JSON.parse(opts.body) });
    if (answers[key]) return reply(...answers[key]);
    return key.startsWith('GET /contacts/') ? reply(404, { code: 'document_not_found' }) : reply(201, { messageId: 'x' });
  };
  server = app.listen(0);
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(() => { calls = []; answers = {}; logged = []; });
after(() => { server.close(); globalThis.fetch = realFetch; console.error = realError; fs.rmSync(tmp, { recursive: true, force: true }); });

test('Anmeldung: IDs als Zahlen, nach der Bestätigung kommt genau ein Rabattcode per Mail', async () => {
  assert.equal((await signup('neu@example.com')).status, 200);
  const [doi] = called(DOI);
  const url = doi.body.redirectionUrl;
  assert.deepEqual(doi.body, { email: 'neu@example.com', includeListIds: [3], templateId: 1, redirectionUrl: url });
  assert.match(url, /^https:\/\/jokesandtonic\.de\/newsletter\/bestaetigt\/[\w-]{20,}$/);
  assert.equal(called('POST /smtp/email').length, 0); // die Bestätigungsmail kommt von Brevo
  assert.equal(db.prepare('SELECT COUNT(*) n FROM discount_codes').get().n, 0); // Code erst nach der Bestätigung
  assert.deepEqual(logged, []); // ein unbekannter Kontakt (404) ist kein Fehler

  const page = await confirmPage(url);
  const { code } = db.prepare('SELECT code FROM discount_codes WHERE email = ?').get('neu@example.com');
  assert.ok(page.includes(code));
  assert.deepEqual(called('POST /contacts')[0].body.listIds, [3]);
  await confirmPage(url);
  const mails = called('POST /smtp/email');
  assert.equal(mails.length, 1);
  assert.equal(mails[0].body.to[0].email, 'neu@example.com');
  assert.ok(mails[0].body.textContent.includes(code));
  assert.equal(called('POST /contacts').length, 1); // ein alter Link meldet niemanden erneut an
});

test('Schon angemeldet: gleiche Antwort, eigene Mail, derselbe Code', async () => {
  answers['GET /contacts/neu%40example.com'] = [200, { listIds: [3] }];
  const r = await signup('neu@example.com');
  assert.deepEqual([r.status, await r.json()], [200, { ok: true, demo: false }]);
  assert.equal(called(DOI).length, 0);
  const before = db.prepare('SELECT code FROM discount_codes WHERE email = ?').get('neu@example.com').code;
  assert.ok((await confirmPage(linkIn(called('POST /smtp/email')[0].body))).includes(before));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM discount_codes').get().n, 1);
});

test('Brevo lehnt die Vorlage ab: Anmeldung klappt trotzdem, Fehler steht ohne Key und Adresse im Log und im Admin', async () => {
  answers[DOI] = [400, { code: 'invalid_parameter', message: 'An active DOI template does not exist for fan@example.com' }];
  assert.equal((await signup('fan@example.com')).status, 200);
  const log = logged.join('\n');
  assert.match(log, /doubleOptinConfirmation → Brevo 400: .*An active DOI template does not exist/);
  assert.doesNotMatch(log, /geheimer-key|fan@example\.com/);
  assert.match(await confirmPage(linkIn(called('POST /smtp/email')[0].body)), /JT-[A-Z2-9]{6}/);
  assert.equal(called('POST /contacts')[0].body.email, 'fan@example.com');

  assert.equal((await fetch(`${base}/api/admin/brevo`)).status, 401);
  const login = await fetch(`${base}/api/login/admin`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret: 'adminpw' }) });
  answers['GET /contacts/lists/3'] = [200, { name: 'Newsletter' }];
  answers['GET /smtp/templates/1'] = [200, { name: 'DOI', isActive: true, doiTemplate: false, htmlContent: '<a href="{{ doubleoptin }}">' }];
  const d = await (await fetch(`${base}/api/admin/brevo`, { headers: { Cookie: login.headers.get('set-cookie').split(';')[0] } })).json();
  assert.deepEqual(d.checks.map((c) => c.ok), [true, true, false, false]);
  assert.match(d.errors[0].message, /Brevo 400/);
});

test('Rabattcode-Mail scheitert: Code steht auf der Seite, der nächste Aufruf schickt ihn', async () => {
  await signup('pech@example.com');
  const url = called(DOI)[0].body.redirectionUrl;
  answers['POST /smtp/email'] = [500, { message: 'kaputt' }];
  assert.match(await confirmPage(url), /ließ sich gerade nicht verschicken/);
  answers = {};
  assert.match(await confirmPage(url), /auch per Mail geschickt/);
});

test('Geht gar keine Mail raus, erfährt es die Person', async () => {
  answers[DOI] = [401, { message: 'x' }];
  answers['POST /smtp/email'] = [401, { message: 'x' }];
  assert.equal((await signup('aus@example.com')).status, 500);
  assert.ok(mailer.brevoErrors.length <= 10);
});
