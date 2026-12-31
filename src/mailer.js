const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');
const config = require('./config');
const { qrPayload, qrPng } = require('./qr');
const { ticketsPdf, agbPdf } = require('./pdf');
const { discountLabel, venueOf, euro, dateLong, escapeHtml, taxNote, organizerLine, legalLinks, NO_WITHDRAWAL, orderLines, ticketLabels, orderNo } = require('./format');

// Versand über Brevo (Transaktions-Mails). Ohne BREVO_API_KEY werden Mails als .eml in data/outbox gespeichert.
const outbox = path.join(config.dataDir, 'outbox');
const fileTransport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
const BREVO_API = 'https://api.brevo.com/v3';

// Kopf und Fuß aller Mails führen zur Startseite.
const siteHost = () => config.baseUrl.replace(/^https?:\/\//, '');
const mailFoot = () => `<p class="small"><a href="${config.baseUrl}">${escapeHtml(siteHost())}</a><br>${legalLinks().map((l) => `<a href="${l.url}">${l.label}</a>`).join(' · ')}</p>`;

/**
 * Gerüst aller Mails. Farben stehen direkt an den Elementen, damit die Mail auch ohne <style> lesbar bleibt
 * (manche Apps entfernen es). Alles Übrige steht einmal im Kopf, das hält das HTML schlank.
 */
function layout(title, inner) {
  return `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{margin:0}td{font-family:Helvetica,Arial,sans-serif;font-size:15px;line-height:1.55}p{margin:0 0 14px}a{color:#e879f9}
.box{margin:0 0 16px;padding:14px;border-radius:12px;background:#1f1036}.small{font-size:13px;color:#c4b5fd}.ticket{padding:20px 0;border-top:1px dashed #5b3a8c}
.qr{display:block;margin:10px auto;background:#fff;border-radius:12px}.code{font-family:monospace;font-size:12px;color:#a78bfa}.warn{color:#fbbf24}
.btn{display:inline-block;background:#e879f9;color:#160818;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:999px}
.dc{margin:18px 0;padding:16px;border:2px dashed #e879f9;border-radius:12px;font-family:monospace;font-size:28px;letter-spacing:3px}</style></head>
<body bgcolor="#0b0612" style="margin:0;background:#0b0612"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#0b0612"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#150b24" style="max-width:520px;background:#150b24;border:1px solid #3b2066;border-radius:16px;color:#f5f3ff">
<tr><td align="center" style="padding:28px 24px 8px"><a href="${config.baseUrl}"><img src="${config.baseUrl}/img/logos/jokes-tonic-mail.png" width="260" height="105" alt="Jokes &amp; Tonic Logo" style="display:block;border:0;max-width:100%;height:auto"></a></td></tr>
<tr><td align="center" style="padding:12px 24px 24px;color:#f5f3ff">${inner}
<p class="small">${escapeHtml(organizerLine())}<br>${escapeHtml(contactLine())}</p>${mailFoot()}</td></tr>
</table></td></tr></table></body></html>`;
}
const contactLine = () => `Fragen: ${config.mail.replyTo}, Telefon ${config.organizer.phone}`;
const legalText = () => legalLinks().map((l) => `${l.label}: ${l.url}`).join('\n');

/**
 * Kalendereintrag (.ics) für den Abend. Das Ende ist geschätzt: zwei Stunden nach Beginn.
 * UID bleibt bei einer Verschiebung gleich, SEQUENCE steigt: So ersetzen Kalender den alten Eintrag.
 */
function eventIcs(ev, { cancel = false } = {}) {
  const utc = (d) => new Date(d).toISOString().replace(/[-:]|\.\d+/g, '');
  const esc = (v) => String(v).replace(/([\\;,])/g, '\\$1');
  return Buffer.from([
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Jokes & Tonic//Tickets//DE', `METHOD:${cancel ? 'CANCEL' : 'PUBLISH'}`, 'BEGIN:VEVENT',
    `UID:${ev.id}@jokesandtonic.de`, `SEQUENCE:${ev.ics_seq || 0}`, `DTSTAMP:${utc(Date.now())}`, ...(cancel ? ['STATUS:CANCELLED'] : []),
    `DTSTART:${utc(ev.start_utc)}`, `DTEND:${utc(new Date(ev.start_utc).getTime() + 2 * 3600e3)}`,
    `SUMMARY:${esc(`${cancel ? 'Abgesagt: ' : ''}${config.event.name} – ${config.event.subtitle}`)}`,
    `LOCATION:${esc(venueOf(ev))}`,
    `DESCRIPTION:${esc(`Einlass ${ev.doors} Uhr, Beginn ${ev.start} Uhr.`)}`,
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n'));
}

function ticketMailHtml(order, { inline = true } = {}) {
  const qrSrc = (id) => (inline ? `cid:qr-${id}` : `${config.baseUrl}/qr/${id}.png`);
  const ev = order.event;
  const n = order.tickets.length;
  const labels = ticketLabels(order.tickets);
  const lines = orderLines(order.tickets).map((l) => `${l.qty} × ${escapeHtml(l.label)}: ${euro(l.cents)}`).join('<br>');
  const tickets = order.tickets.map((t, i) => `<div class="ticket">
<p class="small" style="margin:0">Ticket ${i + 1} von ${n} · ${escapeHtml(labels[i])}</p>
<img class="qr" src="${qrSrc(t.id)}" width="240" height="240" alt="QR-Code Ticket ${i + 1} von ${n}">
<div class="code">${t.id}</div>${t.type === 'reduced' ? '\n<p class="warn" style="margin:8px 0 0">Ermäßigt: Bitte Studierendenausweis beim Einlass vorzeigen.</p>' : ''}</div>`).join('\n');
  return layout(`Deine Tickets für ${dateLong(ev.date)}`, `<p>Hallo ${escapeHtml(order.name)},<br>danke für deine Bestellung bei Jokes &amp; Tonic – ${escapeHtml(config.event.subtitle)}! Hier sind deine ${n === 1 ? 'Ticket' : `${n} Tickets`}.</p>
<div class="box"><strong style="font-size:17px">${dateLong(ev.date)}</strong><br>Einlass ${ev.doors} Uhr · Beginn ${ev.start} Uhr<br>${escapeHtml(venueOf(ev))}</div>
<p>Zeig die QR-Codes am Einlass auf dem Handy oder ausgedruckt. Jeder Code gilt einmal. Deine Tickets und die AGB hängen als PDF an dieser Mail.</p>
${tickets}
<p class="small" style="padding-top:16px;border-top:1px dashed #5b3a8c">${lines}<br>Bestellung ${escapeHtml(orderNo(order.id))} · Summe ${euro(order.total_cents)}${order.discount_cents ? ` (${discountLabel(order)} −${euro(order.discount_cents)})` : ''}<br>${escapeHtml(taxNote(order.total_cents))}</p>
<p><a href="${config.baseUrl}/bestellung/${order.id}">Tickets online ansehen</a></p>
<p class="small">Einlass ab 18 Jahren. Fotografieren ist erlaubt, Filmen nicht.<br>Das Ticket ist übertragbar. Bei Nichterscheinen gibt es keine Erstattung.<br>${NO_WITHDRAWAL}</p>`);
}

function ticketMailText(order) {
  const ev = order.event;
  return [
    `Hallo ${order.name},`, '',
    `danke für deine Bestellung bei Jokes & Tonic – ${config.event.subtitle}!`, '',
    `${dateLong(ev.date)}, Einlass ${ev.doors} Uhr, Beginn ${ev.start} Uhr`,
    venueOf(ev), '',
    ...orderLines(order.tickets).map((l) => `${l.qty} × ${l.label}: ${euro(l.cents)}`),
    `${order.tickets.length} Ticket(s) bzw. QR-Code(s), Summe ${euro(order.total_cents)}${order.discount_cents ? ` (${discountLabel(order)} −${euro(order.discount_cents)})` : ''}.`,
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
  // zusätzlich stecken sie im Ticket-PDF. Nur die Outbox (ohne Brevo) bettet sie als Bild ein.
  const inline = !config.brevo.apiKey;
  const attachments = inline ? await Promise.all(order.tickets.map(async (t, i) => ({ filename: `ticket-${i + 1}.png`, content: await qrPng(t.id), cid: `qr-${t.id}` }))) : [];
  attachments.unshift({ filename: 'tickets.pdf', content: await ticketsPdf(order) });
  attachments.push({ filename: 'agb.pdf', content: await agbPdf() });
  attachments.push({ filename: 'jokes-and-tonic.ics', content: eventIcs(order.event) });
  return deliver({
    to: order.email, toName: order.name, tag: 'tickets',
    subject: `${subjectPrefix}Deine Tickets: Jokes & Tonic am ${dateLong(order.event.date)}`,
    text: ticketMailText(order), html: ticketMailHtml(order, { inline }), attachments,
  });
}

const eventBox = (ev) => `<div class="box"><strong style="font-size:17px">${dateLong(ev.date)}</strong><br>Einlass ${ev.doors} Uhr · Beginn ${ev.start} Uhr<br>${escapeHtml(venueOf(ev))}</div>`;
const eventLine = (ev) => `${dateLong(ev.date)}, Einlass ${ev.doors} Uhr, Beginn ${ev.start} Uhr, ${venueOf(ev)}`;

/** Mail bei Verschiebung: neues Datum, aktualisierte Tickets und Kalendereintrag, Hinweis auf Erstattung (AGB Ziffer 9). */
async function sendEventMoved(order, before) {
  const ev = order.event;
  const n = order.tickets.length;
  const dayChanged = before.date !== ev.date;
  const what = dayChanged ? `vom ${dateLong(before.date)} auf ${dateLong(ev.date)} verlegt` : `am ${dateLong(ev.date)} beginnt zu einer anderen Uhrzeit`;
  const refund = order.total_cents > 0
    ? `Passt dir der neue Termin nicht? Dann erstatten wir dir den gezahlten Ticketpreis von ${euro(order.total_cents)}. Schreib dafür bis zum Beginn des neuen Termins (${dateLong(ev.date)}, ${ev.start} Uhr) an ${config.mail.replyTo} und nenn deine Bestellnummer ${orderNo(order.id)} (AGB Ziffer 9).`
    : null;
  const url = `${config.baseUrl}/bestellung/${order.id}`;
  const html = layout('Neuer Termin für deine Tickets', `<p>Hallo ${escapeHtml(order.name)},<br>die Show von Jokes &amp; Tonic ${dayChanged ? `wird ${escapeHtml(what)}` : 'bekommt eine neue Uhrzeit'}. Das ist der neue Termin:</p>
${eventBox(ev)}
<p>Deine ${n === 1 ? 'Ticket gilt' : `${n} Tickets gelten`} unverändert für den neuen Termin, die QR-Codes bleiben gültig. Im Anhang findest du deine Tickets mit dem neuen Datum und einen aktualisierten Kalendereintrag.</p>
${refund ? `<p>${escapeHtml(refund).replace(escapeHtml(config.mail.replyTo), `<a href="mailto:${config.mail.replyTo}">${config.mail.replyTo}</a>`)}</p>` : ''}
<p><a href="${url}">Tickets online ansehen</a></p>
<p class="small">Bestellung ${escapeHtml(orderNo(order.id))} · ${n} ${n === 1 ? 'Ticket' : 'Tickets'}</p>`);
  const text = [
    `Hallo ${order.name},`, '', `die Show von Jokes & Tonic ${dayChanged ? `wird ${what}` : 'bekommt eine neue Uhrzeit'}.`, '',
    `Neuer Termin: ${eventLine(ev)}`, '',
    `Deine ${n === 1 ? 'Ticket gilt' : `${n} Tickets gelten`} unverändert für den neuen Termin, die QR-Codes bleiben gültig. Im Anhang findest du deine Tickets mit dem neuen Datum und einen aktualisierten Kalendereintrag.`, '',
    ...(refund ? [refund, ''] : []), 'Tickets online ansehen:', url, `Bestellung ${orderNo(order.id)}`, '',
    organizerLine(), contactLine(), '', legalText(),
  ].join('\n');
  return deliver({
    to: order.email, toName: order.name, tag: 'verlegung',
    subject: `Neuer Termin: Jokes & Tonic am ${dateLong(ev.date)}`, text, html,
    attachments: [{ filename: 'tickets.pdf', content: await ticketsPdf(order) }, { filename: 'jokes-and-tonic.ics', content: eventIcs(ev) }],
  });
}

/** Mail bei Absage: Erstattung läuft automatisch, QR-Codes gelten nicht mehr. */
function sendEventCancelled(order) {
  const ev = order.event;
  const paid = order.provider === 'stripe' && order.total_cents > 0;
  const money = paid
    ? `Den vollen Ticketpreis von ${euro(order.total_cents)} erstatten wir dir automatisch über Stripe auf das Zahlungsmittel, mit dem du bezahlt hast. Je nach Bank dauert das einige Werktage. Du musst dafür nichts tun.`
    : null;
  const html = layout('Show abgesagt', `<p>Hallo ${escapeHtml(order.name)},<br>leider müssen wir die Show von Jokes &amp; Tonic am ${dateLong(ev.date)} absagen. Das tut uns sehr leid.</p>
${eventBox(ev)}
${money ? `<p>${escapeHtml(money)}</p>` : ''}
<p>Deine QR-Codes für diesen Termin sind damit ungültig. Die nächsten Termine findest du auf <a href="${config.baseUrl}">${escapeHtml(siteHost())}</a>.</p>
<p class="small">Bestellung ${escapeHtml(orderNo(order.id))}</p>`);
  const text = [
    `Hallo ${order.name},`, '', `leider müssen wir die Show von Jokes & Tonic am ${dateLong(ev.date)} absagen. Das tut uns sehr leid.`, '',
    `Abgesagt: ${eventLine(ev)}`, '', ...(money ? [money, ''] : []),
    'Deine QR-Codes für diesen Termin sind damit ungültig. Die nächsten Termine findest du hier:', config.baseUrl, `Bestellung ${orderNo(order.id)}`, '',
    organizerLine(), contactLine(), '', legalText(),
  ].join('\n');
  return deliver({
    to: order.email, toName: order.name, tag: 'absage',
    subject: `Abgesagt: Jokes & Tonic am ${dateLong(ev.date)}`, text, html,
    attachments: [{ filename: 'jokes-and-tonic.ics', content: eventIcs(ev, { cancel: true }) }],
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
  const html = layout(`Dein ${percent} %-Code`, `<p>Schön, dass du dabei bist! Als Dankeschön bekommst du ${percent} % Rabatt auf deine nächste Bestellung bei Jokes &amp; Tonic.</p>
<div class="dc">${escapeHtml(code)}</div>
<p class="small">${escapeHtml(rules)}<br>Einfach im Ticket-Checkout ins Feld „Rabattcode“ eintragen.</p>
<p><a class="btn" href="${url}" style="color:#160818">Tickets sichern</a></p>`);
  const text = [
    'Schön, dass du dabei bist!', '',
    `Dein persönlicher Code für ${percent} % Rabatt: ${code}`, rules,
    'Einfach im Ticket-Checkout ins Feld „Rabattcode“ eintragen:', url, '', organizerLine(), contactLine(), '', legalText(),
  ].join('\n');
  return deliver({ to: email, tag: 'rabattcode', subject: `Dein ${percent} %-Code für Jokes & Tonic`, text, html });
}

/** Eigene Bestätigungsmail. Der Link führt direkt auf die Seite mit dem Rabattcode. */
function sendConfirmLink(email, confirmUrl) {
  const html = layout('Newsletter-Anmeldung bestätigen', `<p>Bitte bestätige, dass du den Newsletter von Jokes &amp; Tonic bekommen möchtest. Darin erfährst du etwa einmal im Monat, wann der Vorverkauf startet und wer auf der Bühne steht.</p>
<p><a class="btn" href="${confirmUrl}" style="color:#160818">Anmeldung bestätigen</a></p>
<p class="small">Du hast dich nicht angemeldet? Dann ignorier diese Mail einfach, wir schreiben dir dann nicht.</p>`);
  const text = [
    'Bitte bestätige, dass du den Newsletter von Jokes & Tonic bekommen möchtest. Darin erfährst du etwa einmal im Monat, wann der Vorverkauf startet und wer auf der Bühne steht.', '', 'Anmeldung bestätigen:', confirmUrl, '',
    'Du hast dich nicht angemeldet? Dann ignorier diese Mail einfach, wir schreiben dir dann nicht.', '', organizerLine(), contactLine(), '', legalText(),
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

module.exports = {
  sendEventMoved, sendEventCancelled, SAMPLE_TICKET, sendTestMail, eventIcs, discountRulesText, sendTickets, sendDiscountCode, startDoubleOptIn, addToNewsletter, newsletterEmails, brevoDiagnosis, brevoErrors, deliver, qrPng, qrPayload, ticketMailHtml };
