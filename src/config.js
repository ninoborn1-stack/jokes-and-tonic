// Zentrale Konfiguration. Alles, was Helene noch entscheiden muss, steht hier.
// Geheimnisse (Passwörter, Zugangsdaten) kommen aus der Umgebung bzw. der Datei .env.

// Eigener Server: Werte aus der Datei .env. Render & Co. liefern sie direkt als Umgebungsvariablen.
require('./env').load();

const env = process.env;
const path = require('path');

// Auf Render gilt immer Produktion, auch wenn NODE_ENV dort einmal fehlt.
const isProduction = env.NODE_ENV === 'production' || env.RENDER === 'true';
const dataDir = env.DATA_DIR || path.join(__dirname, '..', 'data');
const stripeTestMode = /^(sk|rk)_test_/.test(env.STRIPE_SECRET_KEY || '');

// Termine werden im Admin gepflegt (Datenbank). Diese Liste füllt nur eine leere Datenbank beim ersten Start.
const DATES = ['2027-01-07', '2027-02-11', '2027-03-04', '2027-04-01', '2027-05-13', '2027-06-03'];
const DOORS = '18:30';
const START = '19:30';

// Rudelticket: ein Paket für mehrere Personen. Jede Person bekommt einen eigenen QR-Code.
const GROUP = { price: 8000, seats: 4 };
const NORMAL_PRICE = 2300;
const groupSaving = GROUP.seats * NORMAL_PRICE - GROUP.price;
const euroShort = (c) => `${(c / 100).toLocaleString('de-DE', { minimumFractionDigits: c % 100 ? 2 : 0 })} €`;

module.exports = {
  port: Number(env.PORT || 3000),
  // Ohne BASE_URL gilt auf Render die onrender.com-Adresse (zum Testen, bis die Domain steht).
  baseUrl: (env.BASE_URL || env.RENDER_EXTERNAL_URL || `http://localhost:${env.PORT || 3000}`).replace(/\/$/, ''),
  dataDir,
  // Testkäufe liegen in einer eigenen Datenbank. Mit dem Live-Schlüssel startet der Verkauf dadurch bei null.
  dbFile: env.DB_FILE || path.join(dataDir, stripeTestMode ? 'tickets-test.db' : 'tickets.db'),

  event: {
    name: 'Jokes & Tonic',
    subtitle: 'Paderborn unfiltered',
    venue: 'KamPBar',
    address: 'Kamp 25, 33098 Paderborn',
    capacity: 60, // Vorgabe für neue Termine
    host: 'Helene von Troja',
  },

  // Startbestand und Vorgaben für neue Termine (Ort, Kapazität, Uhrzeiten stehen danach pro Termin in der Datenbank)
  events: DATES.map((date) => ({ id: date, date, doors: DOORS, start: START })),
  eventDefaults: { doors: DOORS, start: START },

  // Preise in Cent, gelten für alle Termine. limitPerEvent ist die Vorgabe für neue Termine, das echte Kontingent steht pro Termin.
  // seats = Plätze pro gekauftem Ticket (Rudelticket: 4 Plätze, 4 QR-Codes). Standard ist 1.
  ticketTypes: [
    { id: 'early', label: 'Early Bird', price: 1699, limitPerEvent: 15, note: 'Die ersten {n}, danach weg' },
    { id: 'reduced', label: 'Ermäßigt', price: 1999, limitPerEvent: 15, note: 'Studierendenausweis beim Einlass vorzeigen' },
    { id: 'normal', label: 'Normal', price: NORMAL_PRICE, note: null },
    {
      id: 'group', label: 'Rudelticket', price: GROUP.price, seats: GROUP.seats, icon: 'users',
      note: `${GROUP.seats} Tickets für ${euroShort(GROUP.price)}, ihr spart ${euroShort(groupSaving)}`,
    },
  ],
  // Abendkasse: nur Info auf der Seite. final: false zeigt „voraussichtlich“ vor dem Preis.
  boxOffice: { price: 2500, final: true },

  // Newsletter-Rabatt: ein persönlicher Code pro bestätigter Anmeldung (nach dem Double-Opt-in)
  newsletterDiscount: {
    enabled: true,
    percent: 20,
    appliesTo: ['normal', 'reduced'], // Ticketarten, auf die der Rabatt gilt
    notCombinableWith: ['early', 'group'], // Bestellung mit diesen Ticketarten + Code wird abgelehnt
    maxTicketsPerCode: 2, // Rabatt auf höchstens so viele Tickets pro Bestellung (die teuersten zuerst), null = alle
    codePrefix: 'JT',
  },

  maxTicketsPerOrder: 10, // zählt Plätze, ein Rudelticket zählt also 4
  reservationMinutes: 30, // so lange sind Plätze während der Zahlung reserviert (Stripe: mindestens 30)
  salesCloseMinutesBeforeStart: 0, // Online-Verkauf endet zum Showbeginn

  // Umsatzsteuer: Helene ist keine Kleinunternehmerin.
  kleinunternehmer: false,
  // 7 % = ermäßigter Satz für Kleinkunst-Veranstaltungen (vom Steuerberater bestätigt)
  vatRate: 7,

  organizer: {
    name: 'Helene Trojanski',
    stageName: 'Helene von Troja',
    street: 'Sonnenburger Straße 58a',
    city: '10437 Berlin',
    phone: '0151 46751233',
    email: env.REPLY_TO || 'trojanski@jokesandtonic.de',
    taxNumber: '31/564/03441', // Steuernummer (Finanzamt)
  },

  links: {
    bar: 'https://www.instagram.com/diekampbar',
    helene: 'https://www.instagram.com/helenevontroja_',
    spotifind: 'https://spotifind.de/jokes-tonic-paderborn',
  },

  // Zahlungsanbieter: 'stripe' oder nur lokal 'mock' (Testzahlung). In Produktion gibt es keinen Standardwert,
  // ohne gültigen Eintrag startet der Server dort nicht (src/startup.js).
  paymentProviders: (env.PAYMENT_PROVIDERS || (isProduction ? '' : 'mock')).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  stripe: {
    secretKey: env.STRIPE_SECRET_KEY || null, // Test- oder Live-Schlüssel
    testMode: stripeTestMode,
    // 'card' enthält Apple Pay und Google Pay. Weitere hier ergänzen, z. B. 'klarna', und im Stripe-Dashboard aktivieren.
    paymentMethods: ['card'],
    webhookSecret: env.STRIPE_WEBHOOK_SECRET || null, // whsec_…
  },
  paypal: {
    clientId: env.PAYPAL_CLIENT_ID || null,
    clientSecret: env.PAYPAL_CLIENT_SECRET || null,
    mode: env.PAYPAL_MODE === 'live' ? 'live' : 'sandbox',
    webhookId: env.PAYPAL_WEBHOOK_ID || null,
  },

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
    // Absenderadresse muss in Brevo bestätigt sein
    fromEmail: env.MAIL_FROM_EMAIL || 'tickets@jokesandtonic.de',
    // Antworten auf alle Mails. Eine Adresse der eigenen Domain, eine Freemail-Adresse wertet Spamfilter ab.
    replyTo: env.REPLY_TO || 'trojanski@jokesandtonic.de',
  },

  isProduction,
};
