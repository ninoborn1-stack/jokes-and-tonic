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

/**
 * USt-Hinweis für Belege. Solange `kleinunternehmer` in config.js null ist, kommt ein sichtbarer Platzhalter.
 */
function taxNote(totalCents) {
  if (config.kleinunternehmer === true) return 'Gemäß § 19 UStG wird keine Umsatzsteuer berechnet.';
  if (config.kleinunternehmer === false) return `Im Gesamtbetrag sind 7 % USt. enthalten (${euro(Math.round((totalCents * 7) / 107))}).`;
  return '[PLATZHALTER Umsatzsteuer: Kleinunternehmerin ja/nein noch offen]';
}

function organizerLine() {
  const o = config.organizer;
  return `Veranstalterin: ${o.name} (${o.stageName}), ${o.street}, ${o.city} · Steuernummer ${o.taxNumber}`;
}

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

module.exports = { euro, dateLong, typeLabel, escapeHtml, taxNote, organizerLine };
