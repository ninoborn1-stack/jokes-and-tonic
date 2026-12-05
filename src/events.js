// Terminverwaltung im Admin: anlegen, ändern, verschieben, absagen, löschen.
// Jede Änderung landet mit Zeitstempel in event_changes. Verschiebung und Absage benachrichtigen die Käufer:innen.
const config = require('./config');
const { db, tx, berlinToUtcIso, EVENT_DEFAULTS } = require('./db');
const store = require('./store');
const { dateLong, orderNo } = require('./format');

const { UserError, STATUS, getEvent, nowIso } = store;
const ACTOR = 'Admin'; // Es gibt nur einen Admin-Zugang

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const logChange = (eventId, action, detail, actor = ACTOR) =>
  db.prepare('INSERT INTO event_changes (event_id, at, actor, action, detail) VALUES (?, ?, ?, ?, ?)').run(eventId, nowIso(), actor, action, detail);
const changes = (eventId) => db.prepare('SELECT at, actor, action, detail FROM event_changes WHERE event_id = ? ORDER BY rowid DESC').all(eventId);

const validDate = (d) => {
  if (!DATE_RE.test(d)) return false;
  const [y, m, day] = d.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, day));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === day;
};
const int = (v, label, min, max) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new UserError(`${label}: bitte eine ganze Zahl von ${min} bis ${max}.`);
  return n;
};

/** Prüft die Eingaben aus dem Formular und füllt Leeres mit den Vorgaben. */
function clean(input, base = {}) {
  const v = { ...base, ...Object.fromEntries(Object.entries(input || {}).filter(([, x]) => x !== undefined)) };
  const out = {
    date: String(v.date || '').trim(),
    doors: String(v.doors || config.eventDefaults.doors).trim(),
    start: String(v.start || config.eventDefaults.start).trim(),
    venue: String(v.venue ?? '').trim().slice(0, 200) || EVENT_DEFAULTS.venue,
    capacity: int(v.capacity ?? EVENT_DEFAULTS.capacity, 'Kapazität', 1, 1000),
    early_limit: int(v.early_limit ?? EVENT_DEFAULTS.early, 'Early-Bird-Kontingent', 0, 1000),
    reduced_limit: int(v.reduced_limit ?? EVENT_DEFAULTS.reduced, 'Ermäßigt-Kontingent', 0, 1000),
    status: String(v.status || 'draft'),
    note: String(v.note ?? '').trim().slice(0, 300) || null,
  };
  if (!validDate(out.date)) throw new UserError('Bitte ein gültiges Datum wählen.');
  if (!TIME_RE.test(out.doors) || !TIME_RE.test(out.start)) throw new UserError('Uhrzeiten bitte als HH:MM, z. B. 19:30.');
  if (out.doors > out.start) throw new UserError('Der Einlass muss vor dem Beginn liegen.');
  if (out.early_limit > out.capacity || out.reduced_limit > out.capacity) throw new UserError('Ein Kontingent kann nicht größer sein als die Kapazität.');
  if (!STATUS[out.status] || out.status === 'cancelled') throw new UserError('Ungültiger Status. Absagen geht über „Termin absagen“.');
  out.start_utc = berlinToUtcIso(out.date, out.start);
  return out;
}

/** Bezahlte Bestellungen mit gültigen Tickets: die Personen, die bei Verschiebung oder Absage Bescheid bekommen. */
const affectedOrders = (eventId) => db.prepare(`SELECT id FROM orders o WHERE event_id = ? AND status = 'paid'
  AND EXISTS (SELECT 1 FROM tickets t WHERE t.order_id = o.id AND t.status = 'valid')`).all(eventId).map((o) => o.id);
const orderCount = (eventId) => db.prepare('SELECT COUNT(*) n FROM orders WHERE event_id = ?').get(eventId).n;

function occupiedByType(ev, type) { return store.occupied(ev.id, type); }

