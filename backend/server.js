import fs from 'node:fs/promises';
import fssync from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sendBookingEmail } from './mailer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadEnv(path.join(__dirname, '.env'));

const ROOT_DIR = path.resolve(__dirname, '..');
const FRONTEND_DIR = path.join(ROOT_DIR, 'frontend');
const UPLOAD_DIR = process.env.UPLOAD_DIR
  ? path.resolve(process.env.UPLOAD_DIR)
  : path.join(__dirname, 'uploads');
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, 'data');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 8);
const MAX_BODY_BYTES = Math.max(1, MAX_UPLOAD_MB) * 1024 * 1024;
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS || 900000);
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX || 20);
const BOOKING_START_HOUR = 18;
const BOOKING_END_HOUR = 23;
const MAX_SLOT_PER_HOUR = 3;
const BOOKING_RATES = {
  solo: 30000,
  team: 60000
};

const BOOKING_OPTIONS = [
  {
    id: 'slot-60',
    label: 'Book slot 1 giờ',
    description: 'Phù hợp cho duo, team nhỏ',
    badge: 'Phổ biến'
  },
  {
    id: 'slot-120',
    label: 'Book slot 2 giờ',
    description: 'Khung dài cho leo rank hoặc series',
    badge: 'Dài'
  },
  {
    id: 'rank-push',
    label: 'Leo rank cùng streamer',
    description: 'Tập trung try-hard và giao tiếp liên tục',
    badge: 'Rank'
  },
  {
    id: 'custom',
    label: 'Slot theo yêu cầu',
    description: 'Nếu bạn cần lịch riêng hoặc nội dung đặc biệt',
    badge: 'Tùy chỉnh'
  }
];

const MIME_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'application/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.svg', 'image/svg+xml'],
  ['.ico', 'image/x-icon']
]);

