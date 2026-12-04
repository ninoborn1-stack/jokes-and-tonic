const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');
const config = require('./config');
const { qrPayload, qrPng } = require('./qr');
const { ticketsPdf, agbPdf } = require('./pdf');
const { euro, dateLong, escapeHtml, taxNote, organizerLine, legalLinks, NO_WITHDRAWAL, orderLines, ticketLabels, orderNo } = require('./format');

// Versand über Brevo (Transaktions-Mails). Ohne BREVO_API_KEY werden Mails als .eml in data/outbox gespeichert.
const outbox = path.join(config.dataDir, 'outbox');
const fileTransport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
const BREVO_API = 'https://api.brevo.com/v3';

// Kopf und Fuß aller Mails führen zur Startseite.
const siteHost = () => config.baseUrl.replace(/^https?:\/\//, '');
const mailHead = () => `<tr><td style="padding:28px 24px 8px;text-align:center">
      <a href="${config.baseUrl}" style="color:#e879f9;text-decoration:none;font-size:30px;font-weight:800;letter-spacing:1px"><img src="${config.baseUrl}/img/logos/jokes-tonic-mail.png" width="260" alt="JOKES &amp; TONIC" style="display:block;margin:0 auto;border:0;max-width:100%;height:auto"></a>
    </td></tr>`;
const mailFoot = () => `<a href="${config.baseUrl}" style="color:#e879f9">${escapeHtml(siteHost())}</a><br>${legalLinks().map((l) => `<a href="${l.url}" style="color:#c4b5fd">${l.label}</a>`).join(' · ')}`;
const contactLine = () => `Fragen: ${config.organizer.email}, Telefon ${config.organizer.phone}`;
const legalText = () => legalLinks().map((l) => `${l.label}: ${l.url}`).join('\n');

/** Kalendereintrag (.ics) für den Abend. Das Ende ist geschätzt: zwei Stunden nach Beginn. */
function eventIcs(ev) {
  const utc = (d) => new Date(d).toISOString().replace(/[-:]|\.\d+/g, '');
  const esc = (v) => String(v).replace(/([\\;,])/g, '\\$1');
  return Buffer.from([
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Jokes & Tonic//Tickets//DE', 'METHOD:PUBLISH', 'BEGIN:VEVENT',
    `UID:${ev.id}@jokesandtonic.de`, `DTSTAMP:${utc(Date.now())}`,
    `DTSTART:${utc(ev.start_utc)}`, `DTEND:${utc(new Date(ev.start_utc).getTime() + 2 * 3600e3)}`,
    `SUMMARY:${esc(`${config.event.name} – ${config.event.subtitle}`)}`,
    `LOCATION:${esc(`${config.event.venue}, ${config.event.address}`)}`,
    `DESCRIPTION:${esc(`Einlass ${ev.doors} Uhr, Beginn ${ev.start} Uhr.`)}`,
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n'));
}

function ticketMailHtml(order, { inline = true } = {}) {
  const qrSrc = (id) => (inline ? `cid:qr-${id}` : `${config.baseUrl}/qr/${id}.png`);
  const ev = order.event;
  const orderUrl = `${config.baseUrl}/bestellung/${order.id}`;
  const labels = ticketLabels(order.tickets);
  const lines = orderLines(order.tickets).map((l) => `${l.qty} × ${escapeHtml(l.label)}: ${euro(l.cents)}`).join('<br>');
  const rows = order.tickets.map((t, i) => `
    <tr><td style="padding:24px 0;border-top:1px dashed #5b3a8c;text-align:center">
      <div style="font-size:13px;color:#c4b5fd;letter-spacing:2px;text-transform:uppercase">Ticket ${i + 1} von ${order.tickets.length} · ${escapeHtml(labels[i])}</div>
      <img src="${qrSrc(t.id)}" width="240" height="240" alt="QR-Code Ticket ${i + 1}" style="display:block;margin:12px auto;background:#fff;border-radius:12px">
      <div style="font-family:monospace;font-size:12px;color:#a78bfa">${t.id}</div>
      ${t.type === 'reduced' ? '<div style="margin-top:8px;font-size:13px;color:#fbbf24">Ermäßigt: Bitte Studierendenausweis beim Einlass vorzeigen.</div>' : ''}
    </td></tr>`).join('');

  return `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;background:#0b0612;color:#f5f3ff;font-family:Helvetica,Arial,sans-serif">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#0b0612"><tr><td align="center" style="padding:24px 12px">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;background:#150b24;border:1px solid #3b2066;border-radius:16px">
    ${mailHead()}
    <tr><td style="padding:16px 24px;text-align:center;font-size:15px;line-height:1.5">
      Hallo ${escapeHtml(order.name)},<br>danke für deine Bestellung! Hier sind deine Tickets.
      <div style="margin:16px 0;padding:14px;border-radius:12px;background:#1f1036">
        <strong style="font-size:17px">${dateLong(ev.date)}</strong><br>
        Einlass ${ev.doors} Uhr · Beginn ${ev.start} Uhr<br>
        ${escapeHtml(config.event.venue)}, ${escapeHtml(config.event.address)}
      </div>
      Zeig die QR-Codes am Einlass auf dem Handy oder ausgedruckt. Jeder Code gilt einmal. Als PDF hängen deine Tickets und die AGB an dieser Mail.
    </td></tr>
    <tr><td style="padding:0 24px"><table role="presentation" width="100%">${rows}</table></td></tr>
    <tr><td style="padding:16px 24px 24px;font-size:13px;color:#c4b5fd;line-height:1.6;text-align:center">
      ${lines}<br>
      Bestellung ${escapeHtml(orderNo(order.id))} · Summe ${euro(order.total_cents)}${order.discount_cents ? ` (Newsletter-Rabatt −${euro(order.discount_cents)})` : ''}<br>
      ${escapeHtml(taxNote(order.total_cents))}<br>
      <a href="${orderUrl}" style="color:#e879f9">Tickets online ansehen</a><br><br>
      Einlass ab 18 Jahren. Fotografieren ist erlaubt, Filmen nicht.<br>
      Das Ticket ist übertragbar. Bei Nichterscheinen gibt es keine Erstattung.<br>
      ${NO_WITHDRAWAL}<br>
      ${escapeHtml(organizerLine())}<br>${escapeHtml(contactLine())}<br><br>
      ${mailFoot()}
    </td></tr>
  </table></td></tr></table></body></html>`;
}

function ticketMailText(order) {
  const ev = order.event;
  return [
    `Hallo ${order.name},`, '',
    `danke für deine Bestellung bei Jokes & Tonic – ${config.event.subtitle}!`, '',
    `${dateLong(ev.date)}, Einlass ${ev.doors} Uhr, Beginn ${ev.start} Uhr`,
    `${config.event.venue}, ${config.event.address}`, '',
    ...orderLines(order.tickets).map((l) => `${l.qty} × ${l.label}: ${euro(l.cents)}`),
    `${order.tickets.length} Ticket(s) bzw. QR-Code(s), Summe ${euro(order.total_cents)}${order.discount_cents ? ` (Newsletter-Rabatt −${euro(order.discount_cents)})` : ''}.`,
    taxNote(order.total_cents),
    '', ...order.tickets.map((t, i) => `Ticket ${i + 1} (${ticketLabels(order.tickets)[i]}): ${t.id}`), '',
    'Deine Tickets mit QR-Codes und die AGB hängen als PDF an dieser Mail. Tickets online ansehen:',
    `${config.baseUrl}/bestellung/${order.id}`, `Startseite: ${config.baseUrl}`, '',
    ...(order.tickets.some((t) => t.type === 'reduced') ? ['Ermäßigt: Bitte Studierendenausweis beim Einlass vorzeigen.'] : []),
    'Einlass ab 18 Jahren. Fotografieren ist erlaubt, Filmen nicht.',
    'Das Ticket ist übertragbar. Bei Nichterscheinen gibt es keine Erstattung.', NO_WITHDRAWAL, '',
    organizerLine(), contactLine(), '', legalText(),
  ].join('\n');
}

// Letzte Fehler von Brevo für die Diagnose im Admin (bis zum nächsten Neustart, dauerhaft stehen sie im Server-Log).
const brevoErrors = [];

/** Aufruf der Brevo-API. Fehler landen mit Status und Antwort im Log, aber ohne API-Key und ohne E-Mail-Adressen. */
async function brevo(route, body, { expected = [] } = {}) {
  const fail = (status, detail) => {
    const mask = (v) => v.replace(/[^\s"'/<>]+(@|%40)[^\s"'/<>]+/g, '[E-Mail]');
    const message = mask(`Brevo ${status}: ${detail}`.slice(0, 600));
    if (!expected.includes(status)) {
      const entry = `${body ? 'POST' : 'GET'} ${mask(route)} → ${message}`;
      console.error('[brevo]', entry);
      brevoErrors.unshift({ at: new Date().toISOString(), message: entry });
      brevoErrors.length = Math.min(brevoErrors.length, 10);
    }
    return new Error(message);
  };
  let res; let text;
  try {
    res = await fetch(BREVO_API + route, {
      method: body ? 'POST' : 'GET',
      signal: AbortSignal.timeout(15000),
      headers: { 'api-key': config.brevo.apiKey, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    text = await res.text();
  } catch (err) { throw fail('nicht erreichbar', err.message); }
  if (!res.ok) throw fail(res.status, text);
  let data = {};
  try { data = JSON.parse(text); } catch { /* 204 hat keinen Inhalt */ }
  return { status: res.status, text, data };
}

/** Schickt eine Mail über Brevo oder legt sie (ohne API-Key) als .eml in data/outbox ab. */
async function deliver({ to, toName, subject, text, html, attachments = [], tag }) {
  if (config.brevo.apiKey) {
    const { data } = await brevo('/smtp/email', {
      sender: { name: config.mail.fromName, email: config.mail.fromEmail },
      to: [{ email: to, ...(toName ? { name: toName } : {}) }],
      replyTo: { email: config.mail.replyTo },
      subject, textContent: text, htmlContent: html,
      ...(attachments.length ? { attachment: attachments.map((a) => ({ name: a.filename, content: a.content.toString('base64') })) } : {}),
      ...(tag ? { tags: [tag] } : {}),
    });
    return data;
  }
  const info = await fileTransport.sendMail({
    from: { name: config.mail.fromName, address: config.mail.fromEmail },
    to, replyTo: config.mail.replyTo, subject, text, html, attachments,
  });
  fs.mkdirSync(outbox, { recursive: true });
  const file = path.join(outbox, `${new Date().toISOString().replace(/[:.]/g, '-')}_${tag || 'mail'}_${Math.random().toString(36).slice(2, 6)}.eml`);
  fs.writeFileSync(file, info.message);
  console.log(`[mail] Kein Brevo-Key → gespeichert unter ${file}`);
  return info;
}

async function sendTickets(order, { subjectPrefix = '' } = {}) {
  // Brevo unterstützt keine per CID eingebetteten Bilder. Dort lädt die Mail die QR-Codes über https,
  // zusätzlich hängen sie als PNG und im PDF an. Die Outbox bettet sie wie gehabt ein.
  const inline = !config.brevo.apiKey;
  const attachments = await Promise.all(order.tickets.map(async (t, i) => ({
    filename: `ticket-${i + 1}.png`, content: await qrPng(t.id), ...(inline ? { cid: `qr-${t.id}` } : {}),
  })));
  attachments.unshift({ filename: 'tickets.pdf', content: await ticketsPdf(order) });
  attachments.push({ filename: 'agb.pdf', content: await agbPdf() });
  attachments.push({ filename: 'jokes-and-tonic.ics', content: eventIcs(order.event) });
  return deliver({
    to: order.email, toName: order.name, tag: 'tickets',
    subject: `${subjectPrefix}Deine Tickets: Jokes & Tonic am ${dateLong(order.event.date)}`,
    text: ticketMailText(order), html: ticketMailHtml(order, { inline }), attachments,
  });
}

/** Ticket-Mail mit Beispieldaten, zum Prüfen von Zustellung und Aussehen. Der QR-Code gilt nicht. */
const SAMPLE_TICKET = 'TESTMAIL-UNGUELT';
function sendTestMail(email, event) {
  return sendTickets({
    id: 'TESTMAIL', name: 'Testperson', email, event, total_cents: 2300, discount_cents: 0,
    tickets: [{ id: SAMPLE_TICKET, type: 'normal', price_cents: 2300 }],
  }, { subjectPrefix: 'Testmail: ' });
}

/** Kurzer Regeltext zum Newsletter-Rabatt, z. B. für Mail und Bestätigungsseite. */
function discountRulesText(dc = config.newsletterDiscount) {
  const label = (id) => config.ticketTypes.find((t) => t.id === id)?.label || id;
  const not = (dc.notCombinableWith || []).map((id) => (id === 'early' ? 'Early Bird' : label(id)));
  return [
    `Gilt für ${dc.maxTicketsPerCode ? `bis zu ${dc.maxTicketsPerCode} ` : ''}${dc.appliesTo.map(label).join('- oder ')}-Tickets pro Bestellung`,
    'einmal einlösbar',
    ...(not.length ? [`nicht mit ${not.join(' oder ')} kombinierbar`] : []),
  ].join(', ') + '.';
}

/** Mail mit dem persönlichen Newsletter-Rabattcode (nach dem Double-Opt-in). */
function sendDiscountCode({ email, code, percent }) {
  const dc = config.newsletterDiscount;
  const types = dc.appliesTo.map((id) => config.ticketTypes.find((t) => t.id === id)?.label || id).join(' und ');
  const rules = discountRulesText(dc);
  const url = `${config.baseUrl}/#tickets`;
  const html = `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;background:#0b0612;color:#f5f3ff;font-family:Helvetica,Arial,sans-serif">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#0b0612"><tr><td align="center" style="padding:24px 12px">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;background:#150b24;border:1px solid #3b2066;border-radius:16px">
    ${mailHead()}
    <tr><td style="padding:16px 24px 28px;text-align:center;font-size:15px;line-height:1.55">
      Schön, dass du dabei bist! Als Dankeschön bekommst du ${percent} % Rabatt auf deine nächste Bestellung.
      <div style="margin:20px 0;padding:18px;border:2px dashed #e879f9;border-radius:12px;font-family:monospace;font-size:28px;letter-spacing:3px;color:#fff">${escapeHtml(code)}</div>
      <div style="font-size:13px;color:#c4b5fd">${escapeHtml(rules)}<br>Einfach im Ticket-Checkout ins Feld „Rabattcode“ eintragen.</div>
      <p style="margin:22px 0 0"><a href="${url}" style="display:inline-block;background:#e879f9;color:#160818;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:999px">Tickets sichern</a></p>
    </td></tr>
    <tr><td style="padding:0 24px 24px;font-size:12px;color:#a78bfa;text-align:center">${escapeHtml(organizerLine())}<br><br>${mailFoot()}</td></tr>
  </table></td></tr></table></body></html>`;
  const text = [
    'Schön, dass du dabei bist!', '',
    `Dein persönlicher Code für ${percent} % Rabatt: ${code}`, rules,
    'Einfach im Ticket-Checkout ins Feld „Rabattcode“ eintragen:', url, '', organizerLine(), legalText(),
  ].join('\n');
  return deliver({ to: email, tag: 'rabattcode', subject: `Dein ${percent} %-Code für Jokes & Tonic`, text, html });
}

/** Eigene Bestätigungsmail. Der Link führt direkt auf die Seite mit dem Rabattcode. */
function sendConfirmLink(email, confirmUrl) {
  const html = `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;background:#0b0612;color:#f5f3ff;font-family:Helvetica,Arial,sans-serif">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#0b0612"><tr><td align="center" style="padding:24px 12px">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;background:#150b24;border:1px solid #3b2066;border-radius:16px">
    ${mailHead()}
    <tr><td style="padding:16px 24px 28px;text-align:center;font-size:15px;line-height:1.55">
      Bitte bestätige, dass du den Newsletter von Jokes &amp; Tonic bekommen möchtest.
      <p style="margin:22px 0"><a href="${confirmUrl}" style="display:inline-block;background:#e879f9;color:#160818;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:999px">Anmeldung bestätigen</a></p>
      <div style="font-size:13px;color:#c4b5fd">Du hast dich nicht angemeldet? Dann ignorier diese Mail einfach.</div>
    </td></tr>
    <tr><td style="padding:0 24px 24px;font-size:12px;color:#a78bfa;text-align:center">${escapeHtml(organizerLine())}<br><br>${mailFoot()}</td></tr>
  </table></td></tr></table></body></html>`;
  const text = [
    'Bitte bestätige, dass du den Newsletter von Jokes & Tonic bekommen möchtest:', confirmUrl, '',
    'Du hast dich nicht angemeldet? Dann ignorier diese Mail einfach.', '', organizerLine(), legalText(),
  ].join('\n');
  return deliver({ to: email, tag: 'newsletter-optin', subject: 'Bitte bestätige deine Newsletter-Anmeldung', text, html });
}

/**
 * Startet das Double-Opt-in. Brevo verschickt die Bestätigungsmail (Vorlage) und leitet danach auf confirmUrl um.
 * Steht die Adresse schon in der Liste oder lehnt Brevo den Aufruf ab, verschickt der Server die Bestätigungsmail selbst.
 * So kommt auch bei doppelter Anmeldung eine Mail an, und niemand sieht von außen, wer schon angemeldet ist.
 */
async function startDoubleOptIn(email, confirmUrl) {
  const b = config.brevo;
  let reason = 'Kein BREVO_API_KEY (Demo-Modus)';
  if (b.apiKey) {
    if (!b.newsletterListId || !b.doiTemplateId) throw new Error('BREVO_LIST_ID und BREVO_DOI_TEMPLATE_ID fehlen oder sind keine Zahlen.');
    const known = await brevo(`/contacts/${encodeURIComponent(email)}`, null, { expected: [404] }).catch(() => null);
    if (known?.data.listIds?.includes(b.newsletterListId)) reason = 'Adresse steht schon in der Newsletter-Liste';
    else {
      try {
        const r = await brevo('/contacts/doubleOptinConfirmation', { email, includeListIds: [b.newsletterListId], templateId: b.doiTemplateId, redirectionUrl: confirmUrl });
        return { demo: false, via: 'brevo', detail: `Brevo ${r.status}: ${r.text || '(leer)'}` };
      } catch (err) { reason = err.message; }
    }
  }
  await sendConfirmLink(email, confirmUrl);
  return { demo: !b.apiKey, via: 'server', detail: reason };
}

/** Nimmt eine bestätigte Adresse in die Newsletter-Liste auf. Vorhandene Kontakte werden aktualisiert. */
async function addToNewsletter(email) {
  if (!config.brevo.apiKey) return;
  await brevo('/contacts', { email, listIds: [config.brevo.newsletterListId], updateEnabled: true, emailBlacklisted: false });
}

/** Aktive Adressen der Newsletter-Liste (ohne gesperrte), oder null ohne Brevo. */
async function newsletterEmails() {
  const b = config.brevo;
  if (!b.apiKey || !b.newsletterListId) return null;
  const emails = new Set();
  for (let offset = 0; ; offset += 500) {
    const { contacts } = (await brevo(`/contacts/lists/${b.newsletterListId}/contacts?limit=500&offset=${offset}`)).data;
    if (!Array.isArray(contacts)) throw new Error('Unerwartete Antwort von Brevo.');
    for (const c of contacts) if (!c.emailBlacklisted) emails.add(String(c.email).toLowerCase());
    if (contacts.length < 500) return emails;
  }
}

/** Prüft Newsletter-Liste und Double-Opt-in-Vorlage in Brevo. */
async function brevoDiagnosis() {
  const b = config.brevo;
  if (!b.apiKey) return [{ ok: false, text: 'BREVO_API_KEY fehlt.' }];
  const checks = [];
  const add = (ok, text) => checks.push({ ok, text });
  if (!b.newsletterListId) add(false, 'BREVO_LIST_ID fehlt oder ist keine Zahl.');
  else {
    try { add(true, `Liste ${b.newsletterListId} gefunden: ${(await brevo(`/contacts/lists/${b.newsletterListId}`)).data.name}`); }
    catch (err) { add(false, `Liste ${b.newsletterListId}: ${err.message}`); }
  }
  if (!b.doiTemplateId) add(false, 'BREVO_DOI_TEMPLATE_ID fehlt oder ist keine Zahl.');
  else {
    try {
      const t = (await brevo(`/smtp/templates/${b.doiTemplateId}`)).data;
      add(!!t.isActive, `Vorlage ${b.doiTemplateId} (${t.name}) ist ${t.isActive ? 'aktiv' : 'nicht aktiv'}.`);
      add(!!t.doiTemplate, t.doiTemplate ? 'Brevo erkennt sie als Double-Opt-in-Vorlage.' : 'Brevo erkennt sie nicht als Double-Opt-in-Vorlage. In den Einstellungen der Vorlage das Tag „optin“ eintragen.');
      const redirect = /params\.DOIurl/i.test(t.htmlContent || '');
      add(redirect, redirect ? 'Der Bestätigungslink führt zur Seite mit dem Rabattcode.' : 'In der Vorlage fehlt {{ params.DOIurl }}. Den Link des Buttons darauf ändern, sonst führt er nicht sicher zur Seite mit dem Rabattcode.');
    } catch (err) { add(false, `Vorlage ${b.doiTemplateId}: ${err.message}`); }
  }
  return checks;
}

module.exports = { SAMPLE_TICKET, sendTestMail, eventIcs, discountRulesText, sendTickets, sendDiscountCode, startDoubleOptIn, addToNewsletter, newsletterEmails, brevoDiagnosis, brevoErrors, deliver, qrPng, qrPayload, ticketMailHtml };