/** Daten für die Terminliste im Admin. */
function adminView(ev) {
  const av = store.publicEvent(ev);
  return {
    id: ev.id, date: ev.date, label: dateLong(ev.date), doors: ev.doors, start: ev.start, venue: ev.venue,
    capacity: ev.capacity, early_limit: ev.early_limit, reduced_limit: ev.reduced_limit, status: ev.status, statusLabel: STATUS[ev.status] || ev.status,
    note: ev.note || '', past: new Date(ev.start_utc).getTime() < Date.now(), salesOpen: av.salesOpen,
    taken: (ev.capacity ?? 0) - av.remaining, earlyTaken: occupiedByType(ev, 'early'), reducedTaken: occupiedByType(ev, 'reduced'),
    affected: affectedOrders(ev.id).length, orders: orderCount(ev.id), changes: changes(ev.id).slice(0, 20),
  };
}

/** Freie ID: das Datum, bei Doppelbelegung mit Zusatz (die ID bleibt auch nach einer Verschiebung gleich). */
function freeId(date) {
  let id = date; let n = 2;
  while (getEvent(id)) id = `${date}-${n++}`;
  return id;
}

function sameDayActive(date, exceptId) {
  return db.prepare(`SELECT 1 FROM events WHERE date = ? AND id <> ? AND status <> 'cancelled'`).get(date, exceptId || '');
}

