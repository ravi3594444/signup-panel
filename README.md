---
title: SignupPanel
emoji: ⚡
colorFrom: red
colorTo: yellow
sdk: docker
app_port: 7860
pinned: false
---

# SignupPanel — Zenvix-style residential signup automation panel

A full, self-hosted signup panel in the spirit of *Zenvix Pannel*: user accounts, wallet with per-signup pricing, bulk orders (invite code, IP mode, speed, quantity), live progress with random 10-digit phone numbers + random passwords, downloadable TXT results, automatic refunds for failed signups, deposits, gift codes, referrals, and a complete admin area — all packaged as one Docker image ready for a Hugging Face Space (port `7860`).

Built with **Node 22 + Express 5 + Playwright (stealth Chromium) + pngjs + vanilla JS SPA**. Data lives in a single JSON file (`data/db.json`), written atomically with a short debounce.

---

## Features

### User side
- **Auth** — register / login / logout, scrypt-hashed passwords, HttpOnly cookie sessions (30 days), change password, referral codes (`/?ref=CODE` prefills signup), optional welcome bonus.
- **New Order** — pick an enabled service (grouped by category), enter the invite code, choose IP preference (**different IP per signup** or **same IP for all**), speed (**slow / medium / fast**), quantity 1–100 with quick buttons, live summary (unit price, total, wallet balance, ETA, proxy status). Orders are protected by an `idempotency_key`.
- **Live Order screen** — status pill, progress bar, counters (total / done / success / failed / OTP required / pending / charged / refunded / success rate), results table (phone, password, invite, UID/nickname, IP, status, detail, screenshot link, duration, copy buttons), live log, cancel, **Download TXT**.
- **Wallet** — balance, mini summary, payment instructions + admin-uploaded **payment QR code**, deposit request form (UPI / bank / USDT + UTR reference; admin approves or rejects and credits the wallet), deposit history, full transactions ledger.
- **Account** — profile, password change, referral stats + link, redeem gift codes.

### Admin side (role = `admin`)
- **Dashboard** — users, orders total/today, success/failed counts and rate, revenue (net of refunds), wallet liability, pending deposits, active orders, recent orders, per-game performance.
- **Games & Pricing** — add/edit/delete services: name, category, target URL, signup URL, adapter (`browser` generic or `13l` direct API), price for different IP and same IP (per signup, in ₹), invite required, enabled, notes. Built-in services can only be disabled, not deleted.
- **All Orders** — every order across users, live.
- **Users** — search, credit/debit wallet (ledger entry), toggle role, disable/enable (cannot demote/disable yourself).
- **Deposits** — approve (credits wallet, records ledger entry) or reject with reason.
- **Gift Codes** — create codes (amount, max claims, custom or generated code), view claims, delete.
- **Settings** — welcome bonus, referral bonus, minimum deposit, payment instructions and **payment QR code** (upload an image or paste a URL) shown on the Wallet page, registrations open/closed; integrations status (proxy, database backend, 2Captcha); latest transactions.

### Billing & refunds
- Placing an order debits `unit_price × quantity` from the wallet (`order_charge`).
- When the order is finalized, the customer pays only for confirmed accounts: `refund = total − success × unit_price` is credited back automatically (`order_refund`).
- Orders interrupted by a server restart are closed on boot and unconfirmed signups refunded.
- Cancelling stops launching new signups; jobs already running finish (and are billed if successful), the rest are refunded.

### Worker pipeline
- Each signup gets a random 10-digit Indian mobile number (`6–9` first digit) and a random password.
- **Proxy**: residential gateway (ScrapeOps or Decodo — whichever is configured; Decodo wins if both are) with one sticky session per signup (`different`) or one shared session per order (`same`), optional country targeting (default `in`). ScrapeOps uses `residential-proxy.scrapeops.io:8181` with `scrapeops.country=<cc>.sticky_session=<n>.session_timeout=<min>` usernames; Decodo uses `user-…-session-…-sessionduration-…`. Without credentials it runs directly (fine for testing).
- **Adapters**:
  - `13l` — **direct API adapter** for 13l.bet: reverse-engineered signed requests (`MD5` of key-sorted payload), captcha API, local puzzle solving (gradient + luminance NCC over all horizontal shifts), synthesized human pointer track, register, JWT decode for UID/nickname. Retries on slider rejection with a fresh captcha and on "already registered" with a fresh number; falls back to the browser worker on network/captcha trouble. Live-tested: registers in ~1–2 s.
  - `browser` — generic stealth Chromium worker: fills phone/password/confirm/invite fields, handles simple sliders (drag-to-end), hold-and-slide puzzle sliders, optional 2Captcha fallback, clicks register, classifies the outcome (`success`, `otp_required`, `failed`), saves a screenshot to `/shots`. Also used as fallback for `13l`.
