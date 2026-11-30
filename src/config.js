// Zentrale Konfiguration. Alles, was Helene noch entscheiden muss, steht hier.
// Geheimnisse (Passwörter, Zugangsdaten) kommen aus der Umgebung bzw. der Datei .env.

const env = process.env;

// Termine 2027: einmal im Monat, donnerstags. Jeder Termin hat eigene Kontingente.
// Neue Termine einfach unten anhängen (Format JJJJ-MM-TT).
const DATES = ['2027-01-07', '2027-02-11', '2027-03-04', '2027-04-01', '2027-05-13', '2027-06-03'];
const DOORS = '18:30';
const START = '19:30';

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

  events: DATES.map((date) => ({ id: date, date, doors: DOORS, start: START })),
  // Termine, die ausfallen (z. B. '2027-04-01'), hier eintragen:
  cancelledDates: [],

  // Preise in Cent, Kontingente gelten pro Termin.
  ticketTypes: [
    { id: 'early', label: 'Early Bird', price: 1699, limitPerEvent: 15, note: 'Die ersten 15, danach weg' },
    { id: 'reduced', label: 'Ermäßigt', price: 1999, limitPerEvent: 15, note: 'Studierendenausweis beim Einlass vorzeigen' },
    { id: 'normal', label: 'Normal', price: 2300, note: null },
  ],
  // Abendkasse: nur Info auf der Seite. ⚠ Preis noch offen, bis dahin steht dort „voraussichtlich“.
  boxOffice: { price: 2300, final: false },

  // Newsletter-Rabatt: ein persönlicher Code pro bestätigter Anmeldung (nach dem Double-Opt-in)
  newsletterDiscount: {
    enabled: true,
    percent: 20,
    appliesTo: ['normal', 'reduced'], // Ticketarten, auf die der Rabatt gilt
    combinableWithEarlyBird: false, // false = Bestellung mit Early Bird + Code wird abgelehnt
    maxTicketsPerCode: null, // null = alle passenden Tickets der Bestellung, sonst z. B. 2
    codePrefix: 'JT',
  },

  maxTicketsPerOrder: 10,
  reservationMinutes: 15, // so lange sind Plätze während der Zahlung reserviert
  salesCloseMinutesBeforeStart: 0, // Online-Verkauf endet zum Showbeginn

  // Umsatzsteuer: Helene ist keine Kleinunternehmerin.
  kleinunternehmer: false,
  // ⚠ 7 % = ermäßigter Satz für Kleinkunst-Veranstaltungen, muss der Steuerberater noch bestätigen
  vatRate: 7,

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
    spotifind: 'https://spotifind.de/jokes-tonic-paderborn',
  },

  // Zahlungsanbieter: 'mock' (Test, keine echte Zahlung), später 'stripe' / 'paypal'
  paymentProviders: (env.PAYMENT_PROVIDERS || 'mock').split(',').map((s) => s.trim()).filter(Boolean),

  secrets: {
    adminPassword: env.ADMIN_PASSWORD || 'admin-dev',
    scanPin: env.SCAN_PIN || '1234',
    sessionSecret: env.SESSION_SECRET || 'dev-secret-bitte-in-produktion-aendern',
  },

  // Brevo: Ticket-Mails (Transaktions-Mails) und Newsletter. Ohne API-Key läuft alles im Demo-Modus:
  // Mails landen als .eml in data/outbox, nichts wird verschickt.
  brevo: {
    apiKey: env.BREVO_API_KEY || null,
    newsletterListId: Number(env.BREVO_LIST_ID) || null, // Liste für Newsletter-Kontakte
    doiTemplateId: Number(env.BREVO_DOI_TEMPLATE_ID) || null, // Vorlage der Bestätigungsmail (Double-Opt-in)
  },
  mail: {
    fromName: 'Jokes & Tonic',
    // ⚠ Absenderadresse muss in Brevo bestätigt sein, am besten eine Adresse der eigenen Domain
    fromEmail: env.MAIL_FROM_EMAIL || 'comedyhelenevontroja@gmail.com',
    replyTo: 'comedyhelenevontroja@gmail.com',
  },

  isProduction: env.NODE_ENV === 'production',
};
