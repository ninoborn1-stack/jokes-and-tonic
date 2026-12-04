// Zahlungsanbieter. createPayment() liefert die Adresse, an die zum Bezahlen weitergeleitet wird.
//
// 'stripe' – Stripe Checkout, siehe src/stripe.js
// 'mock'   – Testzahlung ohne Geld, nur lokal
// 'paypal' – Platzhalter, noch nicht eingebaut
const config = require('./config');
const stripe = require('./stripe');

const METHOD_LABELS = { card: 'Karte, Apple Pay, Google Pay', klarna: 'Klarna', sepa_debit: 'SEPA-Lastschrift' };

const providers = {
  stripe: {
    label: () => config.stripe.paymentMethods.map((m) => METHOD_LABELS[m] || m).join(', '),
    ready: stripe.ready,
    createPayment: stripe.createPayment,
  },
  mock: {
    label: () => 'Testzahlung (kein echtes Geld)',
    ready: () => !config.isProduction,
    createPayment: async (order) => `${config.baseUrl}/pay/mock/${order.id}`,
  },
  paypal: { label: () => 'PayPal', ready: () => false },
};

const enabled = () => config.paymentProviders.filter((id) => providers[id]?.ready()).map((id) => ({ id, label: providers[id].label() }));

module.exports = { providers, enabled };
