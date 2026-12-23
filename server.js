import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import zlib from 'zlib';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', 1);

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

const ROOM_ID_RE = /^[a-z0-9_-]{1,32}$/;
const ASSET_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const HEX_COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const MAX_ROOMS = 100;
const MAX_SSE_TOTAL = 200;
const MAX_SSE_PER_ROOM = 30;
const MAX_ASSET_FILES = 120;
const MAX_ASSET_BYTES = 8 * 1024 * 1024;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const ALLOWED_VIDEO_EXTS = new Set(['.webm', '.mp4']);
const EXT_TO_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
};

const RAW_STORAGE_DIR = String(process.env.STORAGE_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || '').trim();
const STORAGE_ROOT = RAW_STORAGE_DIR ? path.resolve(RAW_STORAGE_DIR) : __dirname;
const USING_VOLUME = STORAGE_ROOT !== __dirname;

const DATA_ROOT = path.resolve(STORAGE_ROOT, 'data');
const ROOMS_DIR = path.resolve(DATA_ROOT, 'rooms');
const PRESETS_FILE = path.resolve(DATA_ROOT, 'team-presets.json');
const BUNDLED_ASSETS_DIR = path.resolve(__dirname, 'assets');
const BUNDLED_PRESETS_FILE = path.resolve(__dirname, 'data', 'team-presets.json');
const UPLOADED_ASSETS_DIR = USING_VOLUME ? path.resolve(STORAGE_ROOT, 'assets') : BUNDLED_ASSETS_DIR;
const PLAYER_ASSETS_DIR = path.resolve(UPLOADED_ASSETS_DIR, 'player');
const ASSETS_MANIFEST_FILE = path.resolve(UPLOADED_ASSETS_DIR, 'manifest.json');

let storageWritable = true;
try {
  fs.mkdirSync(ROOMS_DIR, { recursive: true });
  fs.mkdirSync(UPLOADED_ASSETS_DIR, { recursive: true });
  fs.mkdirSync(PLAYER_ASSETS_DIR, { recursive: true });
  fs.accessSync(ROOMS_DIR, fs.constants.W_OK);
  fs.accessSync(UPLOADED_ASSETS_DIR, fs.constants.W_OK);
} catch (err) {
  storageWritable = false;
  console.warn('Could not initialize writable storage directories:', err.message);
}

/* =========================================================
   FLAT-FILE JSON STORE & SANITIZATION HELPERS
   ========================================================= */
/** @type {Map<string, { state: any, clock: any, seq: number, updatedAt: number, pinHash: string | null, pinSalt: string | null, clients: Set<{ res: any, role: string, clientId: string }> }>} */
const rooms = new Map();
let totalSseClients = 0;

function sanitizeDeep(value, depth = 0) {
  if (depth > 10 || value === null || value === undefined) return value;
  if (typeof value === 'string') return value.length > 8192 ? value.slice(0, 8192) : value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 150).map((item) => sanitizeDeep(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = Object.create(null);
    const keys = Object.keys(value).slice(0, 100);
    for (const k of keys) {
      if (DANGEROUS_KEYS.has(k)) continue;
      out[k] = sanitizeDeep(value[k], depth + 1);
    }
    return out;
  }
  return null;
}

function getRoomSnapshotPath(roomId) {
  const resolved = path.resolve(ROOMS_DIR, `${roomId}.json`);
  if (!resolved.startsWith(ROOMS_DIR + path.sep)) {
    throw new Error('Invalid room path');
  }
  return resolved;
}

function getSafePathInDir(baseDir, filename) {
  if (!ASSET_NAME_RE.test(filename) || filename.includes('..')) {
    return null;
  }
  const resolved = path.resolve(baseDir, filename);
  if (!resolved.startsWith(baseDir + path.sep)) {
    return null;
  }
  return resolved;
}

function getSafeAssetPath(filename, folder = "") {
  const base = folder === "player" ? PLAYER_ASSETS_DIR : UPLOADED_ASSETS_DIR;
  return getSafePathInDir(base, filename);
}

const fileWriteGenerations = new Map();
const activeAsyncRoomWrites = new Set();

function bumpFileWriteGeneration(filePath) {
  const next = (fileWriteGenerations.get(filePath) || 0) + 1;
  fileWriteGenerations.set(filePath, next);
  return next;
}

function writeJsonAtomic(filePath, dataObj, pretty = true) {
  bumpFileWriteGeneration(filePath);
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const rand = crypto.randomBytes(4).toString('hex');
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  const jsonText = pretty ? JSON.stringify(dataObj, null, 2) : JSON.stringify(dataObj);
  try {
    fs.writeFileSync(tmpPath, jsonText, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup errors
    }
    throw err;
  }
}

const pendingFileQueues = new Map();
function writeJsonAtomicAsync(filePath, dataObj, pretty = false) {
  const gen = bumpFileWriteGeneration(filePath);
  const prev = pendingFileQueues.get(filePath) || Promise.resolve();
  const task = prev.catch(() => {}).then(async () => {
    if (fileWriteGenerations.get(filePath) !== gen) return;
    const dir = path.dirname(filePath);
    await fs.promises.mkdir(dir, { recursive: true });
    const rand = crypto.randomBytes(4).toString('hex');
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
    const jsonText = pretty ? JSON.stringify(dataObj, null, 2) : JSON.stringify(dataObj);
    try {
      await fs.promises.writeFile(tmpPath, jsonText, 'utf8');
      if (fileWriteGenerations.get(filePath) !== gen) {
        await fs.promises.unlink(tmpPath).catch(() => {});
        return;
      }
      await fs.promises.rename(tmpPath, filePath);
    } catch (err) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      throw err;
    }
  });
  pendingFileQueues.set(filePath, task);
  task.finally(() => {
    if (pendingFileQueues.get(filePath) === task) pendingFileQueues.delete(filePath);
  }).catch(() => {});
  return task;
}

function loadRoomFromDisk(roomId) {
  try {
    const filePath = getRoomSnapshotPath(roomId);
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      state: parsed.state ? sanitizeDeep(parsed.state) : null,
      clock: parsed.clock ? sanitizeDeep(parsed.clock) : null,
      seq: typeof parsed.seq === 'number' && Number.isFinite(parsed.seq) ? parsed.seq : 0,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
      pinHash: typeof parsed.pinHash === 'string' ? parsed.pinHash : null,
      pinSalt: typeof parsed.pinSalt === 'string' ? parsed.pinSalt : null,
    };
  } catch {
    return null;
  }
}

const diskSaveTimers = new Map();
function buildRoomSnapshotObj(room) {
  return {
    state: room.state,
    clock: room.clock,
    seq: room.seq,
    updatedAt: room.updatedAt,
    pinHash: room.pinHash,
    pinSalt: room.pinSalt,
  };
}

