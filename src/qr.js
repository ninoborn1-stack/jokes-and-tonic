const QRCode = require('qrcode');

const qrPayload = (ticketId) => `JT1:${ticketId}`;
const qrPng = (ticketId) => QRCode.toBuffer(qrPayload(ticketId), { errorCorrectionLevel: 'M', margin: 2, width: 480 });

module.exports = { qrPayload, qrPng };