function createEvent(input) {
  const v = clean(input);
  if (new Date(v.start_utc).getTime() < Date.now()) throw new UserError('Das Datum liegt in der Vergangenheit.');
  if (sameDayActive(v.date)) throw new UserError(`Am ${dateLong(v.date)} gibt es schon einen Termin.`);
  return tx(() => {
    const id = freeId(v.date);
    db.prepare(`INSERT INTO events (id, date, doors, start, start_utc, venue, capacity, early_limit, reduced_limit, status, note)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, v.date, v.doors, v.start, v.start_utc, v.venue, v.capacity, v.early_limit, v.reduced_limit, v.status, v.note);
    logChange(id, 'created', `Angelegt: ${dateLong(v.date)}, Einlass ${v.doors}, Beginn ${v.start}, ${v.capacity} Plätze, Status ${STATUS[v.status]}`);
    return getEvent(id);
  });
}

const FIELDS = { date: 'Datum', doors: 'Einlass', start: 'Beginn', venue: 'Ort', capacity: 'Kapazität', early_limit: 'Early Bird', reduced_limit: 'Ermäßigt', status: 'Status', note: 'Notiz' };
const show = (k, v) => (k === 'date' ? dateLong(v) : k === 'status' ? STATUS[v] : v ?? '–');

/**
 * Ändert einen Termin. Ändern sich Datum oder Beginn und es gibt schon Bestellungen, muss confirmMove der Zahl
 * der betroffenen Bestellungen entsprechen (Bestätigungsdialog im Admin). Liefert die Bestellungen, die eine Mail bekommen.
 */
function updateEvent(id, input, { confirmMove } = {}) {
  return tx(() => {
    const ev = getEvent(id);
    if (!ev) throw new UserError('Termin nicht gefunden.', 404);
    if (ev.status === 'cancelled') throw new UserError('Ein abgesagter Termin lässt sich nicht mehr ändern.', 409);
    const v = clean(input, { date: ev.date, doors: ev.doors, start: ev.start, venue: ev.venue, capacity: ev.capacity,
      early_limit: ev.early_limit, reduced_limit: ev.reduced_limit, status: ev.status, note: ev.note });
    const diff = Object.keys(FIELDS).filter((k) => String(v[k] ?? '') !== String(ev[k] ?? ''));
    if (!diff.length) return { event: ev, notify: [], moved: false };

    const taken = ev.capacity - store.publicEvent(ev).remaining;
    if (v.capacity < taken) throw new UserError(`Die Kapazität kann nicht unter ${taken} liegen, so viele Plätze sind schon vergeben.`);
    const early = store.occupied(ev.id, 'early'); const reduced = store.occupied(ev.id, 'reduced');
    if (v.early_limit < early) throw new UserError(`Early Bird: schon ${early} vergeben, das Kontingent kann nicht kleiner sein.`);
    if (v.reduced_limit < reduced) throw new UserError(`Ermäßigt: schon ${reduced} vergeben, das Kontingent kann nicht kleiner sein.`);

    const moved = diff.includes('date') || diff.includes('start') || diff.includes('doors');
    const affected = affectedOrders(ev.id);
    if (moved) {
      if (ev.closed_at) throw new UserError('Der Einlass für diesen Termin ist schon geschlossen. Verschieben geht nicht mehr.', 409);
      if (new Date(v.start_utc).getTime() < Date.now()) throw new UserError('Der neue Termin liegt in der Vergangenheit.');
      if (diff.includes('date') && sameDayActive(v.date, ev.id)) throw new UserError(`Am ${dateLong(v.date)} gibt es schon einen Termin.`);
      if (affected.length && Number(confirmMove) !== affected.length) {
        const err = new UserError(`${affected.length} ${affected.length === 1 ? 'Bestellung ist' : 'Bestellungen sind'} betroffen. Bitte bestätigen.`, 409);
        err.needsConfirm = affected.length;
        throw err;
      }
    }
    const seq = moved && affected.length ? ev.ics_seq + 1 : ev.ics_seq;
    db.prepare(`UPDATE events SET date = ?, doors = ?, start = ?, start_utc = ?, venue = ?, capacity = ?, early_limit = ?, reduced_limit = ?,
      status = ?, note = ?, ics_seq = ? WHERE id = ?`)
      .run(v.date, v.doors, v.start, v.start_utc, v.venue, v.capacity, v.early_limit, v.reduced_limit, v.status, v.note, seq, ev.id);
    const detail = diff.map((k) => `${FIELDS[k]}: ${show(k, ev[k])} → ${show(k, v[k])}`).join('; ');
    logChange(ev.id, moved ? 'moved' : 'updated', moved && affected.length ? `${detail} (${affected.length} Bestellungen benachrichtigt)` : detail);
    return { event: getEvent(ev.id), before: ev, notify: moved ? affected : [], moved, kind: `moved:${seq}` };
  });
}

/** Mail nur einmal pro Bestellung und Anlass. */
function claimNotice(orderId, kind) {
  return db.prepare('INSERT OR IGNORE INTO order_notices (order_id, kind, at) VALUES (?, ?, ?)').run(orderId, kind, nowIso()).changes === 1;
}
const releaseNotice = (orderId, kind) => db.prepare('DELETE FROM order_notices WHERE order_id = ? AND kind = ?').run(orderId, kind);

/** Verschickt die Verschiebungs-Mails. Fehler stehen im Ergebnis und im Protokoll. */
async function notifyMoved(mailer, result) {
  const out = { sent: 0, failed: [] };
  for (const id of result.notify) {
    const o = store.getOrder(id);
    if (!o.email || !claimNotice(id, result.kind)) continue;
    try { await mailer.sendEventMoved(o, result.before); out.sent++; }
    catch (err) { releaseNotice(id, result.kind); out.failed.push(orderNo(id)); console.error('[mail] Verschiebung nicht verschickt für', id, err.message); }
  }
  if (out.failed.length) logChange(result.event.id, 'moved', `Mail fehlgeschlagen für Bestellung ${out.failed.join(', ')}`);
  return out;
}

/**
 * Sagt einen Termin ab: Verkauf stoppt sofort, offene Zahlungen werden beendet, bezahlte Bestellungen über Stripe
 * erstattet, alle bekommen eine Absage-Mail. Lässt sich wiederholen, falls einzelne Erstattungen scheitern.
 */
async function cancelEvent(id, { confirm } = {}, { stripe, mailer, fulfil }) {
  const ev = getEvent(id);
  if (!ev) throw new UserError('Termin nicht gefunden.', 404);
  const affected = affectedOrders(id);
  if (Number(confirm) !== affected.length) {
    const err = new UserError('Bitte die Absage bestätigen.', 409);
    err.needsConfirm = affected.length;
    throw err;
  }
  const first = ev.status !== 'cancelled';
  if (first) {
    tx(() => {
      db.prepare(`UPDATE events SET status = 'cancelled', cancelled = 1, ics_seq = ics_seq + 1 WHERE id = ?`).run(id);
      logChange(id, 'cancelled', `Abgesagt (${affected.length} bezahlte Bestellungen)`);
    });
  }
  // Wer gerade bezahlt, kann das nicht mehr abschließen.
  for (const orderId of store.pendingOrders(id)) {
    const o = store.getOrder(orderId);
    if (!o.stripe_session) { store.cancelPending(orderId); continue; }
    try { await stripe.sync(o, fulfil, { close: true }); } catch (err) { console.error('[stripe] Abbruch fehlgeschlagen für', orderId, err.message); }
  }
  // sync() kann eine gerade abgeschlossene Zahlung noch als bezahlt verbuchen: deshalb erst jetzt die Liste holen
  const out = { refunded: 0, voided: 0, failed: [], mailed: 0, mailFailed: [] };
  for (const orderId of affectedOrders(id)) {
    const o = store.getOrder(orderId);
    try {
      if (o.provider === 'stripe' && o.total_cents > 0) { await stripe.refund(o); out.refunded++; }
      else { store.markRefunded(orderId); out.voided++; }
    } catch (err) { out.failed.push(`${orderNo(orderId)} (${o.name})`); }
  }
  // Absage-Mail an alle, deren Tickets jetzt ungültig sind
  const done = db.prepare(`SELECT id FROM orders WHERE event_id = ? AND status = 'refunded' AND email <> ''`).all(id).map((o) => o.id);
  for (const orderId of done) {
    if (!claimNotice(orderId, 'cancelled')) continue;
    const o = store.getOrder(orderId);
    try { await mailer.sendEventCancelled(o); out.mailed++; }
    catch (err) { releaseNotice(orderId, 'cancelled'); out.mailFailed.push(orderNo(orderId)); console.error('[mail] Absage nicht verschickt für', orderId, err.message); }
  }
  const parts = [`${out.refunded} über Stripe erstattet`, out.voided ? `${out.voided} ohne Zahlung storniert` : '', `${out.mailed} Mails`,
    out.failed.length ? `Erstattung fehlgeschlagen: ${out.failed.join(', ')}` : '', out.mailFailed.length ? `Mail fehlgeschlagen: ${out.mailFailed.join(', ')}` : ''].filter(Boolean);
  logChange(id, 'cancelled', `${first ? 'Absage ausgeführt' : 'Absage erneut ausgeführt'}: ${parts.join(', ')}`);
  return out;
}

/** Löschen nur ohne jede Bestellung. Sonst bleibt nur Absagen (Belege müssen erhalten bleiben). */
function deleteEvent(id) {
  return tx(() => {
    const ev = getEvent(id);
    if (!ev) throw new UserError('Termin nicht gefunden.', 404);
    if (orderCount(id)) throw new UserError('Für diesen Termin gibt es Bestellungen. Löschen geht nicht, nur Absagen.', 409);
    db.prepare('DELETE FROM event_log WHERE event_id = ?').run(id);
    db.prepare('DELETE FROM events WHERE id = ?').run(id);
    logChange(id, 'deleted', `Gelöscht: ${dateLong(ev.date)}`);
    return true;
  });
}

module.exports = { createEvent, updateEvent, notifyMoved, cancelEvent, deleteEvent, adminView, changes, affectedOrders };
