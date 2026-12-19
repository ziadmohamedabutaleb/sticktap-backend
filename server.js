'use strict';
/**
 * StickTap Coins — free-tier backend.
 *
 * Zero npm dependencies: built-in http + node:sqlite (Node >= 22.5),
 * with an automatic plain-JSON file store fallback on older Node.
 *
 * Auth model:
 *   - If BOT_TOKEN is set (and DEV_MODE !== "true"), write/read-own-state
 *     requests must carry valid Telegram Mini App initData, either in the
 *     `x-telegram-init-data` header or as `initData` in the JSON body.
 *     The player id is taken from the validated initData, never trusted
 *     from the request body.
 *   - If BOT_TOKEN is not set (or DEV_MODE=true), the server runs in dev
 *     mode and accepts a plain `userId` in the body. NEVER run dev mode
 *     in production with real players/prizes.
 *
 * Note on anti-cheat: coin balances are client-reported (last write wins).
 * That is fine for a casual tap game / leaderboard, but it is NOT safe to
 * attach real-money prizes to these numbers without server-side game logic.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Load a local .env when present (Node >= 20.12). Hosts like Render/Railway
// inject real environment variables, so this is a no-op there.
try {
  if (typeof process.loadEnvFile === 'function' && fs.existsSync(path.join(__dirname, '.env'))) {
    process.loadEnvFile(path.join(__dirname, '.env'));
  }
} catch { /* ignore malformed .env; real env vars still work */ }

const PORT = Number(process.env.PORT) || 3000;
const BOT_TOKEN = (process.env.BOT_TOKEN || '').trim();
const DEV_MODE = process.env.DEV_MODE === 'true' || !BOT_TOKEN;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';
const REFERRAL_REWARD_REFERRER = Number(process.env.REFERRAL_REWARD_REFERRER ?? 5000);
const REFERRAL_REWARD_INVITEE = Number(process.env.REFERRAL_REWARD_INVITEE ?? 1000);
const INITDATA_MAX_AGE_SEC = Number(process.env.INITDATA_MAX_AGE_SEC ?? 86400); // 0 = no expiry check
const MAX_BODY_BYTES = 256 * 1024;

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// Storage: SQLite when available, JSON file otherwise. Same tiny interface.
// ---------------------------------------------------------------------------

function nowIso() { return new Date().toISOString(); }

