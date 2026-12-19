# StickTap Coins — Backend

Free-tier backend for the StickTap Coins Telegram mini game: saves each
player's progress, counts players, serves a leaderboard, and credits
referral rewards. **Zero npm dependencies** — built-in Node `http` plus
`node:sqlite` (Node ≥ 22.5), with an automatic plain-JSON file store
fallback on older Node.

## Run locally

```bash
cd backend
npm start          # http://localhost:3000  (dev mode: no BOT_TOKEN set)
npm test           # smoke tests: dev-mode API + Telegram initData HMAC auth
```

Quick check:

```bash
curl localhost:3000/health
curl -X POST localhost:3000/api/state -H 'Content-Type: application/json' \
  -d '{"userId":111,"username":"alice","state":{"coins":1500,"level":3}}'
curl localhost:3000/api/state/111
curl localhost:3000/api/stats
curl "localhost:3000/api/leaderboard?limit=20"
curl -X POST localhost:3000/api/referral -H 'Content-Type: application/json' \
  -d '{"userId":222,"referrerId":111}'
```

## API

| Method | Route | Auth | Description |
|---|---|---|---|
| `GET` | `/health` | public | Liveness + storage/auth mode + counts |
| `POST` | `/api/state` | Telegram | Save/upsert the caller's game state |
| `GET` | `/api/state/:id` | Telegram (own id only) | Load a player's saved state |
| `GET` | `/api/stats` | public | `{ players, totalCoins, referrals }` |
| `GET` | `/api/leaderboard?limit=20` | public | Top players by coins (max limit 100) |
| `POST` | `/api/referral` | Telegram | Caller was invited by `referrerId`; credits rewards once |

### Auth

- **Production:** set `BOT_TOKEN` (from @BotFather). Requests to the
  Telegram routes must send the Mini App's raw `initData`, either as the
  `x-telegram-init-data` header (preferred) or as `initData` in the JSON
  body. The server verifies the Telegram HMAC signature and takes the
  player id from the validated `user` object — a `userId` in the body that
  disagrees is rejected (`403`). Expired `initData` (older than
  `INITDATA_MAX_AGE_SEC`, default 24h) is rejected (`401`).
- **Dev mode:** if `BOT_TOKEN` is empty (or `DEV_MODE=true`), a plain
  `userId` in the body is accepted with no verification. Local testing
  only — never run dev mode for real players.

### Save state

```jsonc
POST /api/state
{ "state": { "coins": 1500, "level": 3, "energy": 80, "upgrades": { "glove": 2 } } }
```

`coins`/`level` may also be sent at the top level. The whole `state`
object is stored as-is (max body 256 KB) and returned on load, so the
game can evolve its save format without backend changes. Last write wins.

### Referrals

Invite links use Telegram's start parameter:
`https://t.me/StickTapCoinsBot/sticktap?startapp=ref_<inviterUserId>`.
On first open, the game reads `Telegram.WebApp.initDataUnsafe.start_param`
and calls `POST /api/referral` with `{ "referrerId": <inviterUserId> }`
(the server also accepts the `ref_…` value from validated initData).
Rules: no self-referrals, one referrer per player ever, the referrer must
already have saved once. Rewards (configurable): inviter **+5,000** coins,
new player **+1,000** coins. The response contains both updated players —
the client should adopt the returned coin balance.

## Connect the game frontend

```js
const API = 'https://YOUR-BACKEND.onrender.com'; // after deploy
const tg = window.Telegram?.WebApp;
const headers = { 'Content-Type': 'application/json', 'x-telegram-init-data': tg?.initData || '' };

// Load on start (404 = brand-new player)
const me = tg?.initDataUnsafe?.user;
if (me) {
  const r = await fetch(`${API}/api/state/${me.id}`, { headers });
  if (r.ok) applySave((await r.json()).player.state);
  // Referral, once, if opened via an invite link
  const start = tg.initDataUnsafe.start_param || '';
  if (start.startsWith('ref_')) {
    await fetch(`${API}/api/referral`, { method: 'POST', headers,
      body: JSON.stringify({ referrerId: start.slice(4) }) }).catch(() => {});
  }
}

// Save (debounced, and on visibilitychange/close)
function save(state) {
  fetch(`${API}/api/state`, { method: 'POST', headers, keepalive: true,
    body: JSON.stringify({ state }) }).catch(() => {});
}
```

## Deploy free — Render

1. Push this `backend/` folder to a GitHub repo (the repo root can be the
   backend folder, or set Render's **Root Directory** to `backend`).
2. [render.com](https://render.com) → **New → Web Service** → connect the repo.
3. Settings: Runtime **Node**, Build Command `npm install`,
   Start Command `npm start`, Instance Type **Free**.
   (Or use the included `render.yaml` via **New → Blueprint**.)
4. **Environment** tab → add `BOT_TOKEN` = the @StickTapCoinsBot token from
   @BotFather. Optionally `NODE_VERSION=22` so the SQLite store is used.
   `PORT` is injected by Render automatically — don't set it.
5. Deploy, then open `https://<your-service>.onrender.com/health` —
   it should show `"auth":"telegram"`.
6. Put that URL in the game frontend as `API` above and re-share the game.

Free-tier caveats (Render): the service **sleeps after ~15 min idle**
(first request after sleep takes ~30–60s to wake), and the filesystem is
**ephemeral** — the SQLite/JSON file is wiped on every redeploy/restart,
so player progress resets. Fine for testing/launch buzz; for durable
progress attach a Render persistent disk (paid) and set
`DATA_DIR=/var/data` (the disk mount path), or migrate storage to a free
hosted Postgres/Supabase later — only `server.js`'s store class changes.

## Deploy free — Railway

1. [railway.app](https://railway.app) → **New Project → Deploy from GitHub repo**
   (set the service **Root Directory** to `backend` if needed).
2. Railway auto-detects Node: build `npm install`, start `npm start`.
   Generate a public domain under **Settings → Networking**.
3. **Variables** tab → add `BOT_TOKEN`. `PORT` is injected automatically.
4. For durable data add a **Volume** mounted at e.g. `/data` and set
   `DATA_DIR=/data`. Without a volume the filesystem is ephemeral, same
   caveat as Render. (Railway's free/trial credit is limited — check
   current plan terms; the app itself uses almost no resources.)

## Environment variables

See `.env.example`. Summary: `BOT_TOKEN`, `PORT`, plus optional
`DEV_MODE`, `DATA_DIR`, `DATA_FILE`, `STORAGE` (`auto|sqlite|json`),
`ALLOWED_ORIGIN`, `REFERRAL_REWARD_REFERRER`, `REFERRAL_REWARD_INVITEE`,
`INITDATA_MAX_AGE_SEC`.

## Security / honesty notes

- The bot token lives **only** in the host's environment variables —
  never in git, the frontend, or chat. If it leaks, revoke it in
  @BotFather (`/revoke`) and set the new one.
- Coin balances are **client-reported** (the game sends its state; the
  server stores it). A modified client can inflate its coins/leaderboard
  rank. That's acceptable for a casual tap game, but do **not** attach
  real-money/crypto prizes to these numbers without moving game logic
  server-side.
- Built-in protections: Telegram HMAC auth, body-size cap (256 KB),
  per-IP rate limit (300 req/min), CORS via `ALLOWED_ORIGIN`
  (tighten it to the mini-app origin in production).