function flushRoomToDiskNow(roomId, room, asyncWrite = false) {
  try {
    const filePath = getRoomSnapshotPath(roomId);
    const snapshot = buildRoomSnapshotObj(room);
    if (asyncWrite) {
      activeAsyncRoomWrites.add(roomId);
      writeJsonAtomicAsync(filePath, snapshot, false)
        .catch(() => {})
        .finally(() => {
          if (!pendingFileQueues.has(filePath)) activeAsyncRoomWrites.delete(roomId);
        });
    } else {
      activeAsyncRoomWrites.delete(roomId);
      writeJsonAtomic(filePath, snapshot, false);
    }
  } catch {
    // Best-effort flat-file snapshot persistence
  }
}

function scheduleRoomDiskSave(roomId, room) {
  if (diskSaveTimers.has(roomId)) clearTimeout(diskSaveTimers.get(roomId));
  const timer = setTimeout(() => {
    diskSaveTimers.delete(roomId);
    flushRoomToDiskNow(roomId, room, true);
  }, 300);
  diskSaveTimers.set(roomId, timer);
}

function flushAllPendingRoomSaves() {
  const toFlush = new Set([...diskSaveTimers.keys(), ...activeAsyncRoomWrites]);
  for (const roomId of toFlush) {
    if (diskSaveTimers.has(roomId)) {
      clearTimeout(diskSaveTimers.get(roomId));
      diskSaveTimers.delete(roomId);
    }
    const room = rooms.get(roomId);
    if (room) flushRoomToDiskNow(roomId, room, false);
  }
}

function loadTeamPresetsFromDisk() {
  try {
    if (fs.existsSync(PRESETS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(PRESETS_FILE, 'utf8'));
      if (parsed && Array.isArray(parsed.teams)) return parsed.teams;
    }
    if (BUNDLED_PRESETS_FILE !== PRESETS_FILE && fs.existsSync(BUNDLED_PRESETS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(BUNDLED_PRESETS_FILE, 'utf8'));
      if (parsed && Array.isArray(parsed.teams)) return parsed.teams;
    }
    const cfgPath = path.resolve(__dirname, 'config.json');
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (cfg && Array.isArray(cfg.teamPresets)) return cfg.teamPresets;
    }
  } catch {
    // Fallback below
  }
  return [];
}

