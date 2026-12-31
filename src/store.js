const crypto = require('crypto');
const config = require('./config');
const { db, tx } = require('./db');
const { typeLabel, seatsOf, euro, dateLong } = require('./format');

const nowIso = () => new Date().toISOString();
const newId = (bytes = 12) => crypto.randomBytes(bytes).toString('base64url');
const typeById = Object.fromEntries(config.ticketTypes.map((t) => [t.id, t]));

class UserError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

// Ein Ticket "belegt" einen Platz, wenn es bezahlt ist oder in einer noch laufenden Reservierung steckt.
// Mit Stripe-Session gilt die Reservierung, bis Stripe bestätigt, dass nicht mehr bezahlt werden kann.
const HELD_SQL = `o.status = 'pending' AND (o.stripe_session IS NOT NULL OR o.expires_at > ?)`;
const OCCUPIED_SQL = `
  SELECT COUNT(*) AS n FROM tickets t JOIN orders o ON o.id = t.order_id
  WHERE t.event_id = ? AND (t.status = 'valid' OR (t.status = 'pending' AND ${HELD_SQL}))`;

function occupied(eventId, type) {
  const sql = type ? `${OCCUPIED_SQL} AND t.type = ?` : OCCUPIED_SQL;
  const args = type ? [eventId, nowIso(), type] : [eventId, nowIso()];
  return db.prepare(sql).get(...args).n;
}

function getEvent(id) {
  return db.prepare('SELECT * FROM events WHERE id = ?').get(id);
}

// Status eines Termins: draft (Entwurf), on_sale (im Verkauf), sold_out (manuell ausverkauft),
// closed (Online-Verkauf geschlossen, Abendkasse geht weiter), cancelled (abgesagt)
const STATUS = { draft: 'Entwurf', on_sale: 'Im Verkauf', sold_out: 'Ausverkauft (manuell)', closed: 'Verkauf geschlossen', cancelled: 'Abgesagt' };

/** Kontingent einer Ticketart an diesem Termin (null = nur die Kapazität zählt). */
function limitFor(ev, t) {
  if (t.id === 'early') return ev.early_limit ?? t.limitPerEvent ?? null;
  if (t.id === 'reduced') return ev.reduced_limit ?? t.limitPerEvent ?? null;
  return t.limitPerEvent || null;
}

function salesOpen(ev) {
  if (!ev || ev.status !== 'on_sale' || ev.closed_at) return false;
  const close = new Date(ev.start_utc).getTime() - config.salesCloseMinutesBeforeStart * 60000;
  return Date.now() < close;
}

function availability(ev) {
  const sold = occupied(ev.id) + ev.door_sales;
  const capacity = ev.capacity ?? config.event.capacity;
  const remaining = Math.max(0, capacity - sold);
  const types = config.ticketTypes.map((t) => {
    const seats = t.seats || 1;
    const limit = limitFor(ev, t);
    let left = remaining;
    if (limit != null) left = Math.min(left, Math.max(0, limit - occupied(ev.id, t.id)));
    // remaining zählt hier gekaufte Tickets: ein Rudelticket braucht 4 freie Plätze
    return {
      id: t.id, label: t.label, price: t.price, note: t.note ? t.note.replace('{n}', limit ?? '') : null, limit,
      seats, icon: t.icon || null, remaining: Math.floor(left / seats),
    };
  });
  return { remaining, capacity, soldOut: remaining === 0 || ev.status === 'sold_out', types };
}

function publicEvent(ev) {
  return {
    id: ev.id, date: ev.date, doors: ev.doors, start: ev.start, venue: ev.venue, note: ev.note || null,
    cancelled: ev.status === 'cancelled', closed: !!ev.closed_at, salesOpen: salesOpen(ev), ...availability(ev),
  };
}

