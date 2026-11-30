// Zentrale Konfiguration. Alles, was Helene noch entscheiden muss, steht hier.
// Geheimnisse (Passwörter, Zugangsdaten) kommen aus der Umgebung bzw. der Datei .env.

const env = process.env;

/** Erster Donnerstag eines Monats (month: 0–11). */
function firstThursday(year, month) {
  const d = new Date(Date.UTC(year, month, 1));
  const offset = (4 - d.getUTCDay() + 7) % 7; // 4 = Donnerstag
  return new Date(Date.UTC(year, month, 1 + offset));
}

function pad(n) { return String(n).padStart(2, '0'); }

/** Termine: jeden ersten Donnerstag ab Januar 2027 für die nächsten 12 Monate. */
function buildEvents() {
  const out = [];
  for (let i = 0; i < 12; i++) {
    const year = 2027 + Math.floor(i / 12);
    const month = i % 12;
    const d = firstThursday(year, month);
    const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
    out.push({ id: date, date, doors: '18:30', start: '19:30' });
  }
  return out;
}

module.exports = {
  port: Number(env.PORT || 3000),
  baseUrl: (env.BASE_URL || `http://localhost:${env.PORT || 3000}`).replace(/\/$/, ''),
  dataDir: env.DATA_DIR || require('path').join(__dirname, '..', 'data'),

  event: {
    name: 'Jokes & Tonic',
    subtitle: 'Paderborn unfiltered',
    venue: 'KamPBar',
    address: 'Kamp 25, 33098 Paderborn',
    capacity: 60,
    host: 'Helene von Troja',
  },

  events: buildEvents(),
  // Termine, die ausfallen (z. B. '2027-04-01'), hier eintragen:
  cancelledDates: [],

  // ⚠ Preisstaffel noch nicht final (Vorschlag an Helene). Preise in Cent.
  ticketTypes: [
    { id: 'early', label: 'Early Bird', price: 1699, limitPerEvent: 15, note: 'Max. 15 pro Abend' },
    { id: 'normal', label: 'Normal', price: 1999, note: null },
    { id: 'reduced', label: 'Ermäßigt', price: 1699, limitPerEvent: 15, note: 'Studierende, Schüler:innen, Azubis · Nachweis am Einlass' },
  ],
  boxOfficePrice: 2199, // Abendkasse, nur zur Info auf der Seite
  maxTicketsPerOrder: 10,
  reservationMinutes: 15, // so lange sind Plätze während der Zahlung reserviert
  salesCloseMinutesBeforeStart: 0, // Online-Verkauf endet zum Showbeginn

  // ⚠ Umsatzsteuer-Status offen: true = Kleinunternehmerin (§ 19 UStG), false = 7 % USt, null = noch offen
  kleinunternehmer: null,

  organizer: {
    name: 'Helene Trojanski',
    stageName: 'Helene von Troja',
    street: 'Sonnenburger Straße 58a',
    city: '10437 Berlin',
    phone: '0151 46751233',
    email: 'comedyhelenevontroja@gmail.com',
    taxNumber: '31/564/03441', // Steuernummer (Finanzamt)
  },

  links: {
    bar: 'https://www.instagram.com/diekampbar',
    helene: 'https://www.instagram.com/helenevontroja_',
    spotifind: null, // ⚠ Link zu SPOTIFIND fehlt noch, auf der Seite steht er in public/site-config.js
  },

  // Zahlungsanbieter: 'mock' (Test, keine echte Zahlung), später 'stripe' / 'paypal'
  paymentProviders: (env.PAYMENT_PROVIDERS || 'mock').split(',').map((s) => s.trim()).filter(Boolean),

  secrets: {
    adminPassword: env.ADMIN_PASSWORD || 'admin-dev',
    scanPin: env.SCAN_PIN || '1234',
    sessionSecret: env.SESSION_SECRET || 'dev-secret-bitte-in-produktion-aendern',
  },

  smtp: env.SMTP_HOST ? {
    host: env.SMTP_HOST,
    port: Number(env.SMTP_PORT || 465),
    secure: (env.SMTP_SECURE || 'true') === 'true',
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
  } : null,
  mailFrom: env.MAIL_FROM || '"Jokes & Tonic" <comedyhelenevontroja@gmail.com>',

  isProduction: env.NODE_ENV === 'production',
};