function sanitizeTeamPresets(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const item of rawList.slice(0, 100)) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || `team-${Date.now()}-${out.length}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || `team-${out.length}`;
    const shortName = String(item.shortName || 'TEAM').trim().slice(0, 16) || 'TEAM';
    const fullName = String(item.fullName || shortName).trim().slice(0, 40) || shortName;
    const color = typeof item.color === 'string' && HEX_COLOR_RE.test(item.color.trim()) ? item.color.trim() : '#1d4ed8';
    const rawLogo = typeof item.logoPath === 'string' ? item.logoPath.trim().slice(0, 260) : '';
    const normLogo = rawLogo.startsWith('assets/') ? `./${rawLogo}` : rawLogo;
    const safeLogo = (!normLogo || normLogo.includes('..') || normLogo.startsWith('//'))
      ? ''
      : (/^(\.\/assets\/|\/assets\/)[a-zA-Z0-9._\/%-]+$/.test(normLogo) || /^https:\/\//i.test(normLogo) ? normLogo : '');
    out.push({ id, shortName, fullName, color, logoPath: safeLogo });
  }
  return out;
}

let cachedTeamPresets = sanitizeTeamPresets(loadTeamPresetsFromDisk());

function saveTeamPresetsToDisk(teams) {
  cachedTeamPresets = sanitizeTeamPresets(teams);
  writeJsonAtomicAsync(PRESETS_FILE, { updatedAt: Date.now(), teams: cachedTeamPresets }, true).catch(() => {});
  return cachedTeamPresets;
}

function evictIdleRoomsIfNeeded() {
  if (rooms.size < MAX_ROOMS) return;
  let oldestKey = null;
  let oldestTime = Infinity;
  for (const [key, r] of rooms.entries()) {
    if (r.clients.size === 0 && r.updatedAt < oldestTime) {
      oldestTime = r.updatedAt;
      oldestKey = key;
    }
  }
  if (oldestKey) {
    if (diskSaveTimers.has(oldestKey) || activeAsyncRoomWrites.has(oldestKey)) {
      if (diskSaveTimers.has(oldestKey)) {
        clearTimeout(diskSaveTimers.get(oldestKey));
        diskSaveTimers.delete(oldestKey);
      }
      const evicted = rooms.get(oldestKey);
      if (evicted) flushRoomToDiskNow(oldestKey, evicted, false);
    }
    rooms.delete(oldestKey);
  }
}

function peekRoom(roomId) {
  const existing = rooms.get(roomId);
  if (existing) return existing;
  const saved = loadRoomFromDisk(roomId);
  if (!saved) return null;
  evictIdleRoomsIfNeeded();
  const room = {
    state: saved.state || null,
    clock: saved.clock || null,
    seq: saved.seq || 0,
    updatedAt: saved.updatedAt || Date.now(),
    pinHash: saved.pinHash || null,
    pinSalt: saved.pinSalt || null,
    clients: new Set(),
  };
  rooms.set(roomId, room);
  return room;
}

function getOrCreateRoom(roomId) {
  let room = rooms.get(roomId);
  if (room) return room;
  evictIdleRoomsIfNeeded();
  const saved = loadRoomFromDisk(roomId);
  room = {
    state: saved?.state || null,
    clock: saved?.clock || null,
    seq: saved?.seq || 0,
    updatedAt: saved?.updatedAt || Date.now(),
    pinHash: saved?.pinHash || null,
    pinSalt: saved?.pinSalt || null,
    clients: new Set(),
  };
  rooms.set(roomId, room);
  return room;
}

function countRoomPresence(room) {
  let viewers = 0;
  let studios = 0;
  let keepers = 0;
  for (const c of room.clients) {
    if (c.role === 'overlay') viewers++;
    else if (c.role === 'keeper') keepers++;
    else studios++;
  }
  return { viewers, studios, keepers };
}

function formatSseFrame(eventName, dataObj) {
  return `event: ${eventName}\ndata: ${JSON.stringify(dataObj)}\n\n`;
}

function writeSseFrame(res, frame) {
  if (!res || res.writableEnded || res.destroyed) return false;
  if (res.writableLength > 512 * 1024) return false;
  try {
    res.write(frame);
    return true;
  } catch {
    return false;
  }
}

function sendSseEvent(res, eventName, dataObj) {
  return writeSseFrame(res, formatSseFrame(eventName, dataObj));
}

function removeSseClient(room, clientEntry, destroySocket = false) {
  const removed = room.clients.delete(clientEntry);
  if (removed) {
    totalSseClients = Math.max(0, totalSseClients - 1);
  }
  if (destroySocket && clientEntry.res && !clientEntry.res.destroyed) {
    try {
      clientEntry.res.destroy();
    } catch {
      // Ignore socket teardown errors
    }
  }
  return removed;
}

function broadcastToRoom(room, eventName, dataObj, excludeClientId = '') {
  if (!room.clients.size) return;
  const frame = formatSseFrame(eventName, dataObj);
  const deadClients = [];
  for (const client of room.clients) {
    if (excludeClientId && client.clientId && client.clientId === excludeClientId) continue;
    if (!writeSseFrame(client.res, frame)) deadClients.push(client);
  }
  if (deadClients.length) {
    let removed = false;
    for (const dead of deadClients) {
      if (removeSseClient(room, dead, true)) removed = true;
    }
    if (removed && eventName !== 'presence') {
      broadcastToRoom(room, 'presence', { ...countRoomPresence(room), serverTime: Date.now() });
    }
  }
}

function broadcastToAllStudios(eventName, dataObj) {
  const frame = formatSseFrame(eventName, dataObj);
  for (const room of rooms.values()) {
    const deadClients = [];
    for (const client of room.clients) {
      if (client.role === 'studio' && !writeSseFrame(client.res, frame)) {
        deadClients.push(client);
      }
    }
    if (deadClients.length) {
      let removed = false;
      for (const dead of deadClients) {
        if (removeSseClient(room, dead, true)) removed = true;
      }
      if (removed) {
        broadcastToRoom(room, 'presence', { ...countRoomPresence(room), serverTime: Date.now() });
      }
    }
  }
}

setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (!room.clients.size) continue;
    const frame = formatSseFrame('heartbeat', { t: now, ...countRoomPresence(room) });
    const deadClients = [];
    for (const client of room.clients) {
      if (!writeSseFrame(client.res, frame)) deadClients.push(client);
    }
    if (deadClients.length) {
      let removed = false;
      for (const dead of deadClients) {
        if (removeSseClient(room, dead, true)) removed = true;
      }
      if (removed) {
        broadcastToRoom(room, 'presence', { ...countRoomPresence(room), serverTime: now });
      }
    }
  }
}, 15000).unref();

/* =========================================================
   OPTIONAL SERVER-WIDE ADMIN_PIN + ROOM PRODUCER PIN
   (SCRYPT + TIMING-SAFE COMPARE + HMAC BEARER SESSIONS)
   ========================================================= */
function hashPin(pin, salt) {
  return crypto.scryptSync(pin, salt, 32).toString('hex');
}

const ADMIN_PIN_RAW = String(process.env.ADMIN_PIN || '').trim();
const ADMIN_PIN_ENABLED = ADMIN_PIN_RAW.length > 0;
const ADMIN_PIN_SALT = ADMIN_PIN_ENABLED ? crypto.randomBytes(16).toString('hex') : '';
const ADMIN_PIN_HASH = ADMIN_PIN_ENABLED ? hashPin(ADMIN_PIN_RAW, ADMIN_PIN_SALT) : '';
const BASE_SIGNING_SECRET = process.env.SESSION_SECRET
  ? String(process.env.SESSION_SECRET)
  : crypto.randomBytes(32).toString('hex');
const TOKEN_SIGNING_KEY = crypto
  .createHmac('sha256', BASE_SIGNING_SECRET)
  .update(ADMIN_PIN_ENABLED ? `admin:${ADMIN_PIN_RAW}` : 'open')
  .digest();
const ADMIN_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const verifiedPinCache = new Set();

function verifyPinWithCache(scope, suppliedPin, salt, expectedHash) {
  if (typeof suppliedPin !== 'string' || !suppliedPin) return false;
  const digest = crypto
    .createHmac('sha256', TOKEN_SIGNING_KEY)
    .update(`${scope}:${salt}:${expectedHash}:${suppliedPin}`)
    .digest('hex');
  if (verifiedPinCache.has(digest)) return true;
  const candidate = Buffer.from(hashPin(suppliedPin, salt), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  if (candidate.length !== expected.length) return false;
  const ok = crypto.timingSafeEqual(candidate, expected);
  if (ok) {
    if (verifiedPinCache.size >= 256) verifiedPinCache.clear();
    verifiedPinCache.add(digest);
  }
  return ok;
}

function verifyAdminPin(suppliedPin) {
  if (!ADMIN_PIN_ENABLED) return true;
  if (typeof suppliedPin !== 'string' || !suppliedPin) return false;
  return verifyPinWithCache('admin', suppliedPin.trim(), ADMIN_PIN_SALT, ADMIN_PIN_HASH);
}

function issueAdminToken() {
  const payload = Buffer.from(JSON.stringify({
    role: 'admin',
    exp: Date.now() + ADMIN_TOKEN_TTL_MS,
    nonce: crypto.randomBytes(8).toString('hex'),
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SIGNING_KEY).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyAdminToken(authHeader) {
  if (!ADMIN_PIN_ENABLED) return true;
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) return false;
  const token = authHeader.slice(7).trim();
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!payload || !sig) return false;
  const expectedSig = crypto.createHmac('sha256', TOKEN_SIGNING_KEY).update(payload).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return false;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return parsed && parsed.role === 'admin' && typeof parsed.exp === 'number' && parsed.exp > Date.now();
  } catch {
    return false;
  }
}

function isRequestAdminAuthenticated(req) {
  if (!ADMIN_PIN_ENABLED) return true;
  if (verifyAdminToken(req.get('Authorization') || '')) return true;
  const directPin = String(req.get('X-Admin-Pin') || '');
  if (directPin) {
    const ip = req.ip || 'unknown';
    if (isAuthLocked(ip)) return false;
    if (verifyAdminPin(directPin)) {
      clearAuthFailures(ip);
      return true;
    }
    recordAuthFailure(ip);
  }
  return false;
}

function verifyRoomPin(room, suppliedPin, roomId = 'room') {
  if (!room.pinHash || !room.pinSalt) return true;
  if (typeof suppliedPin !== 'string' || !suppliedPin) return false;
  return verifyPinWithCache(`room:${roomId}`, suppliedPin, room.pinSalt, room.pinHash);
}

/* =========================================================
   RATE LIMITING, VALIDATION & MAGIC-BYTE CHECKS
   ========================================================= */
const rateBuckets = new Map();
const authRateBuckets = new Map();

function writeRateLimit(req, res, next) {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  let bucket = rateBuckets.get(ip);
  if (!bucket || now - bucket.start > 10000) {
    bucket = { start: now, count: 0 };
    rateBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  if (bucket.count > 180) {
    return res.status(429).json({ error: 'Too many updates; slow down briefly.' });
  }
  next();
}

const AUTH_FAIL_WINDOW_MS = 5 * 60 * 1000;
const AUTH_FAIL_LIMIT = 10;

function isAuthLocked(ip) {
  const bucket = authRateBuckets.get(ip || 'unknown');
  if (!bucket) return false;
  if (Date.now() - bucket.start > AUTH_FAIL_WINDOW_MS) {
    authRateBuckets.delete(ip || 'unknown');
    return false;
  }
  return bucket.count >= AUTH_FAIL_LIMIT;
}

function recordAuthFailure(ip) {
  const key = ip || 'unknown';
  const now = Date.now();
  let bucket = authRateBuckets.get(key);
  if (!bucket || now - bucket.start > AUTH_FAIL_WINDOW_MS) {
    bucket = { start: now, count: 0 };
    authRateBuckets.set(key, bucket);
  }
  bucket.count += 1;
  return bucket.count >= AUTH_FAIL_LIMIT;
}

function clearAuthFailures(ip) {
  authRateBuckets.delete(ip || 'unknown');
}

function authRateLimit(req, res, next) {
  const ip = req.ip || 'unknown';
  if (isAuthLocked(ip)) {
    return res.status(429).json({ error: 'Too many PIN attempts. Please wait a few minutes and try again.' });
  }
  next();
}

setInterval(() => {
  const cutoff = Date.now() - 30000;
  for (const [ip, b] of rateBuckets.entries()) {
    if (b.start < cutoff) rateBuckets.delete(ip);
  }
  const authCutoff = Date.now() - 5 * 60 * 1000;
  for (const [ip, b] of authRateBuckets.entries()) {
    if (b.start < authCutoff) authRateBuckets.delete(ip);
  }
}, 60000).unref();

function validateRoomParam(req, res, next) {
  const roomId = String(req.params.room || '').trim().toLowerCase();
  if (!ROOM_ID_RE.test(roomId)) {
    return res.status(400).json({ error: 'Invalid room name. Use 1-32 lowercase letters, numbers, dashes, or underscores.' });
  }
  req.roomId = roomId;
  next();
}

function detectVerifiedMedia(buf) {
  if (!buf || buf.length < 12) return null;
  // PNG
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: '.png', kind: 'image' };
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: '.jpg', kind: 'image' };
  }
  // GIF87a / GIF89a
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return { mime: 'image/gif', ext: '.gif', kind: 'image' };
  }
  // WebP (RIFF....WEBP)
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return { mime: 'image/webp', ext: '.webp', kind: 'image' };
  }
  // WebM (EBML header 1A 45 DF A3)
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { mime: 'video/webm', ext: '.webm', kind: 'video' };
  }
  // MP4 (ISO Base Media file: ....ftyp)
  if (buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) {
    return { mime: 'video/mp4', ext: '.mp4', kind: 'video' };
  }
  return null;
}

function scanAssetsDirectory(dirPath, sourceTag, deletable, subFolder = '') {
  const items = [];
  try {
    if (!fs.existsSync(dirPath)) return items;
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    const prefix = subFolder ? `${subFolder}/` : '';
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!ASSET_NAME_RE.test(entry.name)) continue;
      const ext = path.extname(entry.name).toLowerCase();
      const isImage = ALLOWED_IMAGE_EXTS.has(ext);
      const isVideo = ALLOWED_VIDEO_EXTS.has(ext);
      if (!isImage && !isVideo) continue;
      const fullPath = getSafePathInDir(dirPath, entry.name);
      if (!fullPath) continue;
      const stat = fs.statSync(fullPath);
      const relName = `${prefix}${entry.name}`;
      items.push({
        name: relName,
        url: `./assets/${relName}`,
        folder: subFolder || '',
        kind: isVideo ? 'video' : 'image',
        mime: EXT_TO_MIME[ext] || 'application/octet-stream',
        size: stat.size,
        updatedAt: Math.round(stat.mtimeMs),
        source: sourceTag,
        deletable: !!deletable,
      });
    }
  } catch {
    // Ignore unreadable directory
  }
  return items;
}

let cachedAssetsList = null;
let cachedAssetsAt = 0;
const ASSETS_CACHE_TTL_MS = 2000;

function invalidateAssetsCache() {
  cachedAssetsList = null;
  cachedAssetsAt = 0;
}

function listAssetsOnDisk(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedAssetsList && now - cachedAssetsAt < ASSETS_CACHE_TTL_MS) {
    return cachedAssetsList;
  }
  const primary = [
    ...scanAssetsDirectory(UPLOADED_ASSETS_DIR, USING_VOLUME ? 'volume' : 'local', true),
    ...scanAssetsDirectory(PLAYER_ASSETS_DIR, USING_VOLUME ? 'volume' : 'local', true, 'player'),
  ];
  if (!USING_VOLUME) {
    primary.sort((a, b) => b.updatedAt - a.updatedAt);
    cachedAssetsList = primary;
    cachedAssetsAt = now;
    return primary;
  }
  const seen = new Set(primary.map((a) => a.name));
  const bundled = [
    ...scanAssetsDirectory(BUNDLED_ASSETS_DIR, 'bundled', false),
    ...scanAssetsDirectory(path.resolve(BUNDLED_ASSETS_DIR, 'player'), 'bundled', false, 'player'),
  ].filter((a) => !seen.has(a.name));
  const merged = [...primary, ...bundled];
  merged.sort((a, b) => b.updatedAt - a.updatedAt);
  cachedAssetsList = merged;
  cachedAssetsAt = now;
  return merged;
}

function syncAssetsManifestFile(asyncWrite = true) {
  try {
    invalidateAssetsCache();
    const assets = listAssetsOnDisk(true);
    if (asyncWrite) {
      writeJsonAtomicAsync(ASSETS_MANIFEST_FILE, { updatedAt: Date.now(), assets }, true).catch(() => {});
    } else {
      writeJsonAtomic(ASSETS_MANIFEST_FILE, { updatedAt: Date.now(), assets }, true);
    }
    return assets;
  } catch {
    return [];
  }
}

function acceptsEncoding(req, encoding) {
  const ae = String(req.get('Accept-Encoding') || '');
  if (!ae) return false;
  const parts = ae.split(',');
  for (const rawPart of parts) {
    const segs = rawPart.trim().split(';');
    if (segs[0].trim().toLowerCase() !== encoding) continue;
    let q = 1;
    for (let i = 1; i < segs.length; i++) {
      const m = /^q\s*=\s*([0-9.]+)$/i.exec(segs[i].trim());
      if (m) q = Number(m[1]);
    }
    if (Number.isFinite(q) && q > 0) return true;
  }
  return false;
}

function sendJsonCompressed(req, res, payloadObj) {
  const jsonText = JSON.stringify(payloadObj);
  if (jsonText.length < 1024 || !acceptsEncoding(req, 'gzip')) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.send(jsonText);
  }
  zlib.gzip(jsonText, { level: 6 }, (err, compressed) => {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    if (err) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.send(jsonText);
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.send(compressed);
  });
}

syncAssetsManifestFile(false);

function authorizeWriteRequest(req, room = null) {
  const ip = req.ip || 'unknown';
  if (ADMIN_PIN_ENABLED) {
    if (verifyAdminToken(req.get('Authorization') || '')) {
      return { ok: true };
    }
    const directPin = String(req.get('X-Admin-Pin') || '');
    if (directPin) {
      if (isAuthLocked(ip)) {
        return { ok: false, status: 429, body: { error: 'Too many PIN attempts. Please wait a few minutes and try again.', adminPinRequired: true } };
      }
      if (verifyAdminPin(directPin)) {
        clearAuthFailures(ip);
        return { ok: true };
      }
      if (recordAuthFailure(ip)) {
        return { ok: false, status: 429, body: { error: 'Too many PIN attempts. Please wait a few minutes and try again.', adminPinRequired: true } };
      }
    }
    return { ok: false, status: 401, body: { error: 'Broadcast Admin PIN required to make changes.', adminPinRequired: true } };
  }
  const roomHint = String(req.get('X-Room-Id') || '').trim().toLowerCase();
  const targetRoomId = req.roomId || (ROOM_ID_RE.test(roomHint) ? roomHint : '');
  const targetRoom = room || (targetRoomId ? peekRoom(targetRoomId) : null);
  if (targetRoom && targetRoom.pinHash && targetRoom.pinSalt) {
    if (isAuthLocked(ip)) {
      return { ok: false, status: 429, body: { error: 'Too many PIN attempts. Please wait a few minutes and try again.', hasPin: true } };
    }
    const suppliedPin = String(req.get('X-Room-Pin') || '');
    if (!verifyRoomPin(targetRoom, suppliedPin, targetRoomId)) {
      const locked = suppliedPin ? recordAuthFailure(ip) : false;
      return {
        ok: false,
        status: locked ? 429 : 403,
        body: {
          error: locked ? 'Too many PIN attempts. Please wait a few minutes and try again.' : 'Room Producer PIN required or incorrect',
          hasPin: true,
        },
      };
    }
    if (suppliedPin) clearAuthFailures(ip);
  }
  return { ok: true };
}

/* =========================================================
   GLOBAL SECURITY HEADERS
   ========================================================= */
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

/* =========================================================
   OPTIONAL ADMIN_PIN AUTH ROUTES (MOBLIN OVERLAY STAYS OPEN)
   ========================================================= */
app.get('/api/auth/status', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    adminPinRequired: ADMIN_PIN_ENABLED,
    unlocked: isRequestAdminAuthenticated(req),
  });
});

app.post(
  '/api/auth/unlock',
  authRateLimit,
  express.json({ limit: '4kb' }),
  (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!ADMIN_PIN_ENABLED) {
      return res.json({ ok: true, adminPinRequired: false, token: '' });
    }
    const ip = req.ip || 'unknown';
    const suppliedPin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
    if (!suppliedPin || !verifyAdminPin(suppliedPin)) {
      const locked = recordAuthFailure(ip);
      return res.status(locked ? 429 : 401).json({
        error: locked ? 'Too many PIN attempts. Please wait a few minutes and try again.' : 'Incorrect Broadcast PIN.',
        adminPinRequired: true,
      });
    }
    clearAuthFailures(ip);
    const token = issueAdminToken();
    return res.json({ ok: true, adminPinRequired: true, token, expiresInMs: ADMIN_TOKEN_TTL_MS });
  }
);

/* =========================================================
   REAL-TIME BROADCAST SYNC API ROUTES (FLAT-FILE JSON DB)
   ========================================================= */
app.get('/api/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    version: 'v11m',
    storage: 'flat-file-json',
    persistentVolume: USING_VOLUME,
    storageWritable,
    adminPinRequired: ADMIN_PIN_ENABLED,
    rooms: rooms.size,
    clients: totalSseClients,
    assets: listAssetsOnDisk().length,
    teamPresets: cachedTeamPresets.length,
    serverTime: Date.now(),
  });
});

app.get('/api/rooms/:room/state', validateRoomParam, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const room = peekRoom(req.roomId);
  if (!room) {
    return res.json({
      exists: false,
      room: req.roomId,
      state: null,
      clock: null,
      seq: 0,
      viewers: 0,
      studios: 0,
      keepers: 0,
      hasPin: false,
      serverTime: Date.now(),
    });
  }
  const presence = countRoomPresence(room);
  sendJsonCompressed(req, res, {
    exists: !!room.state,
    room: req.roomId,
    state: room.state,
    clock: room.clock,
    seq: room.seq,
    ...presence,
    hasPin: !!room.pinHash,
    serverTime: Date.now(),
  });
});

app.get('/api/rooms/:room/stream', validateRoomParam, (req, res) => {
  const room = getOrCreateRoom(req.roomId);
  const rawRole = String(req.query.role || 'overlay');
  const role = rawRole === 'studio' ? 'studio' : (rawRole === 'keeper' ? 'keeper' : 'overlay');
  const clientId = typeof req.query.clientId === 'string' ? req.query.clientId.slice(0, 64) : '';

  // Deduplicate reconnecting SSE sockets from the same browser tab to avoid ghost presence counts
  if (clientId) {
    for (const existing of Array.from(room.clients)) {
      if (existing.clientId === clientId) {
        removeSseClient(room, existing, true);
      }
    }
  }

  if (totalSseClients >= MAX_SSE_TOTAL) {
    return res.status(503).json({ error: 'Server stream capacity reached' });
  }
  if (room.clients.size >= MAX_SSE_PER_ROOM) {
    return res.status(503).json({ error: 'Room viewer limit reached' });
  }

  req.setTimeout(0);
  res.setTimeout(0);
  if (req.socket && typeof req.socket.setNoDelay === 'function') {
    req.socket.setNoDelay(true);
  }
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const clientEntry = { res, role, clientId };
  room.clients.add(clientEntry);
  totalSseClients += 1;

  const presence = countRoomPresence(room);
  sendSseEvent(res, 'init', {
    exists: !!room.state,
    room: req.roomId,
    state: room.state,
    clock: room.clock,
    seq: room.seq,
    ...presence,
    hasPin: !!room.pinHash,
    serverTime: Date.now(),
  });

  broadcastToRoom(room, 'presence', { ...presence, serverTime: Date.now() }, clientId);

  const onDisconnect = () => {
    if (removeSseClient(room, clientEntry, false)) {
      broadcastToRoom(room, 'presence', { ...countRoomPresence(room), serverTime: Date.now() });
    }
  };

  res.on('close', onDisconnect);
  res.on('error', onDisconnect);
  req.on('aborted', onDisconnect);
  req.on('error', onDisconnect);
});

app.put(
  '/api/rooms/:room/state',
  validateRoomParam,
  writeRateLimit,
  express.json({ limit: '512kb' }),
  (req, res) => {
    const room = getOrCreateRoom(req.roomId);
    const auth = authorizeWriteRequest(req, room);
    if (!auth.ok) return res.status(auth.status).json(auth.body);
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ error: 'Invalid state payload' });
    }

    const sanitized = sanitizeDeep(req.body);
    const clientId = typeof sanitized._clientId === 'string' ? sanitized._clientId.slice(0, 64) : '';
    delete sanitized._clientId;

    room.seq += 1;
    room.updatedAt = Date.now();
    room.state = { ...sanitized, _seq: room.seq, _updatedAt: room.updatedAt };
    if (typeof sanitized.clockRemainingSec === 'number') {
      room.clock = {
        clockRemainingSec: Math.min(7200, Math.max(0, sanitized.clockRemainingSec)),
        clockRunning: !!sanitized.clockRunning,
        clockSyncedAt: room.updatedAt,
      };
    }

    scheduleRoomDiskSave(req.roomId, room);

    const payload = {
      state: room.state,
      clock: room.clock,
      seq: room.seq,
      senderClientId: clientId,
      serverTime: room.updatedAt,
    };
    broadcastToRoom(room, 'state', payload, clientId);

    const presence = countRoomPresence(room);
    res.json({ ok: true, seq: room.seq, ...presence, serverTime: room.updatedAt });
  }
);

app.put(
  '/api/rooms/:room/clock',
  validateRoomParam,
  writeRateLimit,
  express.json({ limit: '16kb' }),
  (req, res) => {
    const room = getOrCreateRoom(req.roomId);
    const auth = authorizeWriteRequest(req, room);
    if (!auth.ok) return res.status(auth.status).json(auth.body);
    const sec = Number(req.body?.clockRemainingSec);
    if (!Number.isFinite(sec) || sec < 0 || sec > 7200) {
      return res.status(400).json({ error: 'Invalid clock value' });
    }
    const running = !!req.body?.clockRunning;
    const clientId = typeof req.body?._clientId === 'string' ? req.body._clientId.slice(0, 64) : '';
    const now = Date.now();

    room.clock = {
      clockRemainingSec: Math.max(0, sec),
      clockRunning: running,
      clockSyncedAt: now,
    };
    if (room.state) {
      room.state.clockRemainingSec = room.clock.clockRemainingSec;
      room.state.clockRunning = room.clock.clockRunning;
      room.state.clockSyncedAt = now;
    }
    room.updatedAt = now;
    scheduleRoomDiskSave(req.roomId, room);

    broadcastToRoom(room, 'clock', { ...room.clock, senderClientId: clientId, serverTime: now }, clientId);
    res.json({ ok: true, serverTime: now });
  }
);

app.post(
  '/api/rooms/:room/ping',
  validateRoomParam,
  writeRateLimit,
  express.json({ limit: '8kb' }),
  (req, res) => {
    const room = getOrCreateRoom(req.roomId);
    const auth = authorizeWriteRequest(req, room);
    if (!auth.ok) return res.status(auth.status).json(auth.body);
    const msg = typeof req.body?.message === 'string' ? req.body.message.slice(0, 80) : `SYNC TEST OK (${req.roomId})`;
    const now = Date.now();
    broadcastToRoom(room, 'ping', { message: msg, t: now });
    const presence = countRoomPresence(room);
    res.json({ ok: true, ...presence, serverTime: now });
  }
);

app.put(
  '/api/rooms/:room/pin',
  validateRoomParam,
  writeRateLimit,
  express.json({ limit: '8kb' }),
  (req, res) => {
    const room = getOrCreateRoom(req.roomId);
    if (ADMIN_PIN_ENABLED) {
      if (!isRequestAdminAuthenticated(req)) {
        return res.status(401).json({ error: 'Broadcast Admin PIN required to modify room settings.', adminPinRequired: true });
      }
    } else {
      const ip = req.ip || 'unknown';
      if (room.pinHash && room.pinSalt && isAuthLocked(ip)) {
        return res.status(429).json({ error: 'Too many PIN attempts. Please wait a few minutes and try again.' });
      }
      const currentPin = String(req.get('X-Room-Pin') || req.body?.currentPin || '');
      if (!verifyRoomPin(room, currentPin, req.roomId)) {
        const locked = currentPin ? recordAuthFailure(ip) : false;
        return res.status(locked ? 429 : 403).json({
          error: locked ? 'Too many PIN attempts. Please wait a few minutes and try again.' : 'Current Producer PIN is incorrect',
        });
      }
      if (currentPin) clearAuthFailures(ip);
    }
    const newPin = typeof req.body?.newPin === 'string' ? req.body.newPin.trim() : '';
    if (newPin.length > 32) {
      return res.status(400).json({ error: 'PIN must be 32 characters or fewer' });
    }
    if (!newPin) {
      room.pinHash = null;
      room.pinSalt = null;
    } else {
      const salt = crypto.randomBytes(16).toString('hex');
      room.pinSalt = salt;
      room.pinHash = hashPin(newPin, salt);
    }
    room.updatedAt = Date.now();
    scheduleRoomDiskSave(req.roomId, room);
    res.json({ ok: true, hasPin: !!room.pinHash });
  }
);

/* =========================================================
   /assets/ MEDIA LIBRARY API (BROWSE, UPLOAD, DELETE)
   ========================================================= */
app.get('/api/assets', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  sendJsonCompressed(req, res, { assets: listAssetsOnDisk() });
});

app.post(
  '/api/assets',
  writeRateLimit,
  express.json({ limit: '12mb' }),
  async (req, res) => {
    const auth = authorizeWriteRequest(req);
    if (!auth.ok) return res.status(auth.status).json(auth.body);
    const rawDataUrl = String(req.body?.dataUrl || '').trim();
    const rawName = String(req.body?.filename || '').trim();
    const match = /^data:(image\/(png|jpeg|jpg|webp|gif|apng)|video\/(webm|mp4));base64,([A-Za-z0-9+/=]+)$/i.exec(rawDataUrl);
    if (!match) {
      return res.status(400).json({ error: 'Only PNG, JPEG, WebP, GIF, WebM, or MP4 uploads are supported.' });
    }
    const buf = Buffer.from(match[4], 'base64');
    if (!buf.length || buf.length > MAX_ASSET_BYTES) {
      return res.status(413).json({ error: 'Asset must be 8 MB or smaller.' });
    }
    const verified = detectVerifiedMedia(buf);
    if (!verified) {
      return res.status(400).json({ error: 'Uploaded file failed format verification.' });
    }

    const baseStem = rawName
      .replace(/\.[^.]+$/, '')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 48) || `asset-${Date.now()}`;

    const folder = req.body?.folder === 'player' ? 'player' : '';
    if (folder === 'player') {
      try {
        await fs.promises.mkdir(PLAYER_ASSETS_DIR, { recursive: true });
      } catch {
        return res.status(500).json({ error: 'Could not prepare player assets directory.' });
      }
    }
    let finalName = `${baseStem}${verified.ext}`;
    let fullPath = getSafeAssetPath(finalName, folder);
    const willOverwriteExisting = !!(fullPath && fs.existsSync(fullPath) && req.body?.overwrite === true);
    const existing = listAssetsOnDisk();
    if (!willOverwriteExisting && existing.length >= MAX_ASSET_FILES) {
      return res.status(400).json({ error: `Asset library limit (${MAX_ASSET_FILES} files) reached. Delete unused assets first.` });
    }
    if (fullPath && fs.existsSync(fullPath) && req.body?.overwrite !== true) {
      for (let attempt = 0; attempt < 8; attempt++) {
        const suffix = crypto.randomBytes(3).toString('hex');
        finalName = `${baseStem}-${suffix}${verified.ext}`;
        fullPath = getSafeAssetPath(finalName, folder);
        if (fullPath && !fs.existsSync(fullPath)) break;
      }
    }
    if (!fullPath) {
      return res.status(400).json({ error: 'Invalid asset filename.' });
    }

    const tmpPath = `${fullPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      await fs.promises.writeFile(tmpPath, buf);
      await fs.promises.rename(tmpPath, fullPath);
      const stat = await fs.promises.stat(fullPath);
      const relName = folder ? `${folder}/${finalName}` : finalName;
      const asset = {
        name: relName,
        url: `./assets/${relName}`,
        folder,
        kind: verified.kind,
        mime: verified.mime,
        size: stat.size,
        updatedAt: Math.round(stat.mtimeMs),
        source: USING_VOLUME ? 'volume' : 'local',
        deletable: true,
      };
      syncAssetsManifestFile();
      broadcastToAllStudios('assets', { action: 'added', asset });
      res.json({ ok: true, asset });
    } catch {
      await fs.promises.unlink(tmpPath).catch(() => {});
      res.status(500).json({ error: 'Failed to save asset file.' });
    }
  }
);

