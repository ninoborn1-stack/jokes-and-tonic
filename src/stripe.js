// Stripe Checkout (gehostete Bezahlseite). Ablauf:
// 1. createPayment() legt eine Session an und schickt die Person zu Stripe. Die Plätze sind solange reserviert.
// 2. Bezahlt: Der Webhook stellt die Tickets aus. Zusätzlich fragt sync() die Session direkt ab
//    (Bestellseite, Abbruch, Aufräumen), falls der Webhook zu spät oder gar nicht kommt.
// 3. Plätze werden erst frei, wenn Stripe bestätigt, dass die Session nicht mehr bezahlt werden kann.
const Stripe = require('stripe');
const config = require('./config');
const store = require('./store');
const { discountLabel, dateLong, typeLabel, seatsOf, venueOf } = require('./format');

const MIN_SESSION_MINUTES = 30; // Vorgabe von Stripe für expires_at
const WEBHOOK_PATH = '/api/webhooks/stripe';

let cached = null;
function client() {
  if (!cached || cached.key !== config.stripe.secretKey) {
    cached = { key: config.stripe.secretKey, api: new Stripe(config.stripe.secretKey, { maxNetworkRetries: 2, timeout: 15000, ...config.stripe.clientOptions }) };
  }
  return cached.api;
}

/** Erst verkaufen, wenn beide Schlüssel da sind: ohne Webhook-Secret kämen Zahlungen nicht zuverlässig an. */
const ready = () => !!(config.stripe.secretKey && config.stripe.webhookSecret);

/** Positionen aus den gespeicherten Ticketpreisen. Rudeltickets als ein Paket, rabattierte Tickets als eigene Zeile. */
function lineItems(order) {
  const description = `${config.event.name}, ${dateLong(order.event.date)}, Einlass ${order.event.doors} Uhr, ${venueOf(order.event)}`;
  // Plätze zu gekauften Tickets zusammenfassen (Rudelticket: 4 Plätze), dann gleiche Preise zu einer Position
  const groups = new Map();
  for (let i = 0; i < order.tickets.length;) {
    const { type } = order.tickets[i];
    const seats = seatsOf(type);
    const unit = order.tickets.slice(i, i + seats);
    i += seats;
    const cents = unit.reduce((s, t) => s + t.price_cents, 0);
    if (!cents) continue; // kostenlose Tickets neben bezahlten: bei Stripe gibt es dafür keine Position
    const discounted = unit.some((t) => t.discount_cents);
    const key = `${type}:${cents}:${discounted}`;
    const g = groups.get(key) || { type, seats, cents, discounted, quantity: 0 };
    g.quantity++;
    groups.set(key, g);
  }
  const items = [...groups.values()].map((g) => {
    const name = `${typeLabel(g.type)}${g.seats > 1 ? ` (${g.seats} Personen)` : ''}${g.discounted ? ` mit ${discountLabel(order)}` : ''}`;
    return { quantity: g.quantity, price_data: { currency: 'eur', unit_amount: g.cents, product_data: { name, description } } };
  });
  const sum = items.reduce((s, i) => s + i.quantity * i.price_data.unit_amount, 0);
  if (sum !== order.total_cents) throw new Error(`Summe der Positionen (${sum}) passt nicht zur Bestellung ${order.id} (${order.total_cents})`);
  return items;
}

async function createPayment(order) {
  const minutes = Math.max(MIN_SESSION_MINUTES, config.reservationMinutes);
  const metadata = { order_id: order.id, event: order.event_id };
  try {
    const session = await client().checkout.sessions.create({
      mode: 'payment',
      locale: 'de',
      line_items: lineItems(order),
      customer_email: order.email,
      client_reference_id: order.id,
      metadata,
      payment_intent_data: { metadata, description: `${config.event.name} ${order.event.date}, Bestellung ${order.id.slice(0, 8)}` },
      allowed_payment_method_types: config.stripe.paymentMethods,
      expires_at: Math.floor(Date.now() / 1000) + minutes * 60 + 60, // eine Minute Luft, sonst lehnt Stripe genau 30 Minuten ab
      success_url: `${config.baseUrl}/bestellung/${order.id}`,
      cancel_url: `${config.baseUrl}/bezahlung/abbruch/${order.id}`,
      integration_identifier: 'jokes-and-tonic-kqzvmtha',
    });
    store.attachSession(order.id, session.id, new Date(session.expires_at * 1000).toISOString());
    return session.url;
  } catch (err) {
    store.cancelPending(order.id); // Plätze sofort wieder frei
    console.error('[stripe] Session nicht angelegt:', err.type || '', err.message);
    throw new store.UserError('Die Bezahlseite ist gerade nicht erreichbar. Bitte versuch es gleich noch einmal.', 502);
  }
}

