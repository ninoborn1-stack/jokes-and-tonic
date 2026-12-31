const fs = require('fs');
const path = require('path');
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

  -- Gutschein-Pakete aus dem Admin (src/vouchers.js). Die Regeln gelten für alle Codes des Pakets.
  CREATE TABLE IF NOT EXISTS voucher_batches (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    kind        TEXT NOT NULL,              -- percent | amount
    value       INTEGER NOT NULL,           -- Prozent oder Cent (Betrag einmal pro Bestellung)
    valid_from  TEXT NOT NULL,              -- Datum in Berlin, beide Tage zählen mit
    valid_until TEXT NOT NULL,
    max_tickets INTEGER NOT NULL,           -- Rabatt auf höchstens so viele Tickets pro Bestellung
    types       TEXT NOT NULL,              -- JSON-Liste der Ticketarten
    events      TEXT,                       -- JSON-Liste der Termin-IDs, NULL = alle Termine
    active      INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT NOT NULL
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
if (!orderCols.includes('discount_kind')) db.exec('ALTER TABLE orders ADD COLUMN discount_kind TEXT'); // 'voucher' = Gutschein, NULL = Newsletter-Code oder kein Code
if (!orderCols.includes('mail_next_at')) db.exec('ALTER TABLE orders ADD COLUMN mail_next_at TEXT');
const eventCols = db.prepare('PRAGMA table_info(events)').all().map((c) => c.name);
if (!eventCols.includes('checked_in_total')) db.exec('ALTER TABLE events ADD COLUMN checked_in_total INTEGER'); // gesetzt, sobald die einzelnen Scans gelöscht sind
if (!eventCols.includes('closed_at')) db.exec('ALTER TABLE events ADD COLUMN closed_at TEXT');

if (!db.prepare('PRAGMA table_info(newsletter_signups)').all().some((c) => c.name === 'withdrawn_at')) db.exec('ALTER TABLE newsletter_signups ADD COLUMN withdrawn_at TEXT');

// Rabatt pro Ticket in Cent, price_cents ist schon der reduzierte Preis
if (!db.prepare('PRAGMA table_info(tickets)').all().some((c) => c.name === 'discount_cents')) db.exec('ALTER TABLE tickets ADD COLUMN discount_cents INTEGER NOT NULL DEFAULT 0');

/**
 * Rabattcodes, je einmal einlösbar: Newsletter-Codes haben eine E-Mail-Adresse, Gutscheine ein Paket (batch_id).
 * In älteren Datenbanken ist email Pflicht. Das kann SQLite nicht per ALTER TABLE ändern, deshalb wird die
 * Tabelle einmal neu angelegt und Zeile für Zeile übernommen. Vorher entsteht ein Backup.
 */
function migrateDiscountCodes() {
  const cols = db.prepare('PRAGMA table_info(discount_codes)').all().map((c) => c.name);
  if (cols.includes('batch_id')) return;
  const create = (name) => db.exec(`CREATE TABLE ${name} (
    code          TEXT PRIMARY KEY,
    email         TEXT UNIQUE,
    percent       INTEGER,
    created_at    TEXT NOT NULL,
    sent_at       TEXT,
    used_order_id TEXT,
    used_at       TEXT,
    batch_id      TEXT REFERENCES voucher_batches(id),
    active        INTEGER NOT NULL DEFAULT 1,
    CHECK ((batch_id IS NULL AND email IS NOT NULL AND percent IS NOT NULL) OR (batch_id IS NOT NULL AND email IS NULL))
  )`);
  if (cols.length) {
    const dir = process.env.BACKUP_DIR || path.join(config.dataDir, 'backups'); // wie src/backup.js
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 19).replace('T', '-').replace(/:/g, '');
    const file = path.join(dir, `${path.basename(config.dbFile, '.db')}-${stamp}-vor-gutscheinen.db`);
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    console.log(`[migration] Backup vor der Umstellung: ${file}`);
  }
  tx(() => {
    if (!cols.length) create('discount_codes');
    else {
      const count = (t) => db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
      create('discount_codes_new');
      db.exec(`INSERT INTO discount_codes_new (code, email, percent, created_at, sent_at, used_order_id, used_at)
        SELECT code, email, percent, created_at, sent_at, used_order_id, used_at FROM discount_codes ORDER BY rowid`);
      if (count('discount_codes_new') !== count('discount_codes')) throw new Error('Migration der Rabattcodes unvollständig, nichts geändert.');
      db.exec('DROP TABLE discount_codes');
      db.exec('ALTER TABLE discount_codes_new RENAME TO discount_codes');
    }
    db.exec('CREATE INDEX idx_codes_batch ON discount_codes(batch_id)');
  });
}
migrateDiscountCodes();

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

