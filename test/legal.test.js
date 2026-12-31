// Rechtstexte: keine Platzhalter, auf jeder Seite, in Mails und im PDF verlinkt, keine Dateien von Drittservern.
require('./clock');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jt-recht-'));
Object.assign(process.env, { JT_NO_ENV_FILE: '1', DATA_DIR: tmp, BASE_URL: 'https://jokesandtonic.de' });
const { ticketMailHtml } = require('../src/mailer');
const { ticketsPdf } = require('../src/pdf');

const dir = path.join(__dirname, '../public');
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
const pages = fs.readdirSync(dir).filter((f) => f.endsWith('.html'));
const order = {
  id: 'abcdefghijklmnop', name: 'Test', email: 'a@example.com', total_cents: 1999, discount_cents: 0,
  event: { id: '2027-01-07', date: '2027-01-07', doors: '18:30', start: '19:30', start_utc: '2027-01-07T18:30:00Z' },
  tickets: [{ id: 'AAAAAAAAAAAAAAAA', type: 'reduced', price_cents: 1999 }],
};

test('Rechtstexte sind fertig: keine Platzhalter, Stand-Datum, aktuelle Gesetze', () => {
  for (const f of ['impressum.html', 'datenschutz.html', 'agb.html']) {
    const html = read(f);
    assert.doesNotMatch(html, /class="todo"|OFFEN|ENTWURF|TODO|\bTMG\b|ec\.europa\.eu/, f);
    assert.match(html, /Stand: \d\d\.\d\d\.20\d\d/, f);
  }
});

test('Kein Gmail mehr, Datenschutz trennt Besucher und Team, Line-up nur über Instagram', () => {
  for (const f of pages.concat(['site-config.js', 'app.js'])) assert.doesNotMatch(read(f), /gmail|googlemail/i, f);
  const ds = read('datenschutz.html');
  assert.doesNotMatch(ds, /<h3>Google/);
  for (const c of ['jt_admin', 'jt_scan', 'jt_cam']) assert.match(ds, new RegExp(`<b>${c}</b>`));
  assert.match(ds, /Externe Links/);
  assert.match(ds, /IP-Adressen im Arbeitsspeicher/);
  const idx = read('index.html');
  assert.match(idx, /id="lineup-ig" href="https:\/\/www\.instagram\.com\//);
  for (const f of ['index.html', 'datenschutz.html', 'app.js', 'site-config.js']) assert.doesNotMatch(read(f), /spotifind/i, f);
  assert.match(idx, /<span>Ungefiltert<\/span> <span class="o">lustig\.<\/span>/);
  assert.doesNotMatch(idx, /13\.05\./, 'keine festen Termine im Text');
});

test('Jede Seite verlinkt Impressum, Datenschutz und AGB im Footer und lädt nichts von Drittservern', () => {
  for (const f of pages) {
    const footer = read(f).match(/<footer[\s\S]*<\/footer>/)?.[0] || '';
    for (const p of ['impressum', 'datenschutz', 'agb']) assert.match(footer, new RegExp(`href="/?${p}(\\.html)?"`), `${f}: ${p}`);
    assert.doesNotMatch(read(f), /<(script|img|iframe|link)[^>]+(src|href)="(https?:)?\/\//, f);
  }
  assert.doesNotMatch(read('styles.css'), /url\(['"]?(https?:)?\/\/|@import/);
});

test('Checkout, Ticket-Mail und PDF: Rechtstexte verlinkt, Hinweis auf fehlendes Widerrufsrecht', async () => {
  const checkout = read('index.html').match(/<form class="ticket-grid"[\s\S]*?<\/form>/)[0];
  const mail = ticketMailHtml(order);
  const pdf = (await ticketsPdf(order)).toString('latin1');
  assert.equal(pdf.match(/\/Type \/Page\b(?!s)/g).length, 1); // passt weiter auf eine Seite
  for (const p of ['impressum', 'datenschutz', 'agb']) {
    assert.ok(checkout.includes(`href="${p}.html"`), p);
    assert.ok(mail.includes(`https://jokesandtonic.de/${p}"`), p);
    assert.ok(pdf.includes(`https://jokesandtonic.de/${p}`), p);
  }
  for (const s of [checkout, mail]) assert.match(s, /§ 312g Abs\. 2 Nr\. 9 BGB/);
});