/** Kommende Termine für die Startseite: ohne Entwürfe, vergangene fallen automatisch weg. */
function upcomingEvents(limit = 12) {
  const rows = db.prepare(`SELECT * FROM events WHERE start_utc > ? AND status <> 'draft' ORDER BY start_utc LIMIT ?`).all(nowIso(), limit);
  return rows.map(publicEvent);
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// ---------- Rabattcodes (Newsletter und Gutscheine) ----------

const DC = config.newsletterDiscount;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // ohne 0/O und 1/I
const normCode = (c) => String(c || '').trim().toUpperCase().replace(/\s+/g, '');

function newCode() {
  let rnd = '';
  for (let i = 0; i < 6; i++) rnd += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
  return `${DC.codePrefix}-${rnd}`;
}

const listLabels = (ids) => ids.map((id) => typeById[id]?.label || id).join(' und ');
const NOT_COMBINABLE_TEXT = { early: 'Early-Bird-Tickets', group: 'dem Rudelticket' };

const berlinToday = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
const dateShort = (iso) => iso.split('-').reverse().join('.');
const MIN_PAYMENT_CENTS = 50; // kleinster Betrag, den Stripe in Euro annimmt

/** Sucht einen Code samt Paket. Bei Gutscheinen dürfen die Bindestriche fehlen. */
function findCode(code) {
  const sql = `SELECT c.*, b.kind, b.value, b.valid_from, b.valid_until, b.max_tickets, b.types, b.events, b.active AS batch_active
    FROM discount_codes c LEFT JOIN voucher_batches b ON b.id = c.batch_id WHERE`;
  return db.prepare(`${sql} c.code = ?`).get(code)
    || db.prepare(`${sql} c.batch_id IS NOT NULL AND replace(c.code, '-', '') = ?`).get(code.replace(/-/g, ''));
}

/** Regeln eines Codes: Newsletter-Codes aus der Config, Gutscheine aus ihrem Paket. */
function codeRules(row) {
  if (!row.batch_id) {
    return { kind: 'percent', value: row.percent, types: DC.appliesTo, blocked: DC.notCombinableWith || [], maxTickets: DC.maxTicketsPerCode || null };
  }
  const types = JSON.parse(row.types);
  return { kind: row.kind, value: row.value, types, blocked: ['early', 'group'].filter((t) => !types.includes(t)), maxTickets: row.max_tickets };
}

/** Wirft, wenn ein Gutschein gerade nicht gilt (deaktiviert, Zeitraum, Termin). */
function assertVoucherValid(row, eventId) {
  if (!row.active || !row.batch_active) throw new UserError('Dieser Rabattcode ist nicht mehr aktiv.');
  const today = berlinToday();
  if (today < row.valid_from) throw new UserError(`Dieser Rabattcode gilt erst ab dem ${dateShort(row.valid_from)}.`);
  if (today > row.valid_until) throw new UserError(`Dieser Rabattcode ist abgelaufen. Er galt bis zum ${dateShort(row.valid_until)}.`);
  const only = row.events && JSON.parse(row.events);
  if (only && !only.includes(eventId)) {
    const dates = only.map(getEvent).filter(Boolean).map((e) => dateShort(e.date));
    throw new UserError(dates.length ? `Dieser Rabattcode gilt nur für ${dates.length === 1 ? 'den Termin' : 'die Termine'} am ${dates.join(', ')}.` : 'Dieser Rabattcode gilt für keinen aktuellen Termin.');
  }
}

/**
 * Rechnet die Preise einer Ticketauswahl aus, optional mit Rabattcode.
 * Liefert pro Ticket den Endpreis, damit Umsatz und Belege stimmen. Wirft UserError bei ungültigem Code.
 */
function priceOrder(wanted, codeRaw, eventId) {
  // Ein Ticket-Eintrag pro Platz. Beim Rudelticket wird der Paketpreis auf die Plätze verteilt (80 € → 4 × 20 €).
  const tickets = [];
  const units = []; // gekaufte Tickets: ein Rudelticket ist eine Einheit aus 4 Plätzen
  for (const w of wanted) {
    const { price } = typeById[w.type];
    const seats = seatsOf(w.type);
    for (let i = 0; i < w.qty; i++) {
      const unit = { type: w.type, price, seats: split(price, seats).map((p) => ({ type: w.type, price: p, discount: 0 })) };
      units.push(unit);
      tickets.push(...unit.seats);
    }
  }
  const subtotal = units.reduce((s, u) => s + u.price, 0);
  const code = normCode(codeRaw);
  if (!code) return { tickets, subtotal, discountCents: 0, total: subtotal, code: null, kind: null, percent: 0, applied: [] };

  const row = findCode(code);
  if (!DC.enabled && !row?.batch_id) throw new UserError('Rabattcodes sind gerade nicht aktiv.');
  if (!row) throw new UserError('Diesen Rabattcode gibt es nicht. Bitte prüf die Schreibweise.');
  if (row.used_at) throw new UserError('Dieser Rabattcode wurde schon eingelöst.');
  if (row.batch_id) assertVoucherValid(row, eventId);
  const busy = db.prepare(`SELECT 1 FROM orders o WHERE o.discount_code = ? AND ${HELD_SQL}`).get(row.code, nowIso());
  if (busy) throw new UserError(`Dieser Rabattcode steckt gerade in einer offenen Bestellung. Versuch es in ${config.reservationMinutes} Minuten noch einmal.`, 409);
  const rules = codeRules(row);
  const blocked = wanted.find((w) => rules.blocked.includes(w.type));
  if (blocked) {
    throw new UserError(`Der Rabattcode lässt sich nicht mit ${NOT_COMBINABLE_TEXT[blocked.type] || typeById[blocked.type].label} kombinieren.`);
  }
  let eligible = units.filter((u) => rules.types.includes(u.type)).sort((a, b) => b.price - a.price);
  if (!eligible.length) throw new UserError(`Der Rabattcode gilt nur für ${listLabels(rules.types)}.`);
  if (rules.maxTickets) eligible = eligible.slice(0, rules.maxTickets);
  const offs = rules.kind === 'percent'
    ? eligible.map((u) => Math.round((u.price * rules.value) / 100))
    : shareAmount(rules.value, eligible.map((u) => u.price));
  let discountCents = 0;
  const byType = {};
  eligible.forEach((u, i) => {
    const off = offs[i];
    split(off, u.seats.length).forEach((o, k) => { u.seats[k].price -= o; u.seats[k].discount = o; });
    discountCents += off;
    byType[u.type] = byType[u.type] || { type: u.type, label: typeById[u.type].label, count: 0, cents: 0 };
    byType[u.type].count++;
    byType[u.type].cents += off;
  });
  const total = subtotal - discountCents;
  if (total > 0 && total < MIN_PAYMENT_CENTS) {
    throw new UserError(`Mit diesem Code blieben nur ${euro(total)} übrig. Beträge unter ${euro(MIN_PAYMENT_CENTS)} lassen sich nicht online bezahlen. Bitte wähl andere Tickets.`);
  }
  // applied: auf welche Tickets der Rabatt angerechnet wurde (für die Anzeige im Checkout)
  return { tickets, subtotal, discountCents, total, code: row.code, kind: row.batch_id ? 'voucher' : null,
    percent: rules.kind === 'percent' ? rules.value : null, applied: Object.values(byType), appliesTo: rules.types, maxTickets: rules.maxTickets };
}

/** Teilt einen Betrag auf n Plätze, der Rest geht auf den ersten. */
function split(cents, n) {
  const base = Math.floor(cents / n);
  return Array.from({ length: n }, (_, k) => base + (k === 0 ? cents - base * n : 0));
}

/** Verteilt einen festen Betrag im Verhältnis der Preise, höchstens bis alles kostenlos ist. */
function shareAmount(amount, prices) {
  const sum = prices.reduce((s, p) => s + p, 0);
  const total = Math.min(amount, sum);
  const offs = prices.map((p) => Math.floor((total * p) / sum));
  let rest = total - offs.reduce((s, o) => s + o, 0);
  for (let i = 0; rest > 0; i = (i + 1) % offs.length) if (offs[i] < prices[i]) { offs[i]++; rest--; }
  return offs;
}

function parseItems(items) {
  const wanted = [];
  for (const [type, qtyRaw] of Object.entries(items || {})) {
    const qty = Number(qtyRaw);
    if (!typeById[type]) throw new UserError('Unbekannte Ticketart.');
    if (!Number.isInteger(qty) || qty < 0) throw new UserError('Ungültige Anzahl.');
    if (qty > 0) wanted.push({ type, qty });
  }
  return wanted;
}

/** Vorschau für das Codefeld im Checkout. */
function checkDiscount(code, items, eventId) {
  const wanted = parseItems(items);
  if (!wanted.length) throw new UserError('Bitte wähle zuerst deine Tickets.');
  const p = priceOrder(wanted, code, eventId);
  if (!p.code) throw new UserError('Bitte gib einen Rabattcode ein.');
  return { code: p.code, percent: p.percent, discountCents: p.discountCents, total: p.total, applied: p.applied, maxTickets: p.maxTickets, appliesTo: p.appliesTo };
}

/** Newsletter-Anmeldung vormerken. Der Token kommt in den Bestätigungslink. */
function createSignup(email) {
  email = String(email || '').trim().toLowerCase().slice(0, 200);
  if (!EMAIL_RE.test(email)) throw new UserError('Bitte gib eine gültige E-Mail-Adresse an.');
  const token = newId(24);
  db.prepare('INSERT INTO newsletter_signups (token, email, created_at) VALUES (?, ?, ?)').run(token, email, nowIso());
  return { token, email };
}

/**
 * Bestätigte Anmeldung (nach dem Double-Opt-in): legt den persönlichen Code an.
 * Pro E-Mail-Adresse gibt es genau einen Code, auch bei erneuter Anmeldung.
 */
function confirmSignup(token) {
  return tx(() => {
    const s = db.prepare('SELECT * FROM newsletter_signups WHERE token = ?').get(String(token || ''));
    if (!s) return null;
    if (!s.confirmed_at) db.prepare('UPDATE newsletter_signups SET confirmed_at = ? WHERE token = ?').run(nowIso(), s.token);
    let row = db.prepare('SELECT * FROM discount_codes WHERE email = ?').get(s.email);
    let created = false;
    if (!row && DC.enabled) {
      let code;
      do { code = newCode(); } while (db.prepare('SELECT 1 FROM discount_codes WHERE code = ?').get(code));
      db.prepare('INSERT INTO discount_codes (code, email, percent, created_at) VALUES (?, ?, ?, ?)').run(code, s.email, DC.percent, nowIso());
      row = db.prepare('SELECT * FROM discount_codes WHERE code = ?').get(code);
      created = true;
    }
    return { email: s.email, code: row || null, created, first: !s.confirmed_at };
  });
}

function markCodeSent(code) {
  db.prepare('UPDATE discount_codes SET sent_at = ? WHERE code = ?').run(nowIso(), code);
}

/**
 * Legt eine Bestellung mit Reservierung an. Prüfung + Anlegen passieren in einer Transaktion,
 * damit nie mehr als die Kapazität verkauft wird.
 */
function createOrder({ eventId, items, name, email, provider, discountCode }) {
  name = String(name || '').trim().slice(0, 120);
  email = String(email || '').trim().toLowerCase().slice(0, 200);
  if (name.length < 2) throw new UserError('Bitte gib deinen Namen an.');
  if (!EMAIL_RE.test(email)) throw new UserError('Bitte gib eine gültige E-Mail-Adresse an.');
  if (!config.paymentProviders.includes(provider)) throw new UserError('Unbekannte Zahlungsart.');

  const wanted = parseItems(items);
  const total = wanted.reduce((s, w) => s + w.qty * seatsOf(w.type), 0); // in Plätzen
  if (total === 0) throw new UserError('Bitte wähle mindestens ein Ticket.');
  if (total > config.maxTicketsPerOrder) {
    throw new UserError(`Maximal ${config.maxTicketsPerOrder} Plätze pro Bestellung${wanted.some((w) => seatsOf(w.type) > 1) ? ' (ein Rudelticket zählt 4)' : ''}.`);
  }

  return tx(() => {
    const ev = getEvent(eventId);
    if (!ev) throw new UserError('Termin nicht gefunden.', 404);
    if (!salesOpen(ev)) throw new UserError('Für diesen Termin ist der Online-Verkauf beendet.');
    const av = availability(ev);
    if (av.remaining === 0) throw new UserError('Leider ausverkauft.', 409);
    for (const w of wanted) {
      const t = av.types.find((x) => x.id === w.type);
      if (!t.limit && t.seats === 1) continue; // ohne eigenes Kontingent zählt nur die Platzprüfung unten
      if (w.qty > t.remaining) {
        if (t.remaining === 0 && t.seats > 1) throw new UserError(`${t.label} gibt es nur, solange noch ${t.seats} Plätze frei sind.`, 409);
        throw new UserError(t.remaining === 0 ? `${t.label} ist vergriffen.` : `${t.label}: nur noch ${t.remaining} verfügbar.`, 409);
      }
    }
    // erst pro Ticketart prüfen (klarere Meldung beim Rudelticket), dann die Plätze insgesamt
    if (total > av.remaining) {
      throw new UserError(`Es sind nur noch ${av.remaining} Plätze frei.`, 409);
    }

    const pricing = priceOrder(wanted, discountCode, ev.id);
    if (pricing.total === 0) provider = 'voucher'; // Freikarte: nichts zu bezahlen, server.js schließt sie ohne Stripe ab
    const id = newId(16);
    const created = nowIso();
    const expires = new Date(Date.now() + config.reservationMinutes * 60000).toISOString();
    db.prepare(`INSERT INTO orders (id, event_id, name, email, status, total_cents, provider, created_at, expires_at, discount_code, discount_cents, discount_kind)
                VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, ev.id, name, email, pricing.total, provider, created, expires, pricing.code, pricing.discountCents, pricing.kind);
    const ins = db.prepare(`INSERT INTO tickets (id, order_id, event_id, type, price_cents, discount_cents, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')`);
    for (const t of pricing.tickets) ins.run(newId(12), id, ev.id, t.type, t.price, t.discount);
    return getOrder(id);
  });
}

function getOrder(id) {
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(id ?? null);
  if (!o) return null;
  o.tickets = db.prepare('SELECT * FROM tickets WHERE order_id = ? ORDER BY rowid').all(id);
  o.event = getEvent(o.event_id);
  return o;
}

/**
 * Markiert eine Bestellung als bezahlt (idempotent). Kommt eine Zahlung erst nach Ablauf der
 * Reservierung an, werden die Tickets trotzdem ausgestellt; ist der Abend inzwischen voll,
 * wird das in der Notiz vermerkt, damit Helene manuell erstatten kann.
 */
function markPaid(orderId, { providerRef } = {}) {
  return tx(() => {
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    if (!o) throw new UserError('Bestellung nicht gefunden.', 404);
    if (o.status === 'paid') return { order: getOrder(orderId), changed: false };
    if (o.status === 'refunded') return { order: getOrder(orderId), changed: false };

    let note = o.note;
    const held = o.status === 'pending' && (o.stripe_session || new Date(o.expires_at) > new Date());
    if (!held) {
      const ev = getEvent(o.event_id);
      const count = db.prepare('SELECT COUNT(*) n FROM tickets WHERE order_id = ?').get(orderId).n;
      const freeNow = (ev.capacity ?? config.event.capacity) - (occupied(ev.id) + ev.door_sales);
      if (count > freeNow) note = `ÜBERBUCHT: Zahlung kam nach Ablauf der Reservierung (${count} Tickets, ${freeNow} frei). Bitte prüfen/erstatten.`;
    }
    db.prepare(`UPDATE orders SET status = 'paid', paid_at = ?, provider_ref = COALESCE(?, provider_ref), note = ? WHERE id = ?`)
      .run(nowIso(), providerRef || null, note || null, orderId);
    if (o.discount_code) {
      const r = db.prepare('UPDATE discount_codes SET used_order_id = ?, used_at = ? WHERE code = ? AND used_at IS NULL')
        .run(orderId, nowIso(), o.discount_code);
      if (r.changes === 0) {
        note = [note, `RABATTCODE ${o.discount_code} war bereits eingelöst. Bitte prüfen.`].filter(Boolean).join(' ');
        db.prepare('UPDATE orders SET note = ? WHERE id = ?').run(note, orderId);
      }
    }
    db.prepare(`UPDATE tickets SET status = 'valid' WHERE order_id = ?`).run(orderId);
    return { order: getOrder(orderId), changed: true };
  });
}

/** Gibt die Plätze einer unbezahlten Bestellung frei. Bezahlte Bestellungen bleiben unberührt. */
function cancelPending(orderId, status = 'cancelled') {
  tx(() => {
    db.prepare(`UPDATE orders SET status = ? WHERE id = ? AND status = 'pending'`).run(status, orderId);
    db.prepare(`UPDATE tickets SET status = 'void' WHERE order_id = ? AND status = 'pending'`).run(orderId);
  });
}

function attachSession(orderId, sessionId, expiresAt) {
  db.prepare('UPDATE orders SET stripe_session = ?, expires_at = ? WHERE id = ?').run(sessionId, expiresAt, orderId);
}

/** Unbezahlte Stripe-Bestellungen, deren Reservierung abgelaufen ist. */
function staleSessions() {
  return db.prepare(`SELECT id FROM orders WHERE status = 'pending' AND stripe_session IS NOT NULL AND expires_at <= ?`).all(nowIso()).map((o) => o.id);
}

function orderByPayment(ref) {
  return ref ? db.prepare('SELECT * FROM orders WHERE provider_ref = ?').get(ref) : undefined;
}

/** Voll erstattet: Tickets ungültig, Plätze wieder frei, Gutschein wieder einlösbar (idempotent). Newsletter-Codes bleiben eingelöst. */
function markRefunded(orderId) {
  tx(() => {
    db.prepare(`UPDATE orders SET status = 'refunded' WHERE id = ?`).run(orderId);
    db.prepare(`UPDATE tickets SET status = 'void' WHERE order_id = ?`).run(orderId);
    db.prepare('UPDATE discount_codes SET used_order_id = NULL, used_at = NULL WHERE used_order_id = ? AND batch_id IS NOT NULL').run(orderId);
  });
}

/** Nur ein Teil erstattet: Tickets bleiben gültig, im Admin steht ein Hinweis. */
function notePartialRefund(orderId, cents) {
  const note = `Teilerstattung: ${euro(cents)}. Tickets bleiben gültig.`;
  const old = String(db.prepare('SELECT note FROM orders WHERE id = ?').get(orderId)?.note || '').replace(/ ?Teilerstattung: .*? Tickets bleiben gültig\./, '');
  db.prepare('UPDATE orders SET note = ? WHERE id = ?').run([old, note].filter(Boolean).join(' '), orderId);
}

function expireStale() {
  const now = nowIso();
  tx(() => {
    const stale = db.prepare(`SELECT id FROM orders WHERE status = 'pending' AND stripe_session IS NULL AND expires_at <= ?`).all(now);
    for (const { id } of stale) {
      db.prepare(`UPDATE orders SET status = 'expired' WHERE id = ?`).run(id);
      db.prepare(`UPDATE tickets SET status = 'void' WHERE order_id = ? AND status = 'pending'`).run(id);
    }
  });
}

function markEmailSent(orderId) {
  db.prepare('UPDATE orders SET email_sent_at = ? WHERE id = ?').run(nowIso(), orderId);
}

/**
 * Reserviert den nächsten Versandversuch der Ticket-Mail. Liefert false, wenn sie schon raus ist oder
 * gerade ein anderer Versuch läuft. So verschickt ein wiederholter Webhook nie eine zweite Mail.
 */
function claimMail(orderId) {
  return tx(() => {
    const o = db.prepare(`SELECT mail_attempts FROM orders WHERE id = ? AND ${MAIL_DUE_SQL}`).get(orderId, nowIso());
    if (!o) return false;
    const n = o.mail_attempts + 1;
    db.prepare('UPDATE orders SET mail_attempts = ?, mail_next_at = ? WHERE id = ?')
      .run(n, new Date(Date.now() + 2 ** n * 60000).toISOString(), orderId); // 2, 4, 8 … Minuten
    return true;
  });
}
const MAIL_DUE_SQL = `status = 'paid' AND email <> '' AND email_sent_at IS NULL AND mail_attempts < 10 AND (mail_next_at IS NULL OR mail_next_at <= ?)`;
const mailsDue = () => db.prepare(`SELECT id FROM orders WHERE ${MAIL_DUE_SQL}`).all(nowIso()).map((o) => o.id);

// ---------- Einlass ----------

function checkIn(code, eventId) {
  code = String(code || '').trim();
  const m = code.match(/(?:JT1:)?([A-Za-z0-9_-]{16})$/);
  if (!m) return { result: 'invalid', message: 'Kein gültiger Ticket-Code' };
  return tx(() => {
    const t = db.prepare(`SELECT t.*, o.name, o.total_cents, o.status AS order_status FROM tickets t JOIN orders o ON o.id = t.order_id WHERE t.id = ?`).get(m[1]);
    if (!t) return { result: 'invalid', message: 'Ticket unbekannt' };
    const ticket = { id: t.id, type: t.type, typeLabel: typeLabel(t.type), name: t.name, eventId: t.event_id };
    const ev = getEvent(eventId || t.event_id);
    const own = getEvent(t.event_id);
    if (own?.status === 'cancelled') return { result: 'cancelled', message: `Der Termin am ${dateLong(own.date)} ist abgesagt, kein Einlass.`, ticket };
    if (ev?.closed_at || ev?.checked_in_total != null) return { result: 'closed', message: 'Für diesen Termin ist der Einlass beendet.' };
    if (t.order_status === 'refunded') return { result: 'refunded', message: t.total_cents ? 'Das Geld wurde erstattet, kein Einlass.' : 'Die Bestellung wurde storniert, kein Einlass.', ticket };
    if (t.status !== 'valid') return { result: 'invalid', message: 'Ticket nicht bezahlt oder storniert', ticket };
    if (eventId && t.event_id !== eventId) return { result: 'wrong_event', message: `Ticket gilt für ${own ? dateLong(own.date) : t.event_id}`, ticket };
    if (t.checked_in_at) return { result: 'used', message: 'Ticket wurde bereits benutzt', ticket, checkedInAt: t.checked_in_at };
    const at = nowIso();
    db.prepare('UPDATE tickets SET checked_in_at = ? WHERE id = ? AND checked_in_at IS NULL').run(at, t.id);
    return { result: 'ok', message: 'Gültig – viel Spaß!', ticket, checkedInAt: at };
  });
}

function undoCheckIn(ticketId) {
  db.prepare('UPDATE tickets SET checked_in_at = NULL WHERE id = ? AND event_id NOT IN (SELECT id FROM events WHERE closed_at IS NOT NULL)').run(String(ticketId));
}

function eventStats(eventId) {
  const ev = getEvent(eventId);
  if (!ev) return null;
  const row = db.prepare(`SELECT COUNT(*) AS sold, COALESCE(SUM(price_cents),0) AS revenue,
      SUM(CASE WHEN checked_in_at IS NOT NULL THEN 1 ELSE 0 END) AS checkedIn
      FROM tickets WHERE event_id = ? AND status = 'valid'`).get(eventId);
  const byType = db.prepare(`SELECT type, COUNT(*) AS n FROM tickets WHERE event_id = ? AND status = 'valid' GROUP BY type`).all(eventId);
  return {
    event: ev, sold: row.sold, revenueCents: row.revenue, checkedIn: (row.checkedIn || 0) + (ev.checked_in_total || 0),
    doorSales: ev.door_sales, byType, ...availability(ev),
  };
}

function adjustDoorSales(eventId, delta) {
  return tx(() => {
    const ev = getEvent(eventId);
    if (!ev) throw new UserError('Termin nicht gefunden.', 404);
    if (ev.closed_at) throw new UserError('Der Einlass ist geschlossen.', 409);
    if (ev.status === 'cancelled') throw new UserError('Der Termin ist abgesagt.', 409);
    const next = Math.max(0, ev.door_sales + Math.sign(delta));
    if (delta > 0 && availability(ev).remaining === 0) throw new UserError('Ausverkauft – kein Platz mehr frei.', 409);
    db.prepare('UPDATE events SET door_sales = ? WHERE id = ?').run(next, eventId);
    return next;
  });
}

/** Schließt den Abend (Einlass, Abendkasse, Online-Verkauf) oder öffnet ihn wieder. Beides wird protokolliert. */
function setClosed(eventId, closed, role) {
  return tx(() => {
    const ev = getEvent(eventId);
    if (!ev) throw new UserError('Termin nicht gefunden.', 404);
    if (!!ev.closed_at === closed) return false;
    const at = nowIso();
    db.prepare('UPDATE events SET closed_at = ? WHERE id = ?').run(closed ? at : null, eventId);
    db.prepare('INSERT INTO event_log (event_id, action, role, at) VALUES (?, ?, ?, ?)').run(eventId, closed ? 'closed' : 'reopened', role, at);
    return true;
  });
}
const eventLog = (eventId) => db.prepare('SELECT action, role, at FROM event_log WHERE event_id = ? ORDER BY rowid').all(eventId);
const pendingOrders = (eventId) => db.prepare(`SELECT id FROM orders WHERE event_id = ? AND status = 'pending'`).all(eventId).map((o) => o.id);

/** Abschlussübersicht eines Abends. Die Abendkasse wird nur gezählt, ihr Umsatz ist Anzahl × Abendkassenpreis. */
function eventSummary(eventId) {
  const ev = getEvent(eventId);
  const r = db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(type = 'guest'), 0) AS guests,
      COALESCE(SUM(checked_in_at IS NOT NULL), 0) AS checkedIn, COALESCE(SUM(price_cents), 0) AS revenue
      FROM tickets WHERE event_id = ? AND status = 'valid'`).get(eventId);
  const checkedIn = r.checkedIn + (ev.checked_in_total || 0);
  const doorRevenue = ev.door_sales * config.boxOffice.price;
  return {
    online: r.total - r.guests, guests: r.guests, door: ev.door_sales, checkedIn, noShows: Math.max(0, r.total - checkedIn),
    onlineRevenue: r.revenue, doorRevenue, totalRevenue: r.revenue + doorRevenue,
  };
}

/** Freitickets (Gästeliste), werden direkt gültig und belegen einen Platz. */
function createGuestTickets({ eventId, name, email, qty }) {
  qty = Number(qty);
  if (!Number.isInteger(qty) || qty < 1 || qty > 10) throw new UserError('Anzahl 1–10.');
  name = String(name || '').trim();
  if (!name) throw new UserError('Name fehlt.');
  return tx(() => {
    const ev = getEvent(eventId);
    if (!ev) throw new UserError('Termin nicht gefunden.', 404);
    if (ev.status === 'cancelled') throw new UserError('Der Termin ist abgesagt.', 409);
    if (availability(ev).remaining < qty) throw new UserError('Nicht genug Plätze frei.', 409);
    const id = newId(16);
    const now = nowIso();
    db.prepare(`INSERT INTO orders (id, event_id, name, email, status, total_cents, provider, created_at, expires_at, paid_at)
                VALUES (?, ?, ?, ?, 'paid', 0, 'guest', ?, ?, ?)`).run(id, eventId, name, String(email || '').trim().toLowerCase(), now, now, now);
    const ins = db.prepare(`INSERT INTO tickets (id, order_id, event_id, type, price_cents, status) VALUES (?, ?, ?, 'guest', 0, 'valid')`);
    for (let i = 0; i < qty; i++) ins.run(newId(12), id, eventId);
    return getOrder(id);
  });
}

const ORDERS_SQL = `SELECT o.*, (SELECT COUNT(*) FROM tickets t WHERE t.order_id = o.id) AS qty,
      (SELECT CASE WHEN e.checked_in_total IS NULL THEN (SELECT COUNT(*) FROM tickets t WHERE t.order_id = o.id AND t.checked_in_at IS NOT NULL) END
        FROM events e WHERE e.id = o.event_id) AS checked_in
      FROM orders o WHERE o.status IN ('paid','pending','refunded')`;
const listOrders = (eventId) => db.prepare(`${ORDERS_SQL} AND o.event_id = ? ORDER BY o.created_at DESC`).all(eventId);

/** Sucht über alle Termine nach Name, E-Mail, Bestellnummer oder Ticketcode. */
function searchOrders(q) {
  q = String(q || '').trim().replace(/^JT1:/i, '').toLowerCase();
  if (q.length < 2) return [];
  // SQLite kann Umlaute nicht kleinschreiben, deshalb vergleicht JavaScript.
  const codes = new Map();
  for (const t of db.prepare('SELECT id, order_id FROM tickets').all()) codes.set(t.order_id, `${codes.get(t.order_id) || ''} ${t.id}`);
  return db.prepare(`${ORDERS_SQL} ORDER BY o.created_at DESC`).all()
    .filter((o) => [o.name, o.email, o.id.slice(0, 8), codes.get(o.id)].some((v) => String(v || '').toLowerCase().includes(q))).slice(0, 50);
}

function allEvents() {
  return db.prepare('SELECT * FROM events ORDER BY start_utc').all();
}

module.exports = {
  CODE_CHARS, HELD_SQL, MIN_PAYMENT_CENTS, berlinToday, claimMail, mailsDue, setClosed, eventLog, pendingOrders, eventSummary, searchOrders,
  STATUS, limitFor, occupied, salesOpen, nowIso, newId, EMAIL_RE,
  UserError, attachSession, staleSessions, orderByPayment, markRefunded, notePartialRefund, typeById, getEvent, publicEvent, upcomingEvents, createOrder, getOrder, markPaid,
  cancelPending, expireStale, markEmailSent, checkIn, undoCheckIn, eventStats, adjustDoorSales,
  createGuestTickets, listOrders, allEvents, priceOrder, checkDiscount, createSignup, confirmSignup, markCodeSent,
};