// Termine stehen in der Datenbank und werden im Admin gepflegt. Beim ersten Start mit dieser Version
// werden die Termine aus config.events einmalig übernommen; danach ändert die Config nichts mehr daran.
const addEventCol = (name, def) => { if (!eventCols.includes(name)) db.exec(`ALTER TABLE events ADD COLUMN ${name} ${def}`); };
addEventCol('venue', `TEXT NOT NULL DEFAULT ''`);
addEventCol('capacity', 'INTEGER');
addEventCol('early_limit', 'INTEGER');
addEventCol('reduced_limit', 'INTEGER');
addEventCol('status', `TEXT NOT NULL DEFAULT 'on_sale'`); // draft | on_sale | sold_out | closed | cancelled
addEventCol('note', 'TEXT');
addEventCol('ics_seq', 'INTEGER NOT NULL DEFAULT 0'); // steigt bei jeder Verschiebung, damit Kalender den Termin aktualisieren

db.exec(`
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  -- Protokoll aller Änderungen an Terminen (wer, wann, was)
  CREATE TABLE IF NOT EXISTS event_changes (
    event_id TEXT NOT NULL,
    at       TEXT NOT NULL,
    actor    TEXT NOT NULL,
    action   TEXT NOT NULL,                 -- created | updated | moved | cancelled | deleted | migrated
    detail   TEXT NOT NULL
  );
  -- Benachrichtigungen pro Bestellung (Verschiebung, Absage), damit niemand eine Mail doppelt bekommt
  CREATE TABLE IF NOT EXISTS order_notices (
    order_id TEXT NOT NULL,
    kind     TEXT NOT NULL,                 -- z. B. moved:3 | cancelled
    at       TEXT NOT NULL,
    PRIMARY KEY (order_id, kind)
  );
`);

const EVENT_DEFAULTS = {
  venue: `${config.event.venue}, ${config.event.address}`,
  capacity: config.event.capacity,
  early: config.ticketTypes.find((t) => t.id === 'early')?.limitPerEvent ?? 15,
  reduced: config.ticketTypes.find((t) => t.id === 'reduced')?.limitPerEvent ?? 15,
};

function migrateEvents() {
  const done = db.prepare(`SELECT 1 FROM settings WHERE key = 'events_in_db'`).get();
  // Fehlende Werte immer auffüllen (auch bei alten Zeilen aus einem Backup)
  db.prepare(`UPDATE events SET venue = ? WHERE venue = ''`).run(EVENT_DEFAULTS.venue);
  db.prepare('UPDATE events SET capacity = ? WHERE capacity IS NULL').run(EVENT_DEFAULTS.capacity);
  db.prepare('UPDATE events SET early_limit = ? WHERE early_limit IS NULL').run(EVENT_DEFAULTS.early);
  db.prepare('UPDATE events SET reduced_limit = ? WHERE reduced_limit IS NULL').run(EVENT_DEFAULTS.reduced);
  db.prepare(`UPDATE events SET status = 'cancelled' WHERE cancelled = 1 AND status <> 'cancelled'`).run();
  if (done) return;
  const now = new Date().toISOString();
  const ins = db.prepare(`INSERT OR IGNORE INTO events (id, date, doors, start, start_utc, venue, capacity, early_limit, reduced_limit, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'on_sale')`);
  const log = db.prepare(`INSERT INTO event_changes (event_id, at, actor, action, detail) VALUES (?, ?, 'System', 'migrated', ?)`);
  for (const e of config.events || []) {
    const r = ins.run(e.id, e.date, e.doors, e.start, berlinToUtcIso(e.date, e.start), EVENT_DEFAULTS.venue, EVENT_DEFAULTS.capacity, EVENT_DEFAULTS.early, EVENT_DEFAULTS.reduced);
    log.run(e.id, now, r.changes ? 'Aus der Config übernommen' : 'War schon in der Datenbank, unverändert übernommen');
  }
  db.prepare(`INSERT INTO settings (key, value) VALUES ('events_in_db', ?)`).run(now);
}
migrateEvents();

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

module.exports = { db, tx, berlinToUtcIso, EVENT_DEFAULTS };