- **Queue**: global concurrency (`WORKER_CONCURRENCY`, overridable live from Admin → Settings → *Workers at once*, 1–16), per-order pacing between signups based on speed (slow 16–32 s, medium 7–16 s, fast 2.5–6.5 s), fair slot rotation across orders.
- **Light browser mode** (`BROWSER_LIGHT_MODE`, default on, toggle in Admin → Settings): browser workers skip images (except captcha/slider-like ones), fonts and media so each browser signup transfers far less mobile data.
- **Fast browser mode** (`BROWSER_FAST_MODE`, default on, toggle in Admin → Settings): shorter human-like typing/click/settle delays in the browser worker. Direct API adapters resolve the exit IP in parallel with the registration calls to save a proxy round-trip.

### Built-in demo target
`/demo` is a local fake signup site served by the same app (phone + password + invite `DEMO123` + "Slide to verify" slider) — useful to exercise the whole pipeline end-to-end without external traffic. URL is `https://<your-space>/demo`; the seeded service points at `/demo` and resolves it against the local port.

### Seeded data
- Admin account from `ADMIN_USERNAME` / `ADMIN_PASSWORD` (default `admin` / `admin123` — **change it**).
- Services: **Demo Site (local test)** (browser, ₹1.00 / ₹0.80) plus the 46-site Zenvix-style catalog (`lib/catalog.js`) with its pricing — **13L, 92NOVA, 6E CLUB and MAAN WIN** use the `13l` direct API adapter, the **19 sites of the 92GAME/6CLUB "webapi" family** use the `webapi` direct API adapter (both with automatic browser fallback), the other 23 sites use the generic stealth-browser worker; everything is editable in Admin → Games & Pricing. Admin → Settings → Integrations has a **Test residential proxy** button.
- Settings: ₹10 welcome bonus, ₹5 referral bonus, ₹10 minimum deposit.

---

## Quick start (local)

```bash
npm install
npx playwright install chromium      # skip if you only use the 13l direct adapter
cp .env.example .env                 # then edit ADMIN_PASSWORD etc.
npm start                            # → http://localhost:7860
```

Sign in as the bootstrap admin, disable/adjust seed services or add your own, then register a normal user (or use the admin account directly for testing). A fresh user gets the welcome bonus, which is enough to run demo orders.

Useful scripts:

```bash
npm test                             # API end-to-end smoke test (auth, wallet, demo order + refund, deposits, gifts, admin)
node test/ui-check.mjs               # Playwright UI walkthrough with screenshots
node test/live-13l.mjs 123456        # one live 13l.bet registration through the direct adapter (direct connection)
node test/live-13l-proxy.mjs 123456  # same, but through the configured residential proxy (ScrapeOps/Decodo)
LIVE_13L=1 node test/smoke.mjs       # smoke test + a live 13l order (Windows: set LIVE_13L=1 && node test/smoke.mjs)
```

The smoke test spawns its own server on port `7899` with a throwaway `DATA_DIR`.

---

## Deploy to Hugging Face Spaces

