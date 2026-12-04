// Löst die Newsletter-Anmeldung für eine Adresse aus und zeigt die Antwort von Brevo.
// Aufruf in der Render-Shell: npm run newsletter-test -- name@example.com
const config = require('../src/config');
const store = require('../src/store');
const mailer = require('../src/mailer');

(async () => {
  for (const c of await mailer.brevoDiagnosis()) console.log(`${c.ok ? 'OK    ' : 'FEHLER'} ${c.text}`);
  const { token, email } = store.createSignup(process.argv[2]);
  const r = await mailer.startDoubleOptIn(email, `${config.baseUrl}/newsletter/bestaetigt/${token}`);
  console.log(`\nAntwort: ${r.detail}`);
  console.log(`Bestätigungsmail verschickt von: ${r.via === 'brevo' ? 'Brevo (Vorlage)' : 'diesem Server (eigene Mail)'}`);
})().catch((err) => { console.error(`\nFehlgeschlagen: ${err.message}`); process.exitCode = 1; });
