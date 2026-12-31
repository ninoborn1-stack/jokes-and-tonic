// Gutschein-Pakete im Admin: anlegen, ansehen, deaktivieren, löschen, CSV.
// Wie ein Code eingelöst und verrechnet wird, steht in src/store.js (priceOrder, markPaid, markRefunded).
const crypto = require('crypto');
const config = require('./config');
const { db, tx } = require('./db');
const store = require('./store');
const { euro, dateLong, typeLabel, orderNo } = require('./format');

const { UserError, nowIso, newId, typeById } = store;

const COUNTS = [10, 25, 50, 100];
const DEFAULT_TYPES = ['normal', 'reduced'];
const DEFAULT_MAX_TICKETS = 2;
const CHARS = store.CODE_CHARS.replace('L', ''); // ohne 0/O und 1/I/L
const RANDOM_LENGTH = 8; // 31^8 ≈ 850 Milliarden Möglichkeiten

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (d) => DATE_RE.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d);

function randomPart() {
  let s = '';
  for (let i = 0; i < RANDOM_LENGTH; i++) s += (i === RANDOM_LENGTH / 2 ? '-' : '') + CHARS[crypto.randomInt(CHARS.length)];
  return s; // z. B. K7MP-3XQR
}

/** „JT-“, „jt“ und „JT“ ergeben alle „JT-“. */
function cleanPrefix(raw) {
  const p = String(raw || '').trim().toUpperCase().replace(/-+$/, '');
  if (!p) return '';
  if (!/^[A-Z0-9][A-Z0-9-]{0,9}$/.test(p)) throw new UserError('Präfix: höchstens 10 Zeichen, nur Buchstaben A–Z, Ziffern und Bindestrich.');
  return `${p}-`;
}

/** Zahl mit Komma oder Punkt, z. B. „12,50“ → 1250 Cent. */
function parseCents(raw) {
  const s = String(raw ?? '').trim().replace(',', '.');
  return /^\d{1,5}(\.\d{1,2})?$/.test(s) ? Math.round(Number(s) * 100) : NaN;
}

function clean(input) {
  const b = input || {};
  const name = String(b.name || '').trim().slice(0, 100);
  if (!name) throw new UserError('Bitte gib dem Paket einen Namen.');
  const count = Number(b.count);
  if (!COUNTS.includes(count)) throw new UserError(`Anzahl: bitte ${COUNTS.slice(0, -1).join(', ')} oder ${COUNTS.at(-1)} wählen.`);

  if (!['percent', 'amount'].includes(b.kind)) throw new UserError('Bitte wähle Prozent oder Euro-Betrag.');
  const value = b.kind === 'percent' ? Number(b.value || NaN) : parseCents(b.value);
  if (b.kind === 'percent' && !(Number.isInteger(value) && value >= 1 && value <= 100)) throw new UserError('Rabatt: bitte eine ganze Zahl von 1 bis 100 Prozent.');
  if (b.kind === 'amount' && !(value >= 1)) throw new UserError('Rabatt: bitte einen Betrag in Euro angeben, z. B. 10 oder 12,50.');

  const valid_from = String(b.valid_from || ''); const valid_until = String(b.valid_until || '');
  if (!validDate(valid_from) || !validDate(valid_until)) throw new UserError('Bitte gib an, von wann bis wann die Codes gelten.');
  if (valid_until < valid_from) throw new UserError('„Gültig bis“ liegt vor „Gültig von“.');
  if (valid_until < store.berlinToday()) throw new UserError('„Gültig bis“ liegt in der Vergangenheit.');

  const max_tickets = Number(b.max_tickets ?? DEFAULT_MAX_TICKETS);
  if (!Number.isInteger(max_tickets) || max_tickets < 1 || max_tickets > config.maxTicketsPerOrder) throw new UserError(`Max. Tickets pro Bestellung: bitte 1 bis ${config.maxTicketsPerOrder}.`);

  const types = b.types === undefined ? DEFAULT_TYPES : [...new Set([].concat(b.types))];
  if (!types.length) throw new UserError('Bitte wähle mindestens eine Ticketart.');
  if (types.some((t) => !typeById[t])) throw new UserError('Unbekannte Ticketart.');
  // Schon beim Anlegen prüfen, damit niemand unbrauchbare Codes verteilt
  for (const t of types) {
    const { price } = typeById[t];
    const rest = price - (b.kind === 'percent' ? Math.round((price * value) / 100) : Math.min(value, price));
    if (rest > 0 && rest < store.MIN_PAYMENT_CENTS) {
      throw new UserError(`Mit diesem Rabatt kostet ${typeLabel(t)} noch ${euro(rest)}. Unter ${euro(store.MIN_PAYMENT_CENTS)} ist keine Zahlung möglich. Nimm 100 % oder einen kleineren Rabatt.`);
    }
  }

  const events = b.events == null ? null : [...new Set([].concat(b.events))];
  if (events && !events.length) throw new UserError('Bitte wähle mindestens einen Termin oder „Alle Termine“.');
  if (events?.some((id) => !store.getEvent(String(id)))) throw new UserError('Termin nicht gefunden.');
  return { name, count, kind: b.kind, value, valid_from, valid_until, max_tickets, types, events, prefix: cleanPrefix(b.prefix) };
}

