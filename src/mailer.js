const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');
const QRCode = require('qrcode');
const config = require('./config');
const { euro, dateLong, typeLabel, escapeHtml } = require('./format');

// Ohne SMTP-Zugang (Entwicklung) werden Mails als .eml in data/outbox gespeichert statt verschickt.
const outbox = path.join(config.dataDir, 'outbox');
const transport = config.smtp
  ? nodemailer.createTransport(config.smtp)
  : nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });

const qrPayload = (ticketId) => `JT1:${ticketId}`;
const qrPng = (ticketId) => QRCode.toBuffer(qrPayload(ticketId), { errorCorrectionLevel: 'M', margin: 2, width: 480 });

function ticketMailHtml(order) {
  const ev = order.event;
  const orderUrl = `${config.baseUrl}/bestellung/${order.id}`;
  const rows = order.tickets.map((t, i) => `
    <tr><td style="padding:24px 0;border-top:1px dashed #5b3a8c;text-align:center">
      <div style="font-size:13px;color:#c4b5fd;letter-spacing:2px;text-transform:uppercase">Ticket ${i + 1} von ${order.tickets.length} · ${escapeHtml(typeLabel(t.type))}</div>
      <img src="cid:qr-${t.id}" width="240" height="240" alt="QR-Code Ticket ${i + 1}" style="display:block;margin:12px auto;background:#fff;border-radius:12px">
      <div style="font-family:monospace;font-size:12px;color:#a78bfa">${t.id}</div>
      ${t.type === 'reduced' ? '<div style="margin-top:8px;font-size:13px;color:#fbbf24">Ermäßigt: Bitte Nachweis am Einlass zeigen.</div>' : ''}
    </td></tr>`).join('');

  return `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;background:#0b0612;color:#f5f3ff;font-family:Helvetica,Arial,sans-serif">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#0b0612"><tr><td align="center" style="padding:24px 12px">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;background:#150b24;border:1px solid #3b2066;border-radius:16px">
    <tr><td style="padding:28px 24px 8px;text-align:center">
      <div style="font-size:30px;font-weight:800;color:#e879f9;letter-spacing:1px">JOKES &amp; TONIC</div>
      <div style="font-size:14px;color:#c4b5fd;letter-spacing:3px;text-transform:uppercase">${escapeHtml(config.event.subtitle)}</div>
    </td></tr>
    <tr><td style="padding:16px 24px;text-align:center;font-size:15px;line-height:1.5">
      Hallo ${escapeHtml(order.name)},<br>danke für deine Bestellung! Hier sind deine Tickets.
      <div style="margin:16px 0;padding:14px;border-radius:12px;background:#1f1036">
        <strong style="font-size:17px">${dateLong(ev.date)}</strong><br>
        Einlass ${ev.doors} Uhr · Beginn ${ev.start} Uhr<br>
        ${escapeHtml(config.event.venue)}, ${escapeHtml(config.event.address)}
      </div>
      Zeig die QR-Codes am Einlass auf dem Handy oder ausgedruckt. Jeder Code gilt einmal.
    </td></tr>
    <tr><td style="padding:0 24px"><table role="presentation" width="100%">${rows}</table></td></tr>
    <tr><td style="padding:16px 24px 24px;font-size:13px;color:#c4b5fd;line-height:1.6;text-align:center">
      Bestellung ${escapeHtml(order.id.slice(0, 8))} · Summe ${euro(order.total_cents)}<br>
      <a href="${orderUrl}" style="color:#e879f9">Tickets online ansehen</a><br><br>
      Tickets sind übertragbar, eine Rückerstattung ist nicht möglich.<br>
      Veranstalterin: ${escapeHtml(config.organizer.name)} (${escapeHtml(config.organizer.stageName)}), ${escapeHtml(config.organizer.street)}, ${escapeHtml(config.organizer.city)}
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
    `${order.tickets.length} Ticket(s), Summe ${euro(order.total_cents)}.`,
    'Die QR-Codes hängen an dieser Mail. Online ansehen:',
    `${config.baseUrl}/bestellung/${order.id}`, '',
    'Tickets sind übertragbar, eine Rückerstattung ist nicht möglich.', '',
    `${config.organizer.name} (${config.organizer.stageName})`,
  ].join('\n');
}

async function sendTickets(order) {
  const attachments = await Promise.all(order.tickets.map(async (t, i) => ({
    filename: `ticket-${i + 1}.png`, content: await qrPng(t.id), cid: `qr-${t.id}`,
  })));
  const msg = {
    from: config.mailFrom,
    to: order.email,
    replyTo: config.organizer.email,
    subject: `Deine Tickets: Jokes & Tonic am ${dateLong(order.event.date)}`,
    text: ticketMailText(order),
    html: ticketMailHtml(order),
    attachments,
  };
  const info = await transport.sendMail(msg);
  if (!config.smtp) {
    fs.mkdirSync(outbox, { recursive: true });
    const file = path.join(outbox, `${new Date().toISOString().replace(/[:.]/g, '-')}_${order.id.slice(0, 8)}.eml`);
    fs.writeFileSync(file, info.message);
    console.log(`[mail] Kein SMTP konfiguriert → gespeichert unter ${file}`);
  }
  return info;
}

module.exports = { sendTickets, qrPng, qrPayload, ticketMailHtml };