function isAllowedMediaFilename(filename) {
  const ext = path.extname(filename).toLowerCase();
  return ALLOWED_IMAGE_EXTS.has(ext) || ALLOWED_VIDEO_EXTS.has(ext);
}

function handleDeleteAsset(req, res, forcedFolder = '') {
  const auth = authorizeWriteRequest(req);
  if (!auth.ok) return res.status(auth.status).json(auth.body);
  const rawName = String(req.params.filename || '').trim();
  const folder = forcedFolder || (rawName.startsWith('player/') ? 'player' : '');
  const filename = (!forcedFolder && folder) ? rawName.slice(7) : rawName;
  const fullPath = getSafeAssetPath(filename, folder);
  if (!fullPath || !isAllowedMediaFilename(filename)) return res.status(400).json({ error: 'Invalid filename' });
  if (!fs.existsSync(fullPath)) {
    const bundledBase = folder === 'player' ? path.resolve(BUNDLED_ASSETS_DIR, 'player') : BUNDLED_ASSETS_DIR;
    const bundledPath = USING_VOLUME ? getSafePathInDir(bundledBase, filename) : null;
    if (bundledPath && fs.existsSync(bundledPath)) {
      return res.status(400).json({ error: 'Built-in GitHub /assets/ files cannot be deleted here — remove them from your repository instead.' });
    }
    return res.status(404).json({ error: 'Asset not found' });
  }
  const relName = folder ? `${folder}/${filename}` : filename;
  try {
    fs.unlinkSync(fullPath);
    syncAssetsManifestFile();
    broadcastToAllStudios('assets', { action: 'deleted', name: relName });
    res.json({ ok: true, name: relName });
  } catch {
    res.status(500).json({ error: 'Could not delete asset.' });
  }
}