/** Übernimmt den Stand einer Stripe-Session. `fulfil` stellt die Tickets aus und verschickt die Mail. */
async function applySession(session, fulfil) {
  const order = store.getOrder(session.client_reference_id || session.metadata?.order_id);
  if (!order || order.provider !== 'stripe') return; // gehört nicht zur Ticketseite
  if (session.status === 'complete' && session.payment_status !== 'unpaid') {
    const pi = session.payment_intent;
    await fulfil(order.id, { providerRef: typeof pi === 'string' ? pi : pi?.id });
  } else if (session.status === 'expired') {
    store.cancelPending(order.id, 'expired');
  }
}

/**
 * Fragt den Stand direkt bei Stripe ab. Mit close: true wird eine noch offene Session beendet,
 * erst danach gibt es die Plätze frei. So kann niemand mehr für verfallene Plätze bezahlen.
 */
async function sync(order, fulfil, { close = false } = {}) {
  if (order.status !== 'pending' || !order.stripe_session) return;
  const api = client().checkout.sessions;
  let session;
  try {
    session = await api.retrieve(order.stripe_session);
    if (close && session.status === 'open') session = await api.expire(order.stripe_session);
  } catch (err) {
    if (err.code === 'resource_missing') return store.cancelPending(order.id, 'expired');
    throw err;
  }
  await applySession(session, fulfil);
}

/** Läuft jede Minute: abgelaufene Reservierungen mit Stripe abgleichen. */
async function syncStale(fulfil) {
  for (const id of store.staleSessions()) {
    try { await sync(store.getOrder(id), fulfil, { close: true }); }
    catch (err) { console.error('[stripe] Abgleich fehlgeschlagen für', id, err.message); }
  }
}

/** Wirft bei ungültiger Signatur. `raw` ist der unveränderte Body. */
const verify = (raw, signature) => client().webhooks.constructEvent(raw, signature, config.stripe.webhookSecret);

async function handleEvent(event, fulfil) {
  const obj = event.data.object;
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
    case 'checkout.session.expired':
      return applySession(obj, fulfil);
    case 'checkout.session.async_payment_failed': {
      const order = store.getOrder(obj.client_reference_id);
      if (order) store.cancelPending(order.id);
      return;
    }
    case 'charge.refunded': {
      const order = store.orderByPayment(obj.payment_intent) || store.getOrder(obj.metadata?.order_id);
      if (!order) return;
      if (obj.refunded) store.markRefunded(order.id);
      else store.notePartialRefund(order.id, obj.amount_refunded);
    }
  }
}

/** Volle Erstattung über Stripe. Danach sind die Tickets ungültig und die Plätze wieder frei. */
async function refund(order) {
  if (!order || order.status !== 'paid' || order.provider !== 'stripe' || !order.provider_ref) {
    throw new store.UserError('Nur über Stripe bezahlte Bestellungen lassen sich hier erstatten.');
  }
  try {
    const r = await client().refunds.create({ payment_intent: order.provider_ref, metadata: { order_id: order.id } });
    if (r.status === 'failed' || r.status === 'canceled') throw new Error(`Status ${r.status}`);
  } catch (err) {
    if (err.code !== 'charge_already_refunded') {
      console.error('[stripe] Erstattung fehlgeschlagen für', order.id, err.message);
      throw new store.UserError('Stripe hat die Erstattung abgelehnt. Bitte im Stripe-Dashboard prüfen, die Tickets bleiben gültig.', 502);
    }
  }
  store.markRefunded(order.id);
}

module.exports = { ready, createPayment, sync, syncStale, verify, handleEvent, refund, lineItems, WEBHOOK_PATH };
