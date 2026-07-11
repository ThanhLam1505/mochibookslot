import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export async function sendBookingEmail({ bookingId, fields, bill, receivedAt }) {
  const to = firstPresent(process.env.STREAMER_EMAIL, process.env.SMTP_TO, process.env.SMTP_USER);
  const from = firstPresent(process.env.MAIL_FROM, process.env.SMTP_USER);

  if (!to) {
    throw new Error('STREAMER_EMAIL chua duoc cau hinh');
  }

  if (!from) {
    throw new Error('MAIL_FROM hoac SMTP_USER chua duoc cau hinh');
  }

  const subject = `[Bookslot] ${fields.customerName} - ${fields.preferredTime || 'Booking moi'}`;
  const html = renderHtml({ bookingId, fields, bill, receivedAt });
  const text = renderText({ bookingId, fields, bill, receivedAt });
  const attachment = await fs.readFile(bill.path);

  return sendMail({
    from,
    fromName: process.env.MAIL_FROM_NAME || 'Book Slot',
    to,
    subject,
    html,
    text,
    attachments: [
      {
        filename: bill.originalName || bill.filename,
        contentType: bill.contentType,
        content: attachment
      }
    ]
  });
}

async function sendMail(message) {
  const mode = (process.env.EMAIL_MODE || 'smtp').toLowerCase();

  if (mode === 'log') {
    const dataDir = process.env.DATA_DIR
      ? path.resolve(process.env.DATA_DIR)
      : path.join(__dirname, 'data');
    await fs.mkdir(dataDir, { recursive: true });
    const previewPath = path.join(dataDir, `email-preview-${Date.now()}.html`);
    await fs.writeFile(previewPath, message.html, 'utf8');
    return { mode: 'log', previewPath };
  }

  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || 465);
  const secure = parseBoolean(process.env.SMTP_SECURE, port === 465);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;

  if (!host || !user || !pass) {
    throw new Error('SMTP_HOST, SMTP_USER va SMTP_PASS bat buoc khi EMAIL_MODE=smtp');
  }

  const envelopeFrom = extractEmail(message.from);
  const recipients = splitRecipients(message.to);
  const raw = buildMimeMessage(message, envelopeFrom, recipients);
  await sendViaSmtp({ host, port, secure, user, pass, envelopeFrom, recipients, raw });
  return { mode: 'smtp' };
}

async function sendViaSmtp({ host, port, secure, user, pass, envelopeFrom, recipients, raw }) {
  let socket = await openSocket({ host, port, secure });
  let reader = new SmtpReader(socket);

  await expect(reader, [220]);
  await command(socket, reader, `EHLO ${smtpHostName()}`, [250]);

  const shouldStartTls = !secure && parseBoolean(process.env.SMTP_STARTTLS, true);
  if (shouldStartTls) {
    await command(socket, reader, 'STARTTLS', [220]);
    reader.detach();
    socket = await upgradeSocket(socket, host);
    reader = new SmtpReader(socket);
    await command(socket, reader, `EHLO ${smtpHostName()}`, [250]);
  }

  const authPayload = Buffer.from(`\u0000${user}\u0000${pass}`, 'utf8').toString('base64');
  await command(socket, reader, `AUTH PLAIN ${authPayload}`, [235]);
  await command(socket, reader, `MAIL FROM:<${envelopeFrom}>`, [250]);

  for (const recipient of recipients) {
    await command(socket, reader, `RCPT TO:<${recipient}>`, [250, 251]);
  }

  await command(socket, reader, 'DATA', [354]);
  socket.write(`${dotStuff(raw)}\r\n.\r\n`);
  await expect(reader, [250]);

  try {
    await command(socket, reader, 'QUIT', [221]);
  } finally {
    socket.end();
  }
}