class SqliteStore {
  constructor(file) {
    const { DatabaseSync } = require('node:sqlite');
    this.kind = 'sqlite';
    this.db = new DatabaseSync(file);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS players (
        id TEXT PRIMARY KEY,
        username TEXT,
        first_name TEXT,
        coins INTEGER NOT NULL DEFAULT 0,
        level INTEGER NOT NULL DEFAULT 1,
        state TEXT NOT NULL DEFAULT '{}',
        referred_by TEXT,
        referrals INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS referrals (
        invitee_id TEXT PRIMARY KEY,
        referrer_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  }
  rowToPlayer(r) {
    if (!r) return null;
    let state = {};
    try { state = JSON.parse(r.state || '{}'); } catch { state = {}; }
    return {
      userId: r.id, username: r.username, firstName: r.first_name,
      coins: r.coins, level: r.level, state,
      referredBy: r.referred_by, referrals: r.referrals,
      createdAt: r.created_at, updatedAt: r.updated_at,
    };
  }
  getPlayer(id) {
    return this.rowToPlayer(this.db.prepare('SELECT * FROM players WHERE id = ?').get(String(id)));
  }
  upsertPlayer(p) {
    const existing = this.getPlayer(p.userId);
    const ts = nowIso();
    this.db.prepare(`
      INSERT INTO players (id, username, first_name, coins, level, state, referred_by, referrals, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        username = excluded.username, first_name = excluded.first_name,
        coins = excluded.coins, level = excluded.level, state = excluded.state,
        updated_at = excluded.updated_at
    `).run(
      String(p.userId), p.username ?? existing?.username ?? null,
      p.firstName ?? existing?.firstName ?? null,
      p.coins, p.level, JSON.stringify(p.state ?? {}),
      existing?.referredBy ?? null, existing?.referrals ?? 0,
      existing?.createdAt ?? ts, ts,
    );
    return this.getPlayer(p.userId);
  }
  addCoins(id, amount) {
    const player = this.getPlayer(id);
    if (!player) return null;
    player.coins = Math.max(0, (player.coins || 0) + amount);
    player.state = { ...(player.state || {}), coins: player.coins };
    return this.upsertPlayer(player);
  }
  stats() {
    const row = this.db.prepare(
      'SELECT COUNT(*) AS players, COALESCE(SUM(coins),0) AS totalCoins FROM players',
    ).get();
    const refs = this.db.prepare('SELECT COUNT(*) AS n FROM referrals').get();
    return { players: row.players, totalCoins: row.totalCoins, referrals: refs.n };
  }
  leaderboard(limit) {
    return this.db.prepare(
      'SELECT * FROM players ORDER BY coins DESC, updated_at ASC LIMIT ?',
    ).all(limit).map((r) => this.rowToPlayer(r));
  }
  getReferral(inviteeId) {
    return this.db.prepare('SELECT * FROM referrals WHERE invitee_id = ?').get(String(inviteeId)) || null;
  }
  createReferral(inviteeId, referrerId) {
    this.db.prepare('INSERT INTO referrals (invitee_id, referrer_id, created_at) VALUES (?, ?, ?)')
      .run(String(inviteeId), String(referrerId), nowIso());
    this.db.prepare('UPDATE players SET referred_by = ? WHERE id = ?').run(String(referrerId), String(inviteeId));
    this.db.prepare('UPDATE players SET referrals = referrals + 1, updated_at = ? WHERE id = ?')
      .run(nowIso(), String(referrerId));
  }
}

class JsonStore {
  constructor(file) {
    this.kind = 'json';
    this.file = file;
    this.data = { players: {}, referrals: {} };
    try {
      if (fs.existsSync(file)) this.data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch { this.data = { players: {}, referrals: {} }; }
    this.data.players ||= {};
    this.data.referrals ||= {};
  }
  save() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file); // atomic-ish replace
  }
  getPlayer(id) { return this.data.players[String(id)] || null; }
  upsertPlayer(p) {
    const existing = this.getPlayer(p.userId);
    const ts = nowIso();
    const player = {
      userId: String(p.userId),
      username: p.username ?? existing?.username ?? null,
      firstName: p.firstName ?? existing?.firstName ?? null,
      coins: p.coins, level: p.level, state: p.state ?? {},
      referredBy: existing?.referredBy ?? null,
      referrals: existing?.referrals ?? 0,
      createdAt: existing?.createdAt ?? ts, updatedAt: ts,
    };
    this.data.players[player.userId] = player;
    this.save();
    return player;
  }
  addCoins(id, amount) {
    const player = this.getPlayer(id);
    if (!player) return null;
    player.coins = Math.max(0, (player.coins || 0) + amount);
    player.state = { ...(player.state || {}), coins: player.coins };
    return this.upsertPlayer(player);
  }
  stats() {
    const players = Object.values(this.data.players);
    return {
      players: players.length,
      totalCoins: players.reduce((sum, p) => sum + (p.coins || 0), 0),
      referrals: Object.keys(this.data.referrals).length,
    };
  }
  leaderboard(limit) {
    return Object.values(this.data.players)
      .sort((a, b) => (b.coins - a.coins) || String(a.updatedAt).localeCompare(String(b.updatedAt)))
      .slice(0, limit);
  }
  getReferral(inviteeId) { return this.data.referrals[String(inviteeId)] || null; }
  createReferral(inviteeId, referrerId) {
    this.data.referrals[String(inviteeId)] = {
      invitee_id: String(inviteeId), referrer_id: String(referrerId), created_at: nowIso(),
    };
    const invitee = this.getPlayer(inviteeId);
    if (invitee) invitee.referredBy = String(referrerId);
    const referrer = this.getPlayer(referrerId);
    if (referrer) { referrer.referrals = (referrer.referrals || 0) + 1; referrer.updatedAt = nowIso(); }
    this.save();
  }
}

function openStore() {
  const want = (process.env.STORAGE || 'auto').toLowerCase();
  if (want !== 'json') {
    try {
      return new SqliteStore(process.env.DATA_FILE || path.join(DATA_DIR, 'sticktap.db'));
    } catch (err) {
      if (want === 'sqlite') throw err;
      console.warn(`node:sqlite unavailable (${err.message}); falling back to JSON store`);
    }
  }
  return new JsonStore(process.env.DATA_FILE || path.join(DATA_DIR, 'sticktap.json'));
}

const store = openStore();

// ---------------------------------------------------------------------------
// Telegram Mini App initData validation
// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
// ---------------------------------------------------------------------------

function validateInitData(initData, botToken) {
  if (!initData || typeof initData !== 'string') return { ok: false, error: 'missing initData' };
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return { ok: false, error: 'missing hash' };
  params.delete('hash');
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const computed = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  const a = Buffer.from(computed, 'utf8');
  const b = Buffer.from(hash, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, error: 'invalid hash' };
  }
  const authDate = Number(params.get('auth_date') || 0);
  if (INITDATA_MAX_AGE_SEC > 0 && authDate > 0) {
    const age = Math.floor(Date.now() / 1000) - authDate;
    if (age > INITDATA_MAX_AGE_SEC) return { ok: false, error: 'initData expired' };
  }
  let user = null;
  try { user = JSON.parse(params.get('user') || 'null'); } catch { user = null; }
  if (!user || user.id == null) return { ok: false, error: 'missing user in initData' };
  return { ok: true, user, authDate, startParam: params.get('start_param') || null };
}