app.post(
  '/api/assets/rename',
  writeRateLimit,
  express.json({ limit: '16kb' }),
  (req, res) => {
    const auth = authorizeWriteRequest(req);
    if (!auth.ok) return res.status(auth.status).json(auth.body);

    const rawOld = String(req.body?.oldName || '').trim();
    const rawNew = String(req.body?.newName || '').trim();
    const oldFolder = rawOld.startsWith('player/') ? 'player' : '';
    const oldFilename = oldFolder ? rawOld.slice(7) : rawOld;
    const oldPath = getSafeAssetPath(oldFilename, oldFolder);
    if (!oldPath || !isAllowedMediaFilename(oldFilename)) return res.status(400).json({ error: 'Invalid source filename.' });

    if (!fs.existsSync(oldPath)) {
      const bundledBase = oldFolder === 'player' ? path.resolve(BUNDLED_ASSETS_DIR, 'player') : BUNDLED_ASSETS_DIR;
      const bundledPath = USING_VOLUME ? getSafePathInDir(bundledBase, oldFilename) : null;
      if (bundledPath && fs.existsSync(bundledPath)) {
        return res.status(400).json({ error: 'Built-in GitHub /assets/ files cannot be renamed here.' });
      }
      return res.status(404).json({ error: 'Asset not found.' });
    }

    const ext = path.extname(oldFilename).toLowerCase();
    const newBaseStem = rawNew
      .replace(/\.[^.]+$/, '')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 48);
    if (!newBaseStem) {
      return res.status(400).json({ error: 'Enter a valid new filename (letters, numbers, dashes).' });
    }

    const newFolder = req.body?.newFolder === 'player' ? 'player' : (req.body?.newFolder === '' ? '' : oldFolder);
    if (newFolder === 'player' && !fs.existsSync(PLAYER_ASSETS_DIR)) {
      fs.mkdirSync(PLAYER_ASSETS_DIR, { recursive: true });
    }
    const newFilename = `${newBaseStem}${ext}`;
    const newPath = getSafeAssetPath(newFilename, newFolder);
    if (!newPath) return res.status(400).json({ error: 'Invalid target filename.' });

    const oldRelName = oldFolder ? `${oldFolder}/${oldFilename}` : oldFilename;
    const newRelName = newFolder ? `${newFolder}/${newFilename}` : newFilename;
    if (oldRelName === newRelName) {
      return res.status(400).json({ error: 'New filename is the same as the current name.' });
    }
    const isCaseOnlyRename = oldPath.toLowerCase() === newPath.toLowerCase();
    if (!isCaseOnlyRename && fs.existsSync(newPath)) {
      return res.status(409).json({ error: `"${newRelName}" already exists.` });
    }

    try {
      fs.renameSync(oldPath, newPath);
      const stat = fs.statSync(newPath);
      const isVideo = ALLOWED_VIDEO_EXTS.has(ext);
      const asset = {
        name: newRelName,
        url: `./assets/${newRelName}`,
        folder: newFolder,
        kind: isVideo ? 'video' : 'image',
        mime: EXT_TO_MIME[ext] || 'application/octet-stream',
        size: stat.size,
        updatedAt: Math.round(stat.mtimeMs),
        source: USING_VOLUME ? 'volume' : 'local',
        deletable: true,
      };
      syncAssetsManifestFile();
      broadcastToAllStudios('assets', { action: 'renamed', oldName: oldRelName, asset });
      res.json({ ok: true, oldName: oldRelName, asset });
    } catch {
      res.status(500).json({ error: 'Could not rename asset.' });
    }
  }
);

