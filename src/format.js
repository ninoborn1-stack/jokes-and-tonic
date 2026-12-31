const config = require('./config');

const euro = (cents) => (cents / 100).toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });

const WEEKDAYS = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];
function dateLong(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const wd = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${wd}, ${String(d).padStart(2, '0')}.${String(m).padStart(2, '0')}.${y}`;
}

function typeLabel(type) {
  if (type === 'guest') return 'Gästeliste';
  return config.ticketTypes.find((t) => t.id === type)?.label || type;
}

const seatsOf = (type) => config.ticketTypes.find((t) => t.id === type)?.seats || 1;

/**
 * Belegzeilen einer Bestellung: pro Ticketart Anzahl und Betrag. Rudeltickets werden als Paket gezählt
 * („1 × Rudelticket (4 Personen)“), obwohl jede Person einen eigenen Ticket-Eintrag mit QR-Code hat.
 */
function orderLines(tickets) {
  const map = new Map();
  for (const t of tickets) {
    const l = map.get(t.type) || { type: t.type, seats: 0, cents: 0 };
    l.seats++; l.cents += t.price_cents ?? t.price ?? 0;
    map.set(t.type, l);
  }
  return [...map.values()].map((l) => {
    const seats = seatsOf(l.type);
    return { ...l, qty: Math.ceil(l.seats / seats), label: seats > 1 ? `${typeLabel(l.type)} (${seats} Personen)` : typeLabel(l.type) };
  });
}

/** Beschriftung pro Ticket, z. B. „Rudelticket · Person 2 von 4“. */
function ticketLabels(tickets) {
  const seen = {};
  return tickets.map((t) => {
    const seats = seatsOf(t.type);
    if (seats === 1) return typeLabel(t.type);
    seen[t.type] = (seen[t.type] || 0) + 1;
    return `${typeLabel(t.type)} · Person ${((seen[t.type] - 1) % seats) + 1} von ${seats}`;
  });
}

/** Enthaltene Umsatzsteuer eines Bruttobetrags in Cent (Satz aus config.vatRate). */
function vatCents(totalCents, rate = config.vatRate) {
  return Math.round((totalCents * rate) / (100 + rate));
}

/** USt-Hinweis für Belege und Ticket-Mail. */
function taxNote(totalCents) {
  if (config.kleinunternehmer) return 'Gemäß § 19 UStG wird keine Umsatzsteuer berechnet.';
  return `Gesamtbetrag inkl. ${config.vatRate} % USt.: ${euro(vatCents(totalCents))}`;
}

function organizerLine() {
  const o = config.organizer;
  return `Veranstalterin: ${o.name} (${o.stageName}), ${o.street}, ${o.city} · Steuernummer ${o.taxNumber}`;
}

/** Ort eines Termins, z. B. „KamPBar, Kamp 25, 33098 Paderborn“. */
const venueOf = (ev) => ev?.venue || `${config.event.venue}, ${config.event.address}`;

/** Rechtstexte für Mails und PDF. */
const legalLinks = () => [['Impressum', 'impressum'], ['Datenschutz', 'datenschutz'], ['AGB', 'agb']].map(([label, path]) => ({ label, url: `${config.baseUrl}/${path}` }));

const NO_WITHDRAWAL = 'Kein Widerrufsrecht: Die Bestellung kann nicht widerrufen werden (§ 312g Abs. 2 Nr. 9 BGB).';

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Woher der Rabatt einer Bestellung kommt, für Belege und Stripe. */
const discountLabel = (order) => (order.discount_kind === 'voucher' ? 'Gutschein' : 'Newsletter-Rabatt');

/** Kurze Bestellnummer für Belege. Der volle Wert ist der geheime Link zur Bestellung. */
const orderNo = (id) => id.slice(0, 8);

module.exports = { discountLabel, venueOf, legalLinks, NO_WITHDRAWAL, orderNo, euro, dateLong, typeLabel, escapeHtml, taxNote, organizerLine, vatCents, orderLines, ticketLabels, seatsOf };
