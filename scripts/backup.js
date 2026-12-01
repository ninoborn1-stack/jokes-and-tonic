// Sicherung der Datenbank: node scripts/backup.js
// Schreibt eine konsistente Kopie nach DATA_DIR/backups/tickets-JJJJ-MM-TT-HHMM.db und behält die letzten 30.
// Läuft auch, während der Server läuft. Täglich per Cron oder Hoster-Job starten (siehe DEPLOY.md).
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const config = require('../src/config');

const src = process.env.DB_FILE || path.join(config.dataDir, 'tickets.db');
const dir = process.env.BACKUP_DIR || path.join(config.dataDir, 'backups');
const keep = Number(process.env.BACKUP_KEEP || 30);

fs.mkdirSync(dir, { recursive: true });
const stamp = new Date().toISOString().slice(0, 16).replace('T', '-').replace(':', '');
const file = path.join(dir, `tickets-${stamp}.db`);
const db = new DatabaseSync(src);
db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
db.close();
console.log(`Backup geschrieben: ${file}`);

const old = fs.readdirSync(dir).filter((f) => /^tickets-.*\.db$/.test(f)).sort().reverse().slice(keep);
for (const f of old) fs.rmSync(path.join(dir, f));