function openSocket({ host, port, secure }) {
  return new Promise((resolve, reject) => {
    const rejectUnauthorized = parseBoolean(process.env.SMTP_TLS_REJECT_UNAUTHORIZED, true);
    const socket = secure
      ? tls.connect({ host, port, servername: host, rejectUnauthorized })
      : net.connect({ host, port });

    const eventName = secure ? 'secureConnect' : 'connect';
    const timer = setTimeout(() => {
      socket.destroy(new Error('Ket noi SMTP qua thoi gian cho'));
    }, 30000);

    socket.once(eventName, () => {
      clearTimeout(timer);
      socket.setTimeout(30000);
      resolve(socket);
    });

    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function upgradeSocket(socket, host) {
  return new Promise((resolve, reject) => {
    const rejectUnauthorized = parseBoolean(process.env.SMTP_TLS_REJECT_UNAUTHORIZED, true);
    const secureSocket = tls.connect({
      socket,
      servername: host,
      rejectUnauthorized
    });

    secureSocket.once('secureConnect', () => resolve(secureSocket));
    secureSocket.once('error', reject);
  });
}

class SmtpReader {
  constructor(socket) {
    this.socket = socket;
    this.buffer = '';
    this.waiter = null;
    this.onData = (chunk) => {
      this.buffer += chunk.toString('utf8');
      this.flush();
    };
    this.onError = (error) => this.fail(error);
    this.onEnd = () => this.fail(new Error('Ket noi SMTP da dong'));

    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('end', this.onEnd);
  }

  read() {
    if (this.waiter) {
      return Promise.reject(new Error('Dang cho phan hoi SMTP khac'));
    }

    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
      this.flush();
    });
  }

  flush() {
    if (!this.waiter) {
      return;
    }

    const parsed = parseSmtpResponse(this.buffer);
    if (!parsed) {
      return;
    }

    this.buffer = parsed.rest;
    const waiter = this.waiter;
    this.waiter = null;
    waiter.resolve(parsed.response);
  }

  fail(error) {
    if (!this.waiter) {
      return;
    }

    const waiter = this.waiter;
    this.waiter = null;
    waiter.reject(error);
  }

  detach() {
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onError);
    this.socket.off('end', this.onEnd);
  }
}

function parseSmtpResponse(buffer) {
  if (buffer.length < 4) {
    return null;
  }

  const code = buffer.slice(0, 3);
  if (!/^\d{3}$/.test(code)) {
    return null;
  }

  let cursor = 0;
  const lines = [];

  while (cursor < buffer.length) {
    const nextLine = buffer.indexOf('\n', cursor);
    if (nextLine === -1) {
      return null;
    }

    const rawLine = buffer.slice(cursor, nextLine).replace(/\r$/, '');
    lines.push(rawLine);
    cursor = nextLine + 1;

    if (rawLine.startsWith(`${code} `)) {
      return {
        response: {
          code: Number(code),
          lines,
          text: lines.join('\n')
        },
        rest: buffer.slice(cursor)
      };
    }
  }

  return null;
}

async function command(socket, reader, line, expectedCodes) {
  socket.write(`${line}\r\n`);
  return expect(reader, expectedCodes);
}

async function expect(reader, expectedCodes) {
  const response = await reader.read();
  if (!expectedCodes.includes(response.code)) {
    throw new Error(`SMTP tra ve ${response.code}: ${response.text}`);
  }
  return response;
}

function buildMimeMessage(message, envelopeFrom, recipients) {
  const mixedBoundary = `mixed-${randomUUID()}`;
  const altBoundary = `alt-${randomUUID()}`;
  const fromHeader = formatAddress(message.fromName, message.from);
  const toHeader = recipients.join(', ');

  const headers = [
    `From: ${fromHeader}`,
    `To: ${toHeader}`,
    `Subject: ${encodeHeader(message.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${randomUUID()}@bookslot.local>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`
  ];

  const parts = [
    headers.join('\r\n'),
    '',
    `--${mixedBoundary}`,
    `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
    '',
    `--${altBoundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    toBase64Lines(message.text),
    `--${altBoundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    toBase64Lines(message.html),
    `--${altBoundary}--`
  ];

  for (const attachment of message.attachments || []) {
    const filename = sanitizeHeader(attachment.filename || 'bill');
    parts.push(
      `--${mixedBoundary}`,
      `Content-Type: ${attachment.contentType || 'application/octet-stream'}; name="${filename}"`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${filename}"`,
      '',
      toBase64Lines(attachment.content)
    );
  }

  parts.push(`--${mixedBoundary}--`, '');
  return parts.join('\r\n');
}

