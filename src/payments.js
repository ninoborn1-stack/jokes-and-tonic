// Zahlungsanbieter. Jeder Anbieter liefert eine Weiterleitungs-URL zur Zahlung und
// ruft nach erfolgreicher Zahlung store.markPaid(orderId) auf (über onPaid).
//
// 'mock'   – Testzahlung ohne echtes Geld (Standard während der Entwicklung)
// 'stripe' – TODO: Stripe Checkout Session + Webhook checkout.session.completed
// 'paypal' – TODO: PayPal Orders API v2 (create + capture nach Rückkehr)

const config = require('./config');

const providers = {
  mock: {
    label: 'Testzahlung (kein echtes Geld)',
    async createPayment(order) {
      return `${config.baseUrl}/pay/mock/${order.id}`;
    },
  },
  stripe: {
    label: 'Kreditkarte, Apple Pay, Google Pay, Klarna',
    async createPayment() {
      throw new Error('Stripe ist noch nicht eingebaut (Zugänge folgen).');
    },
  },
  paypal: {
    label: 'PayPal',
    async createPayment() {
      throw new Error('PayPal ist noch nicht eingebaut (Zugänge folgen).');
    },
  },
};

function enabled() {
  return config.paymentProviders.filter((id) => providers[id]).map((id) => ({ id, label: providers[id].label }));
}

module.exports = { providers, enabled };