const ALLOWED_BILL_TYPES = new Map([
  ['image/jpeg', '.jpg'],
  ['image/png', '.png'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif']
]);

const attempts = new Map();

await fs.mkdir(UPLOAD_DIR, { recursive: true });
await fs.mkdir(DATA_DIR, { recursive: true });

const server = http.createServer(async (req, res) => {
  try {
    await route(req, res);
  } catch (error) {
    console.error(error);
    sendJson(res, 500, {
      ok: false,
      message: 'He thong dang ban. Vui long thu lai sau.'
    });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Bookslot server dang chay tai http://${HOST}:${PORT}`);
});

async function route(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'GET' && url.pathname === '/api/options') {
    sendJson(res, 200, {
      ok: true,
      options: BOOKING_OPTIONS,
      maxUploadMb: MAX_UPLOAD_MB,
      schedule: buildScheduleConfig()
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/availability') {
    const date = url.searchParams.get('date') || '';
    if (!isValidBookingDate(date)) {
      sendJson(res, 400, {
        ok: false,
        message: 'Ngay book khong hop le.'
      });
      return;
    }

    const records = await readBookingRecords();
    sendJson(res, 200, {
      ok: true,
      date,
      schedule: buildScheduleConfig(),
      segments: buildAvailability(date, records)
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/bookings') {
    if (!checkRateLimit(getClientIp(req))) {
      sendJson(res, 429, {
        ok: false,
        message: 'Ban gui qua nhieu lan. Vui long doi mot luc roi thu lai.'
      });
      return;
    }

    await handleBooking(req, res);
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { ok: false, message: 'Phuong thuc khong duoc ho tro.' });
    return;
  }

  await serveStatic(url.pathname, res, req.method === 'HEAD');
}

async function handleBooking(req, res) {
  const contentType = req.headers['content-type'] || '';
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    sendJson(res, 400, {
      ok: false,
      message: 'Du lieu gui len khong dung dinh dang.'
    });
    return;
  }

  let body;
  try {
    body = await readRequestBody(req, MAX_BODY_BYTES);
  } catch (error) {
    sendJson(res, 413, {
      ok: false,
      message: `File bill toi da ${MAX_UPLOAD_MB}MB.`
    });
    return;
  }

  const { fields, files } = parseMultipart(body, contentType);
  const cleanFields = normalizeFields(fields);
  const validationError = validateFields(cleanFields);

  if (validationError) {
    sendJson(res, 400, {
      ok: false,
      message: validationError
    });
    return;
  }

  const capacityError = await validateScheduleCapacity(cleanFields);
  if (capacityError) {
    sendJson(res, 409, {
      ok: false,
      message: capacityError
    });
    return;
  }

  applyBookingScheduleFields(cleanFields);

  const billFile = files.bill;
  const billError = validateBill(billFile);

  if (billError) {
    sendJson(res, 400, {
      ok: false,
      message: billError
    });
    return;
  }

  const bookingId = createBookingId();
  const extension = ALLOWED_BILL_TYPES.get(billFile.contentType) || '.jpg';
  const storedBillName = `${bookingId}${extension}`;
  const storedBillPath = path.join(UPLOAD_DIR, storedBillName);
  await fs.writeFile(storedBillPath, billFile.content);

  const receivedAt = new Date().toISOString();
  const bill = {
    filename: storedBillName,
    originalName: safeFileName(billFile.filename),
    contentType: billFile.contentType,
    size: billFile.content.length,
    path: storedBillPath
  };

  const bookingRecord = {
    bookingId,
    receivedAt,
    fields: cleanFields,
    bill: {
      filename: bill.filename,
      originalName: bill.originalName,
      contentType: bill.contentType,
      size: bill.size
    }
  };

  await fs.appendFile(
    path.join(DATA_DIR, 'bookings.jsonl'),
    `${JSON.stringify(bookingRecord)}\n`,
    'utf8'
  );

  try {
    await sendBookingEmail({
      bookingId,
      fields: cleanFields,
      bill,
      receivedAt
    });
  } catch (error) {
    console.error(error);
    sendJson(res, 500, {
      ok: false,
      message: 'Da luu booking nhung chua gui duoc email. Vui long bao streamer kiem tra SMTP.'
    });
    return;
  }

  sendJson(res, 201, {
    ok: true,
    bookingId,
    message: 'Da gui booking thanh cong. Streamer se kiem tra va phan hoi qua email hoac TikTok.'
  });
}

async function serveStatic(requestPath, res, headOnly) {
  const safePath = decodeURIComponent(requestPath).split('?')[0];
  const relativePath = safePath === '/' ? 'index.html' : safePath.replace(/^\/+/, '');
  const targetPath = path.resolve(FRONTEND_DIR, relativePath);

  if (!targetPath.startsWith(FRONTEND_DIR)) {
    sendJson(res, 403, { ok: false, message: 'Khong co quyen truy cap.' });
    return;
  }

  let stat;
  try {
    stat = await fs.stat(targetPath);
  } catch {
    await serveStatic('/index.html', res, headOnly);
    return;
  }

  if (stat.isDirectory()) {
    await serveStatic('/index.html', res, headOnly);
    return;
  }

  const ext = path.extname(targetPath).toLowerCase();
  const cacheControl = ['.html', '.css', '.js'].includes(ext)
    ? 'no-store'
    : 'public, max-age=3600';

  res.writeHead(200, {
    'Content-Type': MIME_TYPES.get(ext) || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': cacheControl
  });

  if (headOnly) {
    res.end();
    return;
  }

  fssync.createReadStream(targetPath).pipe(res);
}

function parseMultipart(body, contentType) {
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!boundaryMatch) {
    return { fields: {}, files: {} };
  }

  const boundary = Buffer.from(`--${boundaryMatch[1] || boundaryMatch[2]}`);
  const chunks = splitBuffer(body, boundary);
  const fields = {};
  const files = {};

  for (let index = 1; index < chunks.length - 1; index += 1) {
    let part = chunks[index];

    if (startsWith(part, Buffer.from('\r\n'))) {
      part = part.subarray(2);
    }

    if (endsWith(part, Buffer.from('\r\n'))) {
      part = part.subarray(0, part.length - 2);
    }

    const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'));
    if (headerEnd === -1) {
      continue;
    }

    const rawHeaders = part.subarray(0, headerEnd).toString('utf8');
    const content = part.subarray(headerEnd + 4);
    const headers = parsePartHeaders(rawHeaders);
    const disposition = parseDisposition(headers['content-disposition']);
    const name = disposition.name;

    if (!name) {
      continue;
    }

    if (disposition.filename !== undefined) {
      files[name] = {
        filename: disposition.filename,
        contentType: (headers['content-type'] || 'application/octet-stream').toLowerCase(),
        content
      };
      continue;
    }

    fields[name] = content.toString('utf8');
  }

  return { fields, files };
}

function splitBuffer(buffer, delimiter) {
  const parts = [];
  let cursor = 0;
  let index;

  while ((index = buffer.indexOf(delimiter, cursor)) !== -1) {
    parts.push(buffer.subarray(cursor, index));
    cursor = index + delimiter.length;
  }

  parts.push(buffer.subarray(cursor));
  return parts;
}

function parsePartHeaders(rawHeaders) {
  const headers = {};

  for (const line of rawHeaders.split('\r\n')) {
    const separator = line.indexOf(':');
    if (separator === -1) {
      continue;
    }

    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    headers[key] = value;
  }

  return headers;
}

function parseDisposition(value = '') {
  const result = {};
  const parts = value.split(';').map((part) => part.trim());

  for (const part of parts.slice(1)) {
    const separator = part.indexOf('=');
    if (separator === -1) {
      continue;
    }

    const key = part.slice(0, separator).trim();
    let rawValue = part.slice(separator + 1).trim();
    if (rawValue.startsWith('"') && rawValue.endsWith('"')) {
      rawValue = rawValue.slice(1, -1);
    }
    result[key] = rawValue.replace(/\\"/g, '"');
  }

  return result;
}

function normalizeFields(fields) {
  const normalized = {};
  for (const [key, value] of Object.entries(fields)) {
    normalized[key] = String(value || '').trim();
  }
  return normalized;
}

function validateFields(fields) {
  const required = [
    ['customerName', 'Vui long nhap ho ten.'],
    ['email', 'Vui long nhap email.'],
    ['tiktokId', 'Vui long nhap ID TikTok.'],
    ['gameName', 'Vui long nhap ten game.'],
    ['bookingDate', 'Vui long chon ngay book.'],
    ['startTime', 'Vui long chon gio bat dau.'],
    ['endTime', 'Vui long chon gio ket thuc.'],
    ['bookingMode', 'Vui long chon bang gia book.']
  ];

  for (const [key, message] of required) {
    if (!fields[key]) {
      return message;
    }
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.email)) {
    return 'Email khong dung dinh dang.';
  }

  if (!isValidBookingDate(fields.bookingDate)) {
    return 'Ngay book khong hop le.';
  }

  if (!getBookingRange(fields)) {
    return `Khung gio chi duoc chon tu ${BOOKING_START_HOUR}h den ${BOOKING_END_HOUR}h.`;
  }

  if (!Object.hasOwn(BOOKING_RATES, fields.bookingMode)) {
    return 'Bang gia book khong hop le.';
  }

  return '';
}

async function validateScheduleCapacity(fields) {
  const range = getBookingRange(fields);
  if (!range) {
    return 'Khung gio book khong hop le.';
  }

  const records = await readBookingRecords();
  const counts = countBookedSegments(fields.bookingDate, records);

  for (let hour = range.start; hour < range.end; hour += 1) {
    if ((counts.get(hour) || 0) >= MAX_SLOT_PER_HOUR) {
      return `Khung ${hour}h-${hour + 1}h da du 3 slot. Vui long chon khung khac.`;
    }
  }

  return '';
}

function applyBookingScheduleFields(fields) {
  const range = getBookingRange(fields);
  const duration = range.end - range.start;
  const price = duration * BOOKING_RATES[fields.bookingMode];

  fields.startTime = String(range.start);
  fields.endTime = String(range.end);
  fields.durationHours = String(duration);
  fields.preferredTime = `${fields.bookingDate} ${range.start}h-${range.end}h`;
  fields.bookingModeLabel = fields.bookingMode === 'team' ? 'Team' : '1 nguoi';
  fields.priceAmount = String(price);
  fields.priceEstimate = formatVnd(price);
}

function buildScheduleConfig() {
  const timePoints = [];
  const segments = [];

  for (let hour = BOOKING_START_HOUR; hour <= BOOKING_END_HOUR; hour += 1) {
    timePoints.push({
      hour,
      label: `${hour}h`
    });
  }

  for (let hour = BOOKING_START_HOUR; hour < BOOKING_END_HOUR; hour += 1) {
    segments.push({
      hour,
      label: `${hour}h-${hour + 1}h`
    });
  }

  return {
    startHour: BOOKING_START_HOUR,
    endHour: BOOKING_END_HOUR,
    maxSlotPerHour: MAX_SLOT_PER_HOUR,
    timePoints,
    segments,
    rates: [
      {
        id: 'solo',
        label: '1 nguoi',
        pricePerHour: BOOKING_RATES.solo,
        display: '30k VND / gio'
      },
      {
        id: 'team',
        label: 'Team',
        pricePerHour: BOOKING_RATES.team,
        display: '60k VND / gio'
      }
    ]
  };
}

function buildAvailability(date, records) {
  const counts = countBookedSegments(date, records);

  return buildScheduleConfig().segments.map((segment) => {
    const booked = counts.get(segment.hour) || 0;
    return {
      ...segment,
      booked,
      remaining: Math.max(0, MAX_SLOT_PER_HOUR - booked),
      full: booked >= MAX_SLOT_PER_HOUR
    };
  });
}

function countBookedSegments(date, records) {
  const counts = new Map();
  for (let hour = BOOKING_START_HOUR; hour < BOOKING_END_HOUR; hour += 1) {
    counts.set(hour, 0);
  }

  for (const record of records) {
    const fields = record?.fields || {};
    if (fields.bookingDate !== date) {
      continue;
    }

    const start = parseHour(fields.startTime);
    const end = parseHour(fields.endTime);
    if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) {
      continue;
    }

    const from = Math.max(start, BOOKING_START_HOUR);
    const to = Math.min(end, BOOKING_END_HOUR);
    for (let hour = from; hour < to; hour += 1) {
      counts.set(hour, (counts.get(hour) || 0) + 1);
    }
  }

  return counts;
}

async function readBookingRecords() {
  const bookingPath = path.join(DATA_DIR, 'bookings.jsonl');

  let content = '';
  try {
    content = await fs.readFile(bookingPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return [];
    }
    throw error;
  }

  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function getBookingRange(fields) {
  const start = parseHour(fields.startTime);
  const end = parseHour(fields.endTime);

  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < BOOKING_START_HOUR ||
    end > BOOKING_END_HOUR ||
    end <= start
  ) {
    return null;
  }

  return { start, end };
}

function parseHour(value) {
  const text = String(value || '').trim().replace(/h$/i, '');
  if (!/^\d{1,2}$/.test(text)) {
    return NaN;
  }
  return Number(text);
}

function isValidBookingDate(value) {
  const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    return false;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));

  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function formatVnd(amount) {
  return `${Number(amount || 0).toLocaleString('vi-VN')} VND`;
}