function createBatch(input) {
  const v = clean(input);
  return tx(() => {
    const id = newId(9);
    db.prepare(`INSERT INTO voucher_batches (id, name, kind, value, valid_from, valid_until, max_tickets, types, events, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, v.name, v.kind, v.value, v.valid_from, v.valid_until, v.max_tickets, JSON.stringify(v.types), v.events && JSON.stringify(v.events), nowIso());
    const taken = new Set(db.prepare(`SELECT replace(code, '-', '') AS c FROM discount_codes`).all().map((r) => r.c));
    const ins = db.prepare('INSERT INTO discount_codes (code, batch_id, created_at) VALUES (?, ?, ?)');
    for (let n = 0; n < v.count;) {
      const code = v.prefix + randomPart();
      const plain = code.replace(/-/g, '');
      if (taken.has(plain)) continue;
      taken.add(plain);
      ins.run(code, id, nowIso());
      n++;
    }
    return getBatch(id);
  });
}

const BATCH_SQL = `SELECT b.*, (SELECT COUNT(*) FROM discount_codes c WHERE c.batch_id = b.id) AS total,
  (SELECT COUNT(*) FROM discount_codes c WHERE c.batch_id = b.id AND c.used_at IS NOT NULL) AS used FROM voucher_batches b`;

function view(b) {
  const today = store.berlinToday();
  const events = b.events && JSON.parse(b.events);
  return {
    id: b.id, name: b.name, total: b.total, used: b.used, active: !!b.active,
    discount: b.kind === 'percent' ? `${b.value} %${b.value === 100 ? ' (Freikarte)' : ''}` : `${euro(b.value)} pro Bestellung`,
    validFrom: b.valid_from, validUntil: b.valid_until, expired: today > b.valid_until, upcoming: today < b.valid_from,
    maxTickets: b.max_tickets, types: JSON.parse(b.types).map(typeLabel),
    events: events && events.map((id) => { const e = store.getEvent(id); return e ? dateLong(e.date) : `${id} (gelöscht)`; }),
    createdAt: b.created_at,
  };
}

const listBatches = () => db.prepare(`${BATCH_SQL} ORDER BY b.created_at DESC, b.rowid DESC`).all().map(view);

/** Paket mit allen Codes. */
function getBatch(id) {
  const b = db.prepare(`${BATCH_SQL} WHERE b.id = ?`).get(String(id));
  if (!b) throw new UserError('Paket nicht gefunden.', 404);
  const codes = db.prepare('SELECT code, active, used_at, used_order_id FROM discount_codes WHERE batch_id = ? ORDER BY rowid').all(b.id);
  return {
    ...view(b),
    codes: codes.map((c) => ({ code: c.code, active: !!c.active, usedAt: c.used_at, orderId: c.used_order_id, orderNo: c.used_order_id && orderNo(c.used_order_id) })),
  };
}

function setBatchActive(id, active) {
  if (!db.prepare('UPDATE voucher_batches SET active = ? WHERE id = ?').run(active ? 1 : 0, String(id)).changes) throw new UserError('Paket nicht gefunden.', 404);
}

function setCodeActive(id, code, active) {
  const c = db.prepare('SELECT used_at FROM discount_codes WHERE batch_id = ? AND code = ?').get(String(id), String(code));
  if (!c) throw new UserError('Code nicht gefunden.', 404);
  if (c.used_at) throw new UserError('Dieser Code ist schon eingelöst.', 409);
  db.prepare('UPDATE discount_codes SET active = ? WHERE code = ?').run(active ? 1 : 0, String(code));
}

/** Löschen nur, solange kein Code eingelöst ist und keiner in einer offenen Bestellung steckt. */
function deleteBatch(id) {
  tx(() => {
    const b = getBatch(id);
    if (b.used) throw new UserError('Aus diesem Paket wurde schon ein Code eingelöst. Löschen geht nicht mehr, nur Deaktivieren.', 409);
    const open = db.prepare(`SELECT 1 FROM orders o WHERE o.discount_code IN (SELECT code FROM discount_codes WHERE batch_id = ?) AND ${store.HELD_SQL}`).get(b.id, nowIso());
    if (open) throw new UserError('Ein Code aus diesem Paket steckt gerade in einer offenen Bestellung. Bitte später noch einmal versuchen oder das Paket deaktivieren.', 409);
    db.prepare('DELETE FROM discount_codes WHERE batch_id = ?').run(b.id);
    db.prepare('DELETE FROM voucher_batches WHERE id = ?').run(b.id);
  });
}

const hasBatches = () => !!db.prepare('SELECT 1 FROM voucher_batches WHERE active = 1 LIMIT 1').get();

/** Auswahl und Vorgaben für das Formular im Admin. */
function formOptions() {
  return {
    counts: COUNTS, maxTickets: DEFAULT_MAX_TICKETS, maxTicketsLimit: config.maxTicketsPerOrder, today: store.berlinToday(),
    types: config.ticketTypes.map((t) => ({ id: t.id, label: t.label, checked: DEFAULT_TYPES.includes(t.id) })),
    events: store.allEvents().filter((e) => e.start_utc > nowIso() && e.status !== 'cancelled').map((e) => ({ id: e.id, label: dateLong(e.date) })),
  };
}

module.exports = { createBatch, listBatches, getBatch, setBatchActive, setCodeActive, deleteBatch, hasBatches, formOptions };