1. Create a new **Docker** Space (blank).
2. Push this folder to the Space repo (the `Dockerfile` is at the root, exposes `7860`, listens on `0.0.0.0`).
3. In **Settings → Variables and secrets**, add secrets:
   - `ADMIN_USERNAME`, `ADMIN_PASSWORD` (required before first boot)
   - `PROXY_ENABLED` (`true` by default; set `false` to run direct while keeping the proxy credentials saved)
   - `PROXYMA_API_KEY` (Proxyma rotating residential, free 500 MB) **or** `SCRAPEOPS_API_KEY` (residential aggregator) **or** `DECODO_USERNAME` + `DECODO_PASSWORD` — or save the provider + keys in **Admin → Settings** (stored in the panel DB, overrides env, no restart)
   - `PROXYMA_HOST` (default `proxy.proxyma.io`, gateway ports `PROXYMA_PORT_START`–`PROXYMA_PORT_END`, default `10000`–`10999`)
   - `SCRAPEOPS_COUNTRY` / `DECODO_COUNTRY` (default `in`), `*_SESSION_MINUTES` (default `10`)
   - `TWOCAPTCHA_API_KEY` (optional)
   - `WORKER_CONCURRENCY` (default `2`), `MAX_QUANTITY` (default `100`)
4. For persistence across rebuilds attach **Persistent Storage** to the Space (mounted at `/data`, which is `DATA_DIR` in the image) **or** configure a remote database: set `DATABASE_URL` (Supabase pooler or Neon connection string) or `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`. Admin → Settings → Integrations shows which database backend is connected. Without one of these the JSON store resets on every rebuild/restart.
5. Rebuild/restart the Space and open `https://<user>-<space>.hf.space`.

> Free CPU Spaces sleep when idle; orders only run while the Space is awake. Browser workers are heavier than the direct `13l` adapter — keep `WORKER_CONCURRENCY` low (2) on free hardware.

### Frontend on Vercel (optional split deployment)

The SPA in `public/` can also be served from Vercel while the backend + worker stay on the Hugging Face Space. `vercel.json` serves `public/` as static files and reverse-proxies `/api/*` and `/shots/*` to the backend Space (`https://ravi35-n8n2.hf.space` at the time of writing; the original `ravi35/signup-panel` Space was paused by HF's automated abuse scanner) (cookies and downloads keep working because the browser only talks to the Vercel domain).

1. Import the GitHub repo at <https://vercel.com/new> (Framework Preset: **Other**, no build command needed — `vercel.json` sets `outputDirectory: "public"`).
2. If your Space URL is different, edit the two `destination` URLs in `vercel.json`.
3. If your Vercel account is connected to the repo, every push deploys the frontend automatically.
4. If the generated deployment URL shows Vercel's login screen, disable **Deployment Protection → Vercel Authentication** in the Vercel project settings (or use the project's production alias such as `https://<project>.vercel.app`).

### Docker locally

```bash
docker build -t signup-panel .
docker run -p 7860:7860 -e ADMIN_PASSWORD=secret -e DECODO_USERNAME=... -e DECODO_PASSWORD=... -v signup-data:/data signup-panel
```

