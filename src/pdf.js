const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const config = require('./config');
const { qrPng } = require('./qr');
const { discountLabel, venueOf, euro, dateLong, ticketLabels, orderNo, legalLinks, NO_WITHDRAWAL } = require('./format');

const root = path.join(__dirname, '..');
const font = (family, weight) => path.join(root, 'node_modules/@fontsource', family, `files/${family}-latin-${weight}-normal.woff`);
const LOGO = path.join(root, 'public/img/logos/jokes-tonic-mail.png');
const ACCENT = '#a21caf';
const INK = '#16131a';
const GREY = '#5f5a68';

/** Alle Tickets einer Bestellung als PDF, eine A4-Seite pro Ticket. */
async function ticketsPdf(order) {
  const qrs = await Promise.all(order.tickets.map((t) => qrPng(t.id)));
  const labels = ticketLabels(order.tickets);
  const o = config.organizer;
  const doc = new PDFDocument({ size: 'A4', margin: 0, autoFirstPage: false, info: { Title: `Tickets ${config.event.name} ${order.event.date}`, Author: config.event.name } });
  const chunks = [];
  const done = new Promise((resolve, reject) => {
    doc.on('data', (c) => chunks.push(c)).on('end', () => resolve(Buffer.concat(chunks))).on('error', reject);
  });
  doc.registerFont('head', font('anton', 400)).registerFont('text', font('inter', 400)).registerFont('bold', font('inter', 600));

  order.tickets.forEach((t, i) => {
    doc.addPage();
    const W = doc.page.width;
    const M = 56;
    const line = (text, y, f, size, color = INK, extra = {}) => doc.font(f).fontSize(size).fillColor(color).text(text, M, y, { width: W - 2 * M, align: 'center', ...extra });

    doc.rect(0, 0, W, 8).fill(ACCENT);
    doc.image(LOGO, (W - 230) / 2, 30, { width: 230 });
    line(`${config.event.name} – ${config.event.subtitle}`, 132, 'bold', 13, GREY);
    line(dateLong(order.event.date), 156, 'head', 32);
    line(`Einlass ${order.event.doors} Uhr · Beginn ${order.event.start} Uhr`, 208, 'bold', 14);
    line(venueOf(order.event), 229, 'text', 13, GREY);

    doc.roundedRect(M, 262, W - 2 * M, 36, 6).fill(ACCENT);
    doc.font('bold').fontSize(14).fillColor('#fff')
      .text(labels[i], M + 16, 271, { lineBreak: false })
      .text(`Ticket ${i + 1}/${order.tickets.length}`, M, 271, { width: W - 2 * M - 16, align: 'right' });

    doc.image(qrs[i], (W - 270) / 2, 306, { width: 270 });
    doc.font('Courier-Bold').fontSize(15).fillColor(INK).text(t.id, M, 582, { width: W - 2 * M, align: 'center' });

    doc.moveTo(M, 618).lineTo(W - M, 618).lineWidth(0.8).strokeColor('#d6d2dc').stroke();
    const pair = (label, value, align) => {
      doc.font('text').fontSize(10).fillColor(GREY).text(label, M, 630, { width: W - 2 * M, align });
      doc.font('bold').fontSize(14).fillColor(INK).text(value, M, 644, { width: W - 2 * M, align });
    };
    pair('Bestellnummer', orderNo(order.id), 'left');
    pair('Preis', t.type === 'guest' ? 'Freiticket' : `${euro(t.price_cents)} inkl. ${config.vatRate} % USt.`, 'right');
    if (t.discount_cents) {
      doc.font('text').fontSize(9.5).fillColor(GREY)
        .text(`statt ${euro(t.price_cents + t.discount_cents)}, ${discountLabel(order)} −${euro(t.discount_cents)}`, M, 663, { width: W - 2 * M, align: 'right' });
    }

    line([
      ...(t.type === 'reduced' ? ['Ermäßigt: Bitte Studierendenausweis beim Einlass vorzeigen.'] : []),
      'Einlass ab 18 Jahren. Fotografieren ist erlaubt, Filmen nicht.',
      'Jeder QR-Code gilt einmal. Das Ticket ist übertragbar.',
      NO_WITHDRAWAL,
    ].join('\n'), 682, 'text', 11, INK, { lineGap: 3 });
    line(`Veranstalterin: ${o.name} (${o.stageName})\n${o.street}, ${o.city} · Steuernummer ${o.taxNumber}`, 764, 'text', 9.5, GREY, { lineGap: 2 });
    // Ausgeschrieben, damit die Adressen auch auf dem Ausdruck stehen
    const links = legalLinks().map((l) => ({ ...l, text: l.url.replace(/^https?:\/\//, '') }));
    doc.font('text').fontSize(9.5).fillColor(GREY);
    const gap = 18;
    let x = (W - links.reduce((s, l) => s + doc.widthOfString(l.text), gap * (links.length - 1))) / 2;
    for (const l of links) { doc.text(l.text, x, 796, { lineBreak: false, link: l.url, underline: true }); x += doc.widthOfString(l.text) + gap; }
  });
  doc.end();
  return done;
}

/** Die AGB als PDF, erzeugt aus public/agb.html. So gibt es nur einen Text zu pflegen. */
let agb;
function agbPdf() {
  agb ??= new Promise((resolve, reject) => {
    const main = fs.readFileSync(path.join(root, 'public/agb.html'), 'utf8').match(/<main[\s\S]*<\/main>/)[0];
    const doc = new PDFDocument({ size: 'A4', margin: 56, info: { Title: `AGB ${config.event.name}`, Author: config.organizer.name } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c)).on('end', () => resolve(Buffer.concat(chunks))).on('error', reject);
    doc.registerFont('head', font('anton', 400)).registerFont('text', font('inter', 400)).registerFont('bold', font('inter', 600));
    const plain = (s) => s.replace(/<br>/g, '\n').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&');
    for (const [, tag, html] of main.matchAll(/<(h1|h2|p|li)\b[^>]*>([\s\S]*?)<\/\1>/g)) {
      if (tag === 'h1' || tag === 'h2') {
        if (doc.y > doc.page.height - 130) doc.addPage(); // keine Überschrift allein am Seitenende
        doc.moveDown(tag === 'h1' ? 0 : 0.5).font('head').fontSize(tag === 'h1' ? 24 : 14).fillColor(INK).text(plain(html)).moveDown(0.3);
        continue;
      }
      const runs = html.split(/(<b>[\s\S]*?<\/b>)/).filter(Boolean);
      if (tag === 'li') runs.unshift('–  ');
      doc.fontSize(10).fillColor(INK);
      runs.forEach((r, i) => doc.font(r.startsWith('<b>') ? 'bold' : 'text').text(plain(r), { continued: i < runs.length - 1, lineGap: 2 }));
      doc.moveDown(0.5);
    }
    doc.end();
  });
  return agb;
}

module.exports = { ticketsPdf, agbPdf };
