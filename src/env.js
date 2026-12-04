// Minimaler .env-Lader (KEY=VALUE pro Zeile), damit keine Zusatzbibliothek nötig ist.
const fs = require('fs');
const path = require('path');

function load(file = path.join(__dirname, '..', '.env')) {
  if (process.env.JT_NO_ENV_FILE) return; // Tests laufen immer ohne die eigene .env
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

module.exports = { load };
