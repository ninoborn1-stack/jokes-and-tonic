// Tägliche Bereinigung. Die Fristen hier stehen auch in public/datenschutz.html, beides immer zusammen ändern.
const { db, tx } = require('./db');
const backup = require('./backup');
const mailer = require('./mailer');

const UNPAID_DAYS = 30; // nicht bezahlte Bestellungen
const UNCONFIRMED_DAYS = 30; // unbestätigte Newsletter-Anmeldungen
const CONSENT_YEARS = 3; // Einwilligungsnachweise, ab Ende des Jahres der Abmeldung

const daysAgo = (now, n) => new Date(now - n * 864e5).toISOString();
const berlinYear = (d) => Number(new Intl.DateTimeFormat('en', { timeZone: 'Europe/Berlin', year: 'numeric' }).format(new Date(d)));

/** Abmeldungen laufen über Brevo. Wer dort nicht mehr in der Liste steht oder gesperrt ist, gilt als abgemeldet. */
async function syncWithdrawals(now = Date.now()) {
  const active = await mailer.newsletterEmails();
  if (!active) return;
  const at = new Date(now).toISOString();
  const set = db.prepare('UPDATE newsletter_signups SET withdrawn_at = ? WHERE token = ?');
  for (const s of db.prepare('SELECT token, email, withdrawn_at FROM newsletter_signups WHERE confirmed_at < ?').all(at)) {
    if (active.has(s.email)) { if (s.withdrawn_at) set.run(null, s.token); } else if (!s.withdrawn_at) set.run(at, s.token);
  }
}

/** Löscht alles, dessen Frist abgelaufen ist. Bezahlte und erstattete Bestellungen bleiben (Steuerrecht). */
function clean(now = Date.now()) {
  const year = berlinYear(now);
  return tx(() => {
    const count = { orders: 0, signups: 0, consents: 0, scans: 0 };

    const unpaid = db.prepare(`SELECT id FROM orders WHERE status IN ('expired', 'cancelled') AND paid_at IS NULL AND created_at < ?`).all(daysAgo(now, UNPAID_DAYS));
    for (const { id } of unpaid) {
      db.prepare('DELETE FROM tickets WHERE order_id = ?').run(id);
      db.prepare('DELETE FROM orders WHERE id = ?').run(id);
    }
    count.orders = unpaid.length;

    count.signups = Number(db.prepare('DELETE FROM newsletter_signups WHERE confirmed_at IS NULL AND created_at < ?').run(daysAgo(now, UNCONFIRMED_DAYS)).changes);

    for (const s of db.prepare('SELECT token, email, withdrawn_at FROM newsletter_signups WHERE withdrawn_at IS NOT NULL').all()) {
      if (berlinYear(s.withdrawn_at) + CONSENT_YEARS >= year) continue;
      db.prepare('DELETE FROM newsletter_signups WHERE token = ?').run(s.token);
      db.prepare('DELETE FROM discount_codes WHERE email = ? AND email NOT IN (SELECT email FROM newsletter_signups)').run(s.email);
      count.consents++;
    }

    // Vergangene Jahre: Pro Termin bleibt nur die Anzahl der Eingecheckten, beim einzelnen Ticket steht nichts mehr.
    for (const ev of db.prepare('SELECT id FROM events WHERE checked_in_total IS NULL AND CAST(substr(date, 1, 4) AS INTEGER) < ?').all(year)) {
      const { n } = db.prepare(`SELECT COUNT(*) n FROM tickets WHERE event_id = ? AND checked_in_at IS NOT NULL AND status = 'valid'`).get(ev.id);
      count.scans += Number(db.prepare('UPDATE tickets SET checked_in_at = NULL WHERE event_id = ? AND checked_in_at IS NOT NULL').run(ev.id).changes);
      db.prepare('UPDATE events SET checked_in_total = ? WHERE id = ?').run(n, ev.id);
    }
    return count;
  });
}

function last() {
  const row = db.prepare('SELECT at, deleted FROM cleanup_log').get();
  return row ? { at: row.at, deleted: JSON.parse(row.deleted) } : null;
}

async function run(now = Date.now()) {
  await syncWithdrawals(now).catch(() => {}); // Fehler stehen in der Brevo-Diagnose, der Rest läuft trotzdem
  const deleted = { ...clean(now), backups: backup.prune(now) };
  tx(() => {
    db.exec('DELETE FROM cleanup_log');
    db.prepare('INSERT INTO cleanup_log (at, deleted) VALUES (?, ?)').run(new Date(now).toISOString(), JSON.stringify(deleted));
  });
  return deleted;
}

async function runIfDue() {
  const l = last();
  return l && Date.now() - new Date(l.at) < 24 * 3600e3 ? null : run();
}

module.exports = { run, runIfDue, clean, last, syncWithdrawals };