app.delete('/api/assets/player/:filename', writeRateLimit, (req, res) => handleDeleteAsset(req, res, 'player'));
app.delete('/api/assets/:filename', writeRateLimit, (req, res) => handleDeleteAsset(req, res));

/* =========================================================
   SAVED TEAMS & OPPONENT PRESETS FLAT-FILE API
   ========================================================= */
app.get('/api/presets/teams', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  sendJsonCompressed(req, res, { teams: cachedTeamPresets });
});

app.put(
  '/api/presets/teams',
  writeRateLimit,
  express.json({ limit: '256kb' }),
  (req, res) => {
    const auth = authorizeWriteRequest(req);
    if (!auth.ok) return res.status(auth.status).json(auth.body);
    if (!Array.isArray(req.body?.teams)) {
      return res.status(400).json({ error: 'Invalid teams preset list' });
    }
    const saved = saveTeamPresetsToDisk(req.body.teams);
    broadcastToAllStudios('presets', { teams: saved });
    res.json({ ok: true, teams: saved });
  }
);

/* =========================================================
   STATIC FILE SERVING (WITH VOLUME ASSETS & DATA CONFINEMENT)
   ========================================================= */
const BLOCKED_PATHS = new Set([
  '/server.js',
  '/package.json',
  '/package-lock.json',
  '/metadata.json',
  '/readme.md',
]);