/**
 * Resolve who is calling. In production the id comes ONLY from validated
 * initData; in dev mode a plain userId from body/query is accepted.
 * Returns { userId, username, firstName } or throws { status, message }.
 */
function authenticate(req, body, fallbackUserId) {
  const initData = req.headers['x-telegram-init-data'] || body?.initData || null;
  if (!DEV_MODE) {
    const result = validateInitData(initData, BOT_TOKEN);
    if (!result.ok) throw httpError(401, `Telegram auth failed: ${result.error}`);
    const userId = String(result.user.id);
    const claimed = body?.userId ?? fallbackUserId;
    if (claimed != null && String(claimed) !== userId) {
      throw httpError(403, 'userId does not match Telegram user');
    }
    return {
      userId,
      username: result.user.username || null,
      firstName: result.user.first_name || null,
      startParam: result.startParam,
    };
  }
  // Dev mode: still surface initData user info if the client sent it.
  let user = null;
  if (initData) {
    try { user = JSON.parse(new URLSearchParams(initData).get('user') || 'null'); } catch { user = null; }
  }
  const userId = body?.userId ?? fallbackUserId ?? user?.id;
  if (userId == null || String(userId).trim() === '') throw httpError(400, 'userId is required (dev mode)');
  return {
    userId: String(userId),
    username: body?.username ?? user?.username ?? null,
    firstName: body?.firstName ?? user?.first_name ?? null,
    startParam: null,
  };
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-telegram-init-data',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(httpError(413, 'request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(httpError(400, 'invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

// Very small in-memory rate limit (per IP). Free-tier friendly, resets on restart.
const rateBuckets = new Map();
function rateLimited(req) {
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const bucket = rateBuckets.get(ip) || { count: 0, resetAt: now + 60_000 };
  if (now > bucket.resetAt) { bucket.count = 0; bucket.resetAt = now + 60_000; }
  bucket.count += 1;
  rateBuckets.set(ip, bucket);
  return bucket.count > 300; // 300 req/min/IP
}

function cleanId(value, field) {
  const id = String(value ?? '').trim();
  if (!/^\d{1,20}$/.test(id)) throw httpError(400, `${field} must be a numeric Telegram user id`);
  return id;
}

function cleanCoins(value) {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n) || n < 0) throw httpError(400, 'coins must be a non-negative number');
  return Math.floor(n);
}

function publicPlayer(p) {
  if (!p) return null;
  return {
    userId: p.userId, username: p.username, firstName: p.firstName,
    coins: p.coins, level: p.level, state: p.state,
    referredBy: p.referredBy, referrals: p.referrals,
    createdAt: p.createdAt, updatedAt: p.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'OPTIONS') return sendJson(res, 204, {});
  if (rateLimited(req)) throw httpError(429, 'rate limit exceeded, slow down');

  if (req.method === 'GET' && (pathname === '/' || pathname === '/health')) {
    return sendJson(res, 200, {
      ok: true, service: 'sticktap-coins-backend',
      storage: store.kind, auth: DEV_MODE ? 'dev' : 'telegram',
      ...store.stats(),
    });
  }

  // Save (upsert) a player's game state.
  if (req.method === 'POST' && pathname === '/api/state') {
    const body = await readJsonBody(req);
    const auth = authenticate(req, body);
    const userId = cleanId(auth.userId, 'userId');
    const state = body.state && typeof body.state === 'object' && !Array.isArray(body.state)
      ? body.state : {};
    // Accept coins/level at top level or inside state; keep state in sync.
    const coins = cleanCoins(body.coins ?? state.coins ?? 0);
    const levelRaw = Number(body.level ?? state.level ?? 1);
    const level = Number.isFinite(levelRaw) && levelRaw >= 1 ? Math.floor(levelRaw) : 1;
    const player = store.upsertPlayer({
      userId,
      username: auth.username ?? body.username ?? null,
      firstName: auth.firstName ?? body.firstName ?? null,
      coins, level, state: { ...state, coins, level },
    });
    return sendJson(res, 200, { ok: true, player: publicPlayer(player) });
  }

  // Load a player's saved state.
  const stateMatch = pathname.match(/^\/api\/state\/([^/]+)$/);
  if (req.method === 'GET' && stateMatch) {
    const id = cleanId(decodeURIComponent(stateMatch[1]), 'id');
    if (!DEV_MODE) authenticate(req, {}, id); // own state only
    const player = store.getPlayer(id);
    if (!player) throw httpError(404, 'player not found');
    return sendJson(res, 200, { ok: true, player: publicPlayer(player) });
  }

  if (req.method === 'GET' && pathname === '/api/stats') {
    return sendJson(res, 200, { ok: true, ...store.stats() });
  }

  if (req.method === 'GET' && pathname === '/api/leaderboard') {
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 20));
    const leaderboard = store.leaderboard(limit).map((p, i) => ({
      rank: i + 1, userId: p.userId, username: p.username,
      firstName: p.firstName, coins: p.coins, level: p.level, referrals: p.referrals,
    }));
    return sendJson(res, 200, { ok: true, leaderboard });
  }

  // Record a referral: invitee (caller) was invited by referrerId.
  // One referral per invitee, no self-referrals. Rewards are credited once.
  if (req.method === 'POST' && pathname === '/api/referral') {
    const body = await readJsonBody(req);
    const auth = authenticate(req, body);
    const inviteeId = cleanId(auth.userId, 'userId');
    // Referrer may come from the body or from a Telegram start_param like ref_12345.
    let referrerRaw = body.referrerId ?? body.referrer_id ?? null;
    if (referrerRaw == null && auth.startParam) {
      const m = String(auth.startParam).match(/^ref_?(\d+)$/);
      if (m) referrerRaw = m[1];
    }
    const referrerId = cleanId(referrerRaw, 'referrerId');
    if (referrerId === inviteeId) throw httpError(400, 'cannot refer yourself');
    if (store.getReferral(inviteeId)) throw httpError(409, 'player already has a referrer');
    const referrer = store.getPlayer(referrerId);
    if (!referrer) throw httpError(404, 'referrer not found (they must play/save once first)');

    // Create the invitee on first contact so the bonus is not lost.
    let invitee = store.getPlayer(inviteeId);
    if (!invitee) {
      invitee = store.upsertPlayer({
        userId: inviteeId, username: auth.username, firstName: auth.firstName,
        coins: 0, level: 1, state: { coins: 0, level: 1 },
      });
    }
    store.createReferral(inviteeId, referrerId);
    const updatedReferrer = store.addCoins(referrerId, REFERRAL_REWARD_REFERRER);
    const updatedInvitee = store.addCoins(inviteeId, REFERRAL_REWARD_INVITEE);
    return sendJson(res, 201, {
      ok: true,
      rewards: { referrer: REFERRAL_REWARD_REFERRER, invitee: REFERRAL_REWARD_INVITEE },
      referrer: publicPlayer(updatedReferrer),
      invitee: publicPlayer(updatedInvitee),
    });
  }

  throw httpError(404, 'not found');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    const status = err.status || 500;
    if (status >= 500) console.error(err);
    if (!res.headersSent) sendJson(res, status, { ok: false, error: err.message || 'internal error' });
  });
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`StickTap Coins backend listening on :${PORT} (storage=${store.kind}, auth=${DEV_MODE ? 'dev' : 'telegram'})`);
    if (DEV_MODE) console.warn('WARNING: dev mode — set BOT_TOKEN (and unset DEV_MODE) before real players use this.');
  });
}

module.exports = { server, store, validateInitData };
