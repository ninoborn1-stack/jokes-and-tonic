// Prüft vor dem Start, ob die Umgebung für den echten Betrieb taugt.
const READY_FOR_PRODUCTION = ['stripe'];

/** Liste der Gründe, warum der Server in Produktion nicht starten darf. Leer = alles gut. */
function productionProblems(config, env = process.env) {
  if (!config.isProduction) return [];
  const problems = [];
  const missing = ['ADMIN_PASSWORD', 'SCAN_PIN', 'SESSION_SECRET'].filter((k) => !env[k]);
  if (!env.BASE_URL && !env.RENDER_EXTERNAL_URL) missing.unshift('BASE_URL');
  if (missing.length) problems.push(`Es fehlen: ${missing.join(', ')}`);
  if (!config.paymentProviders.length) problems.push('PAYMENT_PROVIDERS ist leer. Für den Verkauf: stripe');
  const bad = config.paymentProviders.filter((p) => !READY_FOR_PRODUCTION.includes(p));
  if (bad.length) problems.push(`PAYMENT_PROVIDERS enthält „${bad.join(', ')}“. In Produktion ist nur erlaubt: ${READY_FOR_PRODUCTION.join(', ')}`);
  return problems;
}

module.exports = { productionProblems };