function validateBill(file) {
  if (!file || !file.content || file.content.length === 0) {
    return 'Vui long tai len anh bill.';
  }

  if (!ALLOWED_BILL_TYPES.has(file.contentType)) {
    return 'Anh bill chi ho tro JPG, PNG, WEBP hoac GIF.';
  }

  if (file.content.length > MAX_BODY_BYTES) {
    return `File bill toi da ${MAX_UPLOAD_MB}MB.`;
  }

  return '';
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Body qua lon'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function checkRateLimit(ip) {
  const now = Date.now();
  const existing = attempts.get(ip) || [];
  const fresh = existing.filter((timestamp) => now - timestamp < RATE_LIMIT_WINDOW_MS);

  if (fresh.length >= RATE_LIMIT_MAX) {
    attempts.set(ip, fresh);
    return false;
  }

  fresh.push(now);
  attempts.set(ip, fresh);
  return true;
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    return String(forwarded).split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function createBookingId() {
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  return `${stamp}-${randomUUID().slice(0, 8)}`;
}

function safeFileName(value) {
  const fallback = 'bill';
  const baseName = path.basename(String(value || fallback));
  return baseName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || fallback;
}

function startsWith(buffer, prefix) {
  return buffer.length >= prefix.length && buffer.subarray(0, prefix.length).equals(prefix);
}

function endsWith(buffer, suffix) {
  return buffer.length >= suffix.length && buffer.subarray(buffer.length - suffix.length).equals(suffix);
}

function loadEnv(envPath) {
  if (!fssync.existsSync(envPath)) {
    return;
  }

  const lines = fssync.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    const separator = trimmed.indexOf('=');
    if (separator === -1) {
      continue;
    }

    const key = trimmed.slice(0, separator).trim();
    let value = trimmed.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }

    if (!process.env[key]) {
      process.env[key] = value;
    }
  }
}