app.use((req, res, next) => {
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(req.path);
  } catch {
    return res.status(400).send('Bad request');
  }
  const normalized = path.posix.normalize(decodedPath).toLowerCase();
  if (
    BLOCKED_PATHS.has(normalized) ||
    normalized === '/node_modules' ||
    normalized.startsWith('/node_modules/') ||
    normalized === '/data' ||
    normalized.startsWith('/data/') ||
    normalized.split('/').some((seg) => seg.startsWith('.'))
  ) {
    return res.status(404).send('Not found');
  }
  next();
});

const INDEX_HTML_PATH = path.join(__dirname, 'index.html');
let indexCache = { mtimeMs: -1, checkedAt: 0, raw: null, gzip: null, br: null, etag: '' };

function getCachedIndexHtml() {
  const now = Date.now();
  if (indexCache.raw && now - indexCache.checkedAt < 2000) {
    return indexCache;
  }
  const stat = fs.statSync(INDEX_HTML_PATH);
  if (indexCache.raw && indexCache.mtimeMs === stat.mtimeMs) {
    indexCache.checkedAt = now;
    return indexCache;
  }
  const raw = fs.readFileSync(INDEX_HTML_PATH);
  const gzip = zlib.gzipSync(raw, { level: 6 });
  const br = zlib.brotliCompressSync(raw, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 },
  });
  const etag = `"${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)}"`;
  indexCache = { mtimeMs: stat.mtimeMs, checkedAt: now, raw, gzip, br, etag };
  return indexCache;
}