---

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `7860` | HTTP port |
| `DATA_DIR` | `./data` (`/data` in Docker) | `db.json` and `shots/` |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | `admin` / `admin123` | Bootstrap admin created on first boot (only when no admin exists) |
| `WORKER_CONCURRENCY` | `2` | Parallel workers (1–16); an admin-panel setting overrides it live |
| `BROWSER_LIGHT_MODE` | `true` | Block heavy resources (non-captcha images, fonts, media) in browser workers to cut mobile data |
| `BROWSER_FAST_MODE` | `true` | Shorter typing/click/settle delays in browser workers (~35–40% faster browser signups) |
| `BROWSER_CACHE` | `true` | Cache browser-worker assets (JS/CSS/captcha images) on disk and replay them for later signups (any proxy IP) to cut proxy data. `BROWSER_CACHE_TTL_MINUTES` (720), `BROWSER_CACHE_MAX_MB` (400) |
| `MAX_QUANTITY` | `100` | Max quantity per order (1–200) |
| `HEADLESS` | `true` | Browser worker visibility |
| `PROXY_ENABLED` | `true` | Set `false` to bypass proxies and connect directly without deleting credentials |
| `PROXY_PROVIDER` | `auto` | `auto` (Decodo > Proxyma > ScrapeOps > free list), `proxyma`, `decodo`, `scrapeops`, `list` (free public datacenter proxies), `hybrid` (free datacenter IP first → paid residential fallback) or `none`. Can be overridden live in Admin → Settings |
| `PROXYMA_API_KEY` | — | Proxyma API key (cabinet → Profile → API key). Credentials + gateway port are fetched once from `api.proxyma.io` and each signup gets its own port (10000–10999) / rotating residential IP. `PROXYMA_HOST`, `PROXYMA_PORT_START`, `PROXYMA_PORT_END` override the gateway |
| `PROXYMA_COUNTRY` | `IN` | Exit country for Proxyma: `IN` = India-only proxy list (`india-in`, auto-created on the package if missing — Indian residential ISPs; worldwide exits often get Cloudflare 403 from these sites), `ANY` = default worldwide API_TOOLS pool. Also selectable in Admin → Settings (`proxyma_country`). `PROXYMA_LIST_NAME` overrides the list name |
| `FREE_PROXY_LIST_URL` | built-in public lists | Comma/space separated list URLs (`ip:port` or `http://ip:port` lines) for the free datacenter pool |
| `FREE_PROXY_LIST` | — | Inline `ip:port,ip:port` list |
| `FREE_PROXY_COUNTRY` | empty (any) | Two-letter country filter for the free pool (e.g. `IN`) |
| `FREE_PROXY_POOL_SIZE` / `FREE_PROXY_MAX_CHECK` | `10` / `120` | Working proxies kept in the pool / candidates health-checked per refresh |
| `FREE_PROXY_TIMEOUT_MS` / `FREE_PROXY_REFRESH_MINUTES` | `4000` / `10` | Per-proxy health-check timeout / pool refresh interval |
| `SCRAPEOPS_API_KEY` | — | ScrapeOps residential proxy aggregator (password of proxy `residential-proxy.scrapeops.io:8181`) |
| `SCRAPEOPS_COUNTRY` / `SCRAPEOPS_SESSION_MINUTES` | `in` / `10` | ScrapeOps geotargeting + sticky session timeout |
| `DECODO_HOST` / `DECODO_PORT` | `gate.decodo.com` / `7000` | Residential gateway |
| `DECODO_USERNAME` / `DECODO_PASSWORD` | — | Empty = direct connections |
| `DECODO_COUNTRY` | `in` | Sticky exit country (empty = any) |
| `DECODO_SESSION_MINUTES` | `10` | Sticky session duration |
| `TWOCAPTCHA_API_KEY` | — | Optional captcha fallback for the browser worker |
| `DATABASE_URL` | — | Postgres URI (Supabase pooler or Neon), e.g. `postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:6543/postgres?sslmode=require` — persists the whole panel DB in `panel_store` (table auto-created). Supabase's direct `db.<ref>.supabase.co` host is IPv6-only, so from Docker/HF use the **Connection pooling** URI. Aliases: `SUPABASE_DB_URL`, `NEON_DATABASE_URL`, `POSTGRES_URL` |
| `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` | — | Alternative to `DATABASE_URL`: store the DB via Supabase REST (PostgREST). Create table `panel_store (id text primary key, data jsonb not null, updated_at timestamptz default now())` first |
| `DB_TABLE` | `panel_store` | Table name for either remote backend |

Decodo username format built by `lib/proxy.js`: `user-<user>-country-<cc>-session-<id>-sessionduration-<min>` (country/session parts omitted when unset).

### Browser worker tuning (per-site form handling)

The generic stealth-browser worker covers every site without a direct API adapter and handles the common Indian gaming/lottery SPA kits (uni-app, Vant, NutUI, uView/ui-input shells):

