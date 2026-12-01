// Baut eine statische Vorschau der Startseite für GitHub Pages nach dist/.
// Ohne Server: Termine kommen aus demo-events.json, Bestellen ist deaktiviert.
const fs = require('fs');
const path = require('path');
const config = require('../src/config');

const root = path.join(__dirname, '..');
const src = path.join(root, 'public');
const out = path.join(root, 'dist');
const serverOnly = new Set(['admin.html', 'scan.html', 'scan.js', 'order.html', 'vendor']);

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out);
for (const name of fs.readdirSync(src)) {
  if (serverOnly.has(name) || name.startsWith('.')) continue;
  fs.cpSync(path.join(src, name), path.join(out, name), { recursive: true });
}

// Beispielbelegung, damit die Vorschau lebendig aussieht
const sold = [19, 8, 3, 0, 0, 0];
const typeSold = { early: [15, 8, 3, 0, 0, 0], reduced: [4, 0, 0, 0, 0, 0] };
const events = config.events.slice(0, 6).map((ev, i) => {
  const remaining = config.event.capacity - sold[i];
  return {
    id: ev.id, date: ev.date, doors: ev.doors, start: ev.start, cancelled: false, salesOpen: true,
    remaining, capacity: config.event.capacity, soldOut: remaining === 0,
    types: config.ticketTypes.map((t) => ({
      id: t.id, label: t.label, price: t.price, note: t.note, limit: t.limitPerEvent || null,
      seats: t.seats || 1, icon: t.icon || null,
      remaining: Math.floor((t.limitPerEvent ? Math.min(remaining, t.limitPerEvent - (typeSold[t.id]?.[i] || 0)) : remaining) / (t.seats || 1)),
    })),
  };
});

fs.writeFileSync(path.join(out, 'demo-events.json'), JSON.stringify({
  event: config.event,
  boxOffice: config.boxOffice,
  maxTicketsPerOrder: config.maxTicketsPerOrder,
  kleinunternehmer: config.kleinunternehmer,
  vatRate: config.vatRate,
  discount: (({ enabled, percent, appliesTo, notCombinableWith, maxTicketsPerCode }) => ({ enabled, percent, appliesTo, notCombinableWith, maxTicketsPerCode }))(config.newsletterDiscount),
  payments: [{ id: 'paypal', label: 'PayPal' }, { id: 'stripe', label: 'Kreditkarte, Apple Pay, Google Pay' }],
  events,
}, null, 2));
fs.writeFileSync(path.join(out, '.nojekyll'), '');

// Versionsnummer an CSS/JS hängen, damit Browser nach einem Update nicht die alte Datei aus dem Cache nehmen
const version = (process.env.GITHUB_SHA || Date.now().toString(36)).slice(0, 8);
for (const name of fs.readdirSync(out).filter((n) => n.endsWith('.html'))) {
  const file = path.join(out, name);
  const html = fs.readFileSync(file, 'utf8').replace(/(href|src)="(styles\.css|app\.js|site-config\.js)"/g, `$1="$2?v=${version}"`);
  fs.writeFileSync(file, html);
}
console.log(`Vorschau gebaut: ${out}`);
