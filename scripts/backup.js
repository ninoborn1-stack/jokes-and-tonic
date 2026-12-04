// Sicherung von Hand: npm run backup (der Server sichert in Produktion selbst einmal am Tag)
console.log(`Backup geschrieben: ${require('../src/backup').run()}`);
