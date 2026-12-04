// Tägliche Sicherung der Datenbank auf derselben Disk (DATA_DIR/backups). Gegen den Verlust der ganzen Disk
// helfen die täglichen Snapshots des Hosters, siehe DEPLOY.md.
const fs = require('fs');
const path = require('path');
const config = require('./config');
const { db } = require('./db');

const dir = process.env.BACKUP_DIR || path.join(config.dataDir, 'backups');
const keep = Number(process.env.BACKUP_KEEP || 30);
const base = path.basename(config.dbFile, '.db');

const existing = () => (fs.existsSync(dir) ? fs.readdirSync(dir) : [])
  .filter((f) => f.startsWith(`${base}-2`) && f.endsWith('.db')).sort().reverse();

/** Schreibt eine in sich stimmige Kopie, auch im laufenden Betrieb, und behält die letzten 30. */
function run() {
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 19).replace('T', '-').replace(/:/g, '');
  const file = path.join(dir, `${base}-${stamp}.db`);
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  for (const f of existing().slice(keep)) fs.rmSync(path.join(dir, f));
  return file;
}

function runIfDue() {
  const [last] = existing();
  if (last && Date.now() - fs.statSync(path.join(dir, last)).mtimeMs < 24 * 3600e3) return null;
  return run();
}

module.exports = { run, runIfDue };