try { getCachedIndexHtml(); } catch {}

function etagMatches(ifNoneMatchHeader, etag) {
  if (!ifNoneMatchHeader) return false;
  const raw = String(ifNoneMatchHeader).trim();
  if (raw === '*') return true;
  return raw.split(',').some((tag) => tag.trim().replace(/^W\//i, '') === etag);
}

function sendIndexHtml(req, res) {
  try {
    const entry = getCachedIndexHtml();
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('ETag', entry.etag);
    res.setHeader('Vary', 'Accept-Encoding');
    if (etagMatches(req.get('If-None-Match'), entry.etag)) {
      return res.status(304).end();
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (acceptsEncoding(req, 'br')) {
      res.setHeader('Content-Encoding', 'br');
      return res.send(entry.br);
    }
    if (acceptsEncoding(req, 'gzip')) {
      res.setHeader('Content-Encoding', 'gzip');
      return res.send(entry.gzip);
    }
    return res.send(entry.raw);
  } catch {
    return res.sendFile(INDEX_HTML_PATH);
  }
}

app.get(['/', '/index.html'], sendIndexHtml);
app.get('/favicon.ico', (_req, res) => res.status(204).end());

if (USING_VOLUME) {
  app.use(
    '/assets',
    express.static(UPLOADED_ASSETS_DIR, {
      dotfiles: 'ignore',
      fallthrough: true,
      setHeaders: (res) => {
        res.setHeader('Cache-Control', 'public, max-age=60, must-revalidate');
      },
    })
  );
}

app.use(
  express.static(__dirname, {
    dotfiles: 'ignore',
    index: false,
    setHeaders: (res, filePath) => {
      const normalized = filePath.replace(/\\/g, '/');
      if (normalized.endsWith('/config.json')) {
        res.setHeader('Cache-Control', 'no-store');
      } else if (normalized.includes('/assets/')) {
        res.setHeader('Cache-Control', 'public, max-age=60, must-revalidate');
      }
    },
  })
);

app.all('/api/*', (_req, res) => {
  res.status(404).json({ error: 'API endpoint not found' });
});

app.get('/assets/*', (_req, res) => {
  res.status(404).send('Not found');
});

app.get('*', sendIndexHtml);

app.use((err, _req, res, _next) => {
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request payload too large.' });
  }
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
    return res.status(400).json({ error: 'Invalid JSON payload.' });
  }
  const status = err && typeof err.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 500;
  res.status(status).json({ error: status >= 500 ? 'Internal server error.' : (err.message || 'Request error.') });
});

const server = app.listen(PORT, HOST, () => {
  const storageMode = USING_VOLUME ? `persistent volume (${STORAGE_ROOT})` : 'local folder';
  const lockMode = ADMIN_PIN_ENABLED ? 'ADMIN_PIN enabled' : 'open (no ADMIN_PIN)';
  console.log(`Hockey Broadcast Studio v11m listening on http://${HOST}:${PORT} [${storageMode}, ${lockMode}]`);
  if (!storageWritable) {
    console.warn(`WARNING: Storage directory "${STORAGE_ROOT}" is not writable — room state and uploads will not persist to disk.`);
  }
});

// Keep-alive timeouts longer than reverse proxies (Railway/Envoy) to prevent intermittent 502s
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

let shuttingDown = false;
function handleGracefulShutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  flushAllPendingRoomSaves();
  for (const room of rooms.values()) {
    for (const client of Array.from(room.clients)) {
      removeSseClient(room, client);
      try {
        if (client.res && !client.res.writableEnded) client.res.end();
      } catch {
        // Ignore socket close error during shutdown
      }
    }
  }
  server.close(() => process.exit(0));
  if (typeof server.closeIdleConnections === 'function') {
    server.closeIdleConnections();
  }
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGTERM', handleGracefulShutdown);
process.on('SIGINT', handleGracefulShutdown);
