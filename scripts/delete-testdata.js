// Löscht die Daten der Testphase nach Rückfrage. Aufruf in der Render-Shell: npm run delete-testdata
// Öffnet keine Datenbank und fasst nur die unten genannten Dateien an, nie die Live-Datenbank tickets.db.
const fs = require('fs');
const path = require('path');
const readline = require('readline/promises');
const config = require('../src/config');

const inDir = (dir, re) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => re.test(f)).map((f) => path.join(dir, f)) : []);
const groups = [
  ['Test-Datenbank und ihre Backups', [
    ...inDir(config.dataDir, /^tickets-test\.db(-wal|-shm)?$/),
    ...inDir(process.env.BACKUP_DIR || path.join(config.dataDir, 'backups'), /^tickets-test-.*\.db$/),
  ]],
  ['Gespeicherte Mails aus der Zeit vor Brevo', inDir(path.join(config.dataDir, 'outbox'), /\.eml$/)],
];

(async () => {
  if (path.basename(config.dbFile) === 'tickets-test.db') {
    console.error('Abbruch: Der Server läuft mit einem Stripe-Testschlüssel und benutzt die Test-Datenbank gerade.');
    process.exitCode = 1;
    return;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const lines = rl[Symbol.asyncIterator]();
  for (const [title, files] of groups) {
    console.log(`\n${title}: ${files.length ? '' : 'nichts vorhanden'}`);
    if (!files.length) continue;
    for (const f of files) console.log(`  ${f}`);
    process.stdout.write(`${files.length} Dateien endgültig löschen? Zum Bestätigen "ja" eingeben: `);
    const answer = (await lines.next()).value;
    if (String(answer || '').trim().toLowerCase() !== 'ja') { console.log('Nichts gelöscht.'); continue; }
    for (const f of files) fs.rmSync(f);
    console.log('Gelöscht.');
  }
  rl.close();
})();