- **Entry discovery:** finds `Register`/`Sign up`/`Join` leaves, `Login Register` composites, and mobile bottom-nav `Account`/`Profile` tabs; then clicks login-modal `Register` tabs or `Phone signup` guide buttons when the form is behind them.
- **Form filling:** stable field handles (`data-sp-field`) so re-rendered/reordered inputs are still filled; label detection for custom UI kits (e.g. placeholders like "Optional" whose real label is "Invite Code"); fake-password `type=text` fields; OTP/SMS-code fields left empty → `otp_required`. OTP-required results count as confirmed signups for billing and order status (the customer is charged and the order shows completed); only failed/cancelled units are refunded.
- **Agreements:** ticks native and custom terms checkboxes (uni-label, Vant, NutUI, ui-checkbox) and verifies the box really became checked; unrelated options (e.g. "Set as account") are left alone.
- **Outcome detection:** ignores static helper tips that were already on the form before submit (compared against a pre-submit snapshot), recognises success modals ("Congratulations on successful registration", newer encrypted APIs), maps opaque hex API message keys to `Site rejected registration (code N)`, and classifies OTP prompts as `otp_required`.
- **Bad exit IPs:** Cloudflare "Sorry, you have been blocked" / JS challenge pages and site/API network errors (`Network error, please refresh`, `Verification failed, please try again`, `currency is unavailable`, `ERR_HTTP_RESPONSE_CODE_FAILURE`, webapi `register rejected: HTTP 403`) are treated as proxy failures: Proxyma retries fresh exit IPs (re-fetching gateway credentials on HTTP 407), then falls back to direct. Proxyma's default exit country is **India (`IN`)** — the India-only list (`india-in`) gives Indian residential IPs which the Indian sites (DMWIN, 55 CLUB, …) accept; their Cloudflare WAF blocks most non-Indian exits with 403.
- **Network usage:** each browser signup logs `network: ~N KB in M response(s)`; light mode drops non-captcha images/fonts/media, and the asset cache (400 MB disk, 64 MB RAM) replays JS/CSS/captcha images locally so repeat signups only transfer the HTML + API calls.

