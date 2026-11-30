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

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

module.exports = { euro, dateLong, typeLabel, escapeHtml, taxNote, organizerLine, vatCents };
