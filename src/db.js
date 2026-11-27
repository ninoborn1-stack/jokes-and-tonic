const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

fs.mkdirSync(config.dataDir, { recursive: true });
const db = new DatabaseSync(process.env.DB_FILE || path.join(config.dataDir, 'tickets.db'));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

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
    status        TEXT NOT NULL,           -- pending | paid | expired | cancelled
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
`);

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