Found invite codes (promo codes from each site's own share links): 13L family `123456`, 6 CLUB `21777696585`, DMFIRST `64127139661`, LOTTERY 7 `42585834087`, DMWIN `112413457515`, DAMAN GAME `7461510735802`, TASHAN WIN `34814100056`, YAARWIN `38413423602`, YAAY WIN `32284100034`. Other sites need an invite code valid on that site's currency/database (a wrong code returns `Invitor Not Existed` or `Site rejected registration (code 1126)` → automatic refund).

---

## Project layout

```
server.js                  Express app: auth, user, admin APIs, static, SPA
lib/
  config.js                env parsing
  store.js                 JSON DB load/save/migration, seeds, settings
  catalog.js               Zenvix-style 46-site service catalog (prices in paise)
  password.js              scrypt hashing, ids, codes
  auth.js                  cookie sessions, requireAuth/requireAdmin
  wallet.js                adjustBalance + transactions ledger
  queue.js                 order queue, billing/refunds, recover on boot
  proxy.js                 residential proxy builder/summary (Proxyma / ScrapeOps / Decodo / free list)
  proxyPool.js             free datacenter proxy pool: fetch lists, health-check, rotate, refill
  dbBackend.js             optional remote DB persistence (Supabase/Neon/Postgres via pg, or Supabase REST)
  human.js                 random phone/password/hex, sleep/rand helpers
  stealth.js               stealth Chromium context/init script
  captcha.js               puzzle solver (NCC gradient+luminance), simple slider, 2Captcha
  browser.js               shared Chromium instance
  signupWorker.js          generic browser worker
  adapters/thirteenl.js    13l.bet direct API adapter (13L platform: 4 sites)
  adapters/webapi.js       92GAME/6CLUB webapi direct API adapter (19 sites)
  demo.js                  /demo fake signup target
  db.json                  (runtime) users, sessions, games, orders, deposits, gift_codes, transactions, settings
public/                    SPA (index.html, styles.css, app.js)
test/                      smoke, ui-check, live-13l + reverse-engineering probes
```

---

## API overview

Public: `GET /api/health`, `GET /api/config`, `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`.

User (cookie session): `GET /api/auth/me`, `POST /api/auth/password`, `GET /api/games`, `POST /api/orders`, `GET /api/orders`, `GET /api/orders/:id`, `POST /api/orders/:id/cancel`, `GET /api/orders/:id/download`, `GET /api/wallet`, `POST /api/wallet/deposit`, `GET /api/referrals`, `POST /api/gift/redeem`.

Admin: `GET /api/admin/stats`, `GET|POST /api/admin/games`, `PUT|DELETE /api/admin/games/:id`, `GET /api/admin/users`, `POST /api/admin/users/:id/credit|role|toggle`, `GET /api/admin/deposits`, `POST /api/admin/deposits/:id/approve|reject`, `GET|POST /api/admin/gift-codes`, `DELETE /api/admin/gift-codes/:id`, `GET /api/admin/transactions`, `GET|PUT /api/admin/settings`, `POST /api/admin/proxy/test` (fetches `api.ipify.org` through a fresh sticky residential session and returns the exit IP or the proxy error).

Money is stored in **paise** (integers). `orders?all=1` returns every order for admins and stays scoped to the caller otherwise.

---

## Adding a new service

- **Generic site**: Admin → Games & Pricing → Add service, set URL, optional direct signup URL, adapter `browser`, prices, invite requirement, notes. The worker fills common phone/password/confirm/invite inputs (English + Persian labels), tries sliders/puzzle captchas, submits, and classifies the result from page text/URL.
- **Direct API site**: mirror `lib/adapters/thirteenl.js` (request signing, captcha fetch + `computePuzzleShift`, register call, JWT/JSON parse), register it in `lib/queue.js` (`runAdapterForOrder`) and add the adapter id to the admin game form/server validation. Direct adapters are 10–20× faster and far more reliable than browser automation.

## Site automation coverage (46-site catalog)

Probed 2026-12-25 by opening every site and checking which API platform it runs on:

- **13L-platform — direct API adapter, verified live (4):** 13L, 92NOVA, 6E CLUB, MAAN WIN. Same signed `/api/Home/Captcha` + `/api/Home/Register` + local "Hold and slide" solver (`lib/adapters/thirteenl.js`); the adapter auto-detects `+91` vs `+92` numbering.
- **92GAME / 6CLUB "webapi" platform — direct `webapi` API adapter (19):** 92 GAME, 6 CLUB, 91 CLUB, BDG WIN, BHARAT CLUB, DAMAN GAME, DMFIRST, DMPLAY, DMWIN, GOA GAMES, IN999, JAI CLUB, KHEL VI, LOTTERY 7, OKWIN, RAXI WIN, SHREE WIN, TP PLAY, VEER GAME. Flow: signed `RegisterState` → `Captcha` (same "Hold and slide" puzzle solved locally) → signed `Register` (username, pwd, invitecode, captchaId, track). Verified end-to-end on 16 sites up to the inviter check (`Invitor Not Existed` for the dummy code `123456` — i.e. signature + captcha/track accepted; a valid invite code completes it). BHARAT CLUB, DAMAN GAME and DMWIN often answer HTTP 403 to the API host and fall back to the browser worker automatically. 92 GAME needs the `+92` phone prefix; the rest use `+91` (adapter auto-switches on "Phone number is wrong").
- **Other / unknown — generic browser worker (23):** 66 LOTTERY, 555S, 999D, BG678, Cokipl, EIPL, F777 Taurus, Lko ipl, MULLU WIN, PANDASORTE, T20 FUN (different platforms — not the 13L or webapi APIs) plus 10 sites that answered HTTP 403 (bot-protection) to automated probes (55 CLUB, 82 LOTTERY, BDG GAME, BIGMUMBAI, BOUNTY GAME, JALWA GAME, SIKKIM, TASHAN WIN, YAARWIN, YAAY WIN) and 2 whose catalog domain no longer resolves (KWG GAME, TITAN).

## Known limitations

- Generic browser worker is heuristic: sites with unusual forms, OTP screens (classified `otp_required`, not billed and refunded automatically), or aggressive bot checks may need a dedicated per-site adapter.
- No real email/SMS OTP handling yet.
- Deposits are manual (UPI/bank/USDT + UTR, admin approves); no payment gateway.
- JSON store is single-process (fine for one Space instance); attach persistent storage to survive rebuilds.
- 13L's invitation code must be valid for the account to be useful; any code accepted by the API is passed through.
- ScrapeOps returns HTTP 403 with `To use the ScrapeOps Proxy you must confirm your email address…` until the account's email is confirmed; the queue falls back to a direct connection for that job (and Admin → Settings → Integrations → **Test residential proxy** shows the exact error body).
