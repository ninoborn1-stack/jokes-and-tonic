const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

fs.mkdirSync(config.dataDir, { recursive: true });
const db = new DatabaseSync(config.dbFile);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA secure_delete = ON; -- Gelöschtes wird überschrieben

  CREATE TABLE IF NOT EXISTS events (
    id          TEXT PRIMARY KEY,
    date        TEXT NOT NULL,
    doors       TEXT NOT NULL,
    start       TEXT NOT NULL,
    start_utc   TEXT NOT NULL,
    cancelled   INTEGER NOT NULL DEFAULT 0,
    door_sales  INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS orders (
    id            TEXT PRIMARY KEY,
    event_id      TEXT NOT NULL REFERENCES events(id),
    name          TEXT NOT NULL,
    email         TEXT NOT NULL,
    status        TEXT NOT NULL,           -- pending | paid | expired | cancelled | refunded
    total_cents   INTEGER NOT NULL,
    provider      TEXT NOT NULL,
    provider_ref  TEXT,
    note          TEXT,
    created_at    TEXT NOT NULL,
    expires_at    TEXT NOT NULL,
    paid_at       TEXT,
    email_sent_at TEXT
  );

  CREATE TABLE IF NOT EXISTS tickets (
    id            TEXT PRIMARY KEY,         -- steht im QR-Code
    order_id      TEXT NOT NULL REFERENCES orders(id),
    event_id      TEXT NOT NULL REFERENCES events(id),
    type          TEXT NOT NULL,
    price_cents   INTEGER NOT NULL,
    status        TEXT NOT NULL,            -- pending | valid | void
    checked_in_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_tickets_event ON tickets(event_id, status);
  CREATE INDEX IF NOT EXISTS idx_tickets_order ON tickets(order_id);
  CREATE INDEX IF NOT EXISTS idx_orders_event ON orders(event_id, status);

  -- Newsletter-Anmeldungen: token kommt in den Bestätigungslink (keine E-Mail in der URL)
  CREATE TABLE IF NOT EXISTS newsletter_signups (
    token        TEXT PRIMARY KEY,
    email        TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    confirmed_at TEXT
  );

  -- Persönliche Rabattcodes, je einmal einlösbar
  CREATE TABLE IF NOT EXISTS discount_codes (
    code          TEXT PRIMARY KEY,
    email         TEXT NOT NULL UNIQUE,
    percent       INTEGER NOT NULL,
    created_at    TEXT NOT NULL,
    sent_at       TEXT,
    used_order_id TEXT,
    used_at       TEXT
  );

  -- Protokoll: Einlass geschlossen / wieder geöffnet
  CREATE TABLE IF NOT EXISTS event_log (
    event_id TEXT NOT NULL,
    action   TEXT NOT NULL,                 -- closed | reopened
    role     TEXT NOT NULL,                 -- scan | admin
    at       TEXT NOT NULL
  );

  -- Letzte Bereinigung (src/cleanup.js), immer höchstens eine Zeile
  CREATE TABLE IF NOT EXISTS cleanup_log (at TEXT NOT NULL, deleted TEXT NOT NULL);
`);

// Spalten, die nach dem ersten Start dazugekommen sind
const orderCols = db.prepare('PRAGMA table_info(orders)').all().map((c) => c.name);
if (!orderCols.includes('discount_code')) db.exec('ALTER TABLE orders ADD COLUMN discount_code TEXT');
if (!orderCols.includes('discount_cents')) db.exec('ALTER TABLE orders ADD COLUMN discount_cents INTEGER NOT NULL DEFAULT 0');
if (!orderCols.includes('stripe_session')) db.exec('ALTER TABLE orders ADD COLUMN stripe_session TEXT');
if (!orderCols.includes('mail_attempts')) db.exec('ALTER TABLE orders ADD COLUMN mail_attempts INTEGER NOT NULL DEFAULT 0');
if (!orderCols.includes('mail_next_at')) db.exec('ALTER TABLE orders ADD COLUMN mail_next_at TEXT');
const eventCols = db.prepare('PRAGMA table_info(events)').all().map((c) => c.name);
if (!eventCols.includes('checked_in_total')) db.exec('ALTER TABLE events ADD COLUMN checked_in_total INTEGER'); // gesetzt, sobald die einzelnen Scans gelöscht sind
if (!eventCols.includes('closed_at')) db.exec('ALTER TABLE events ADD COLUMN closed_at TEXT');

if (!db.prepare('PRAGMA table_info(newsletter_signups)').all().some((c) => c.name === 'withdrawn_at')) db.exec('ALTER TABLE newsletter_signups ADD COLUMN withdrawn_at TEXT');

/** Wandelt Datum + Uhrzeit in Berliner Zeit in einen UTC-ISO-String um. */
function berlinToUtcIso(date, time) {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const offsetMin = (ts) => {
    const part = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Berlin', timeZoneName: 'shortOffset' })
      .formatToParts(new Date(ts)).find((p) => p.type === 'timeZoneName').value; // z. B. "GMT+1"
    const mt = part.match(/GMT([+-])(\d+)(?::(\d+))?/);
    return mt ? (mt[1] === '-' ? -1 : 1) * (Number(mt[2]) * 60 + Number(mt[3] || 0)) : 0;
  };
  return new Date(guess - offsetMin(guess) * 60000).toISOString();
}

function syncEvents() {
  const upsert = db.prepare(`
    INSERT INTO events (id, date, doors, start, start_utc, cancelled) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET doors = excluded.doors, start = excluded.start,
      start_utc = excluded.start_utc, cancelled = excluded.cancelled`);
  for (const e of config.events) {
    upsert.run(e.id, e.date, e.doors, e.start, berlinToUtcIso(e.date, e.start),
      config.cancelledDates.includes(e.date) ? 1 : 0);
  }
  // Termine, die aus der Config entfernt wurden: ohne Tickets löschen, mit Tickets als ausgefallen markieren
  const ids = new Set(config.events.map((e) => e.id));
  for (const { id } of db.prepare('SELECT id FROM events').all()) {
    if (ids.has(id)) continue;
    const used = db.prepare('SELECT 1 FROM tickets WHERE event_id = ? LIMIT 1').get(id);
    if (used) db.prepare('UPDATE events SET cancelled = 1 WHERE id = ?').run(id);
    else db.prepare('DELETE FROM events WHERE id = ?').run(id);
  }
}
syncEvents();

/** Führt fn in einer Transaktion aus (node:sqlite ist synchron → atomar im Prozess). */
function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

module.exports = { db, tx, berlinToUtcIso };
