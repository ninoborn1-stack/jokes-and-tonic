// Tägliche Sicherung der Datenbank auf derselben Disk (DATA_DIR/backups). Gegen den Verlust der ganzen Disk
// helfen die täglichen Snapshots des Hosters, siehe DEPLOY.md.
const fs = require('fs');
const path = require('path');
const config = require('./config');
const { db } = require('./db');

const dir = process.env.BACKUP_DIR || path.join(config.dataDir, 'backups');
const keepDays = Number(process.env.BACKUP_KEEP || 30);
const base = path.basename(config.dbFile, '.db');

const existing = () => (fs.existsSync(dir) ? fs.readdirSync(dir) : [])
  .filter((f) => f.startsWith(`${base}-2`) && f.endsWith('.db')).sort().reverse();

/** Schreibt eine in sich stimmige Kopie, auch im laufenden Betrieb. */
function run() {
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 19).replace('T', '-').replace(/:/g, '');
  const file = path.join(dir, `${base}-${stamp}.db`);
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  return file;
}

/** Löscht Backups nach 30 Tagen, auch die der Test-Datenbank. Das neueste Backup bleibt immer. */
function prune(now = Date.now()) {
  const [newest] = existing();
  const old = (fs.existsSync(dir) ? fs.readdirSync(dir) : [])
    .filter((f) => (f.startsWith(`${base}-2`) || /^tickets(-test)?-2/.test(f)) && f.endsWith('.db') && f !== newest)
    .map((f) => path.join(dir, f)).filter((f) => now - fs.statSync(f).mtimeMs > keepDays * 864e5);
  for (const f of old) fs.rmSync(f);
  return old.length;
}

function runIfDue() {
  const [last] = existing();
  if (last && Date.now() - fs.statSync(path.join(dir, last)).mtimeMs < 24 * 3600e3) return null;
  return run();
}

module.exports = { prune, run, runIfDue };