function renderHtml({ bookingId, fields, bill, receivedAt }) {
  const rows = [
    ['Ma booking', bookingId],
    ['Ho ten', fields.customerName],
    ['Email', fields.email],
    ['ID TikTok', fields.tiktokId],
    ['Game', fields.gameName],
    ['ID game', fields.gameUid || 'Khong cung cap'],
    ['Ngay book', fields.bookingDate || 'Khong cung cap'],
    ['Khung gio', fields.startTime && fields.endTime ? `${fields.startTime}h-${fields.endTime}h` : fields.preferredTime],
    ['So gio', fields.durationHours ? `${fields.durationHours} gio` : 'Khong cung cap'],
    ['Bang gia', fields.bookingModeLabel || 'Khong cung cap'],
    ['Gia du kien', fields.priceEstimate || 'Khong cung cap'],
    ['Kenh lien he them', fields.contact || 'Khong cung cap'],
    ['Ghi chu', fields.note || 'Khong co'],
    ['Thoi gian gui', formatDateTime(receivedAt)],
    ['File bill', `${bill.originalName || bill.filename} (${formatBytes(bill.size)})`]
  ];

  const tableRows = rows
    .map(([label, value]) => `
      <tr>
        <td style="padding:10px 14px;border-bottom:1px solid #e5e7eb;color:#64748b;width:190px;">${escapeHtml(label)}</td>
        <td style="padding:10px 14px;border-bottom:1px solid #e5e7eb;color:#111827;font-weight:600;">${escapeHtml(value)}</td>
      </tr>`)
    .join('');

  return `<!doctype html>
<html>
  <body style="margin:0;background:#f6f7fb;font-family:Arial,sans-serif;color:#111827;">
    <div style="max-width:720px;margin:0 auto;padding:28px;">
      <div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:14px;overflow:hidden;">
        <div style="background:#111827;color:#ffffff;padding:20px 24px;">
          <h1 style="font-size:22px;margin:0;">Co booking slot moi</h1>
          <p style="margin:8px 0 0;color:#d1d5db;">Anh bill da duoc dinh kem trong email nay.</p>
        </div>
        <table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;">
          ${tableRows}
        </table>
      </div>
    </div>
  </body>
</html>`;
}

function renderText({ bookingId, fields, bill, receivedAt }) {
  return [
    'Co booking slot moi',
    `Ma booking: ${bookingId}`,
    `Ho ten: ${fields.customerName}`,
    `Email: ${fields.email}`,
    `ID TikTok: ${fields.tiktokId}`,
    `Game: ${fields.gameName}`,
    `ID game: ${fields.gameUid || 'Khong cung cap'}`,
    `Ngay book: ${fields.bookingDate || 'Khong cung cap'}`,
    `Khung gio: ${fields.startTime && fields.endTime ? `${fields.startTime}h-${fields.endTime}h` : fields.preferredTime}`,
    `So gio: ${fields.durationHours ? `${fields.durationHours} gio` : 'Khong cung cap'}`,
    `Bang gia: ${fields.bookingModeLabel || 'Khong cung cap'}`,
    `Gia du kien: ${fields.priceEstimate || 'Khong cung cap'}`,
    `Kenh lien he them: ${fields.contact || 'Khong cung cap'}`,
    `Ghi chu: ${fields.note || 'Khong co'}`,
    `Thoi gian gui: ${formatDateTime(receivedAt)}`,
    `File bill: ${bill.originalName || bill.filename} (${formatBytes(bill.size)})`
  ].join('\n');
}

function splitRecipients(value) {
  return String(value)
    .split(',')
    .map((item) => extractEmail(item.trim()))
    .filter(Boolean);
}

function extractEmail(value) {
  const match = String(value).match(/<([^>]+)>/);
  return sanitizeHeader((match ? match[1] : value).trim());
}

function formatAddress(name, email) {
  const address = extractEmail(email);
  if (!name) {
    return `<${address}>`;
  }
  return `${encodeHeader(name)} <${address}>`;
}

function encodeHeader(value) {
  const clean = sanitizeHeader(value);
  if (/^[\x20-\x7e]*$/.test(clean)) {
    return clean;
  }
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function sanitizeHeader(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

function toBase64Lines(value) {
  const encoded = Buffer.isBuffer(value)
    ? value.toString('base64')
    : Buffer.from(String(value), 'utf8').toString('base64');
  return encoded.match(/.{1,76}/g)?.join('\r\n') || '';
}

function dotStuff(message) {
  return message
    .replace(/\r?\n/g, '\r\n')
    .replace(/^\./gm, '..')
    .replace(/\r\n?$/, '');
}

function smtpHostName() {
  return (os.hostname() || 'localhost').replace(/[^a-zA-Z0-9.-]/g, '') || 'localhost';
}

function firstPresent(...values) {
  return values.find((value) => String(value || '').trim()) || '';
}

function parseBoolean(value, fallback) {
  if (value === undefined || value === '') {
    return fallback;
  }
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatDateTime(value) {
  return new Intl.DateTimeFormat('vi-VN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: process.env.APP_TIMEZONE || 'Asia/Ho_Chi_Minh'
  }).format(new Date(value));
}
