# Coinbase Onramp Integration

The "Fund Node via Coinbase" feature lets operators buy bitcoin directly into their node's on-chain wallet.

**Historical note:** An earlier design for this doc described an OAuth2 flow with buy + send. That approach was abandoned. The shipped integration uses Coinbase Onramp with a server-signed session token.

## Why a Cloudflare Worker?

Coinbase Onramp requires a **server-side session token** (Secure Initialization is enabled on the CDP project). CDP credentials (private key) cannot live in the public repo or on user nodes — a **Cloudflare Worker** holds them securely and mints session tokens on demand. All member installs share the same Worker.

## Flow

```
Fund Node button (browser), first click
  → POST /api/coinbase/onramp-session (API container)
    → a new on-chain address from LND
    → src/api/coinbase-onramp.ts
      → POST https://bitcorn-onramp.ethancail.workers.dev  (Cloudflare Worker)
        → signs ES256 JWT with CDP private key
        → POST https://api.developer.coinbase.com/onramp/v1/token
          { addresses: [{ address, blockchains: ["bitcoin"] }], assets: ["BTC"] }
        → returns { sessionToken }
    → builds https://pay.coinbase.com/buy/select-asset?appId=...&sessionToken=...&defaultNetwork=bitcoin&defaultAsset=BTC
    → returns { url, wallet_address }
  → the page shows wallet_address and a "Continue to Coinbase" link (the second click)
```

Every call makes a new address, failed ones included. Do not switch it to LND's "unused" address type to save them: that returns the last address handed out that nobody has paid, which on the treasury can be a member's subscription deposit address.

### Buying USDC or ETH on Base

```
Add USDC on the Stablecoin page (browser)
  → POST /api/stablecoin/onramp-session { asset } (API container)
    → reads the linked wallet from member_base_wallet
    → POST /base/onramp-session { address, asset } (Worker, full scope)
      → POST https://api.developer.coinbase.com/onramp/v1/token
        { addresses: [{ address, blockchains: ["base"] }], assets: [asset] }
    → returns { url, wallet_address, asset }
  → the page shows wallet_address, then links to url in a new tab
```

### When Coinbase can't be opened

Both routes answer `{ error, detail }`, and `detail` is the sentence the page shows. Only a passing problem says to try again. The node logs the Worker's status and code (and Coinbase's status), never the address or the token. One map decides: `onrampFailureFor` in `app/api/src/api/coinbase-onramp.ts`.

| The node answers | When | Passing? |
|---|---|---|
| 502 `onramp_unavailable` | Worker `coinbase_unavailable` (Coinbase timed out, was unreachable, 5xx or 429); any other Worker 5xx, 429 or 408; the Worker unreachable; no answer in 35 s; no membership token because the treasury didn't answer | yes |
| 503 `wallet_unavailable` | Bitcoin only: LND gave no address | yes |
| 502 `onramp_refused` | Worker `coinbase_refused`: Coinbase answered another 4xx (a revoked key, a project not enabled, a body it won't take) | no |
| 503 `onramp_not_set_up` | Worker `cdp_key_unusable` or `service_unconfigured`; a Worker without the route (404); a Worker that won't take our request (400) | no |
| 503 `membership_token_missing` | The Worker's gate answered 401, and the treasury refused this node a token or has no URL | no |
| 403 `membership_required` | The Worker's gate answered 403 `scope_insufficient` | no |
| 503 `coinbase_not_configured` | `COINBASE_APP_ID` or `COINBASE_WORKER_URL` is unset on the node | no |

Each limit outlasts the one inside it: Worker → Coinbase 10 s; node → treasury for a token 10 s; the node's whole wait 35 s; the page 45 s.

**Nodes and the Worker update separately, in either order.** A Worker from before these codes answers its two Coinbase failures in plain text (502, 500); the node reads those as passing. A node from before them doesn't read the new codes, so it shows what it always showed for a failure.

## Cloudflare Worker

- Source: `cloudflare-worker/src/index.ts`
- Deployed at: `https://bitcorn-onramp.ethancail.workers.dev`

### Endpoints

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/` | Coinbase Onramp, bitcoin only — accepts `{ address }` → returns `{ sessionToken }`. 400 `invalid_json` / `invalid_address`; 502 `coinbase_unavailable` (timed out after 10 s, unreachable, 5xx or 429) or `coinbase_refused` (any other 4xx), with `upstream_status` when Coinbase answered; 503 `cdp_key_unusable` |
| GET | `/prices` | Live commodity futures prices (gold, corn, soybeans, wheat), cached 10 min in KV |
| GET | `/prices/corn-history` | Historical monthly corn PRICE RECEIVED from USDA NASS (2014+), cached 24h in KV |
| GET | `/fees` | Public (no token): projected mempool blocks from mempool.space's fixed path `/api/v1/fees/mempool-blocks`, as `{ fetched_at, blocks }` (`fetched_at` is the original fetch's ISO time). Cached 5 min in KV; last-good kept 30 min. `X-Fee-Source`: `live` / `cache` / `fallback` / `none` (`none` body: `{ fetched_at: null, blocks: null }`). Valid = an array, possibly empty, whose used blocks (indexes 0, 2, 5, or the last present) carry a finite positive `medianFee`; an invalid response never overwrites last-good. The upstream fetch times out after 4 s. A failed, timed-out or invalid fetch sets a 5-min backoff key, so mempool.space is fetched at most once per window even while it is down. Read by the API's `GET /api/fee-estimates` |
| GET | `/recommended-peers` | Curated external peer list |
| GET | `/treasury-info` | Treasury node connection info (member auto-connect) |
| GET | `/app-release` | Public (no token): the newest BitCorn Lightning release, `{ version }`, read from `main`'s `bitcorn-lightning-node/umbrel-app.yml` at most once per 30 min and reported only after it has been on `main` for 2 hours; `null` when unknown. Read by every node's API for the update notice (`docs/API.md` § App release) |
| GET | `/valuation/current` | Latest composite Z-score + zone |
| GET | `/valuation/history` | Daily composite history series |
| GET | `/valuation/inputs` | Per-input snapshot map |
| POST | `/valuation/manual` | Treasury-signed manual metric entries (HMAC); body `{ submitted_at, date, values?, delete? }`, upserted per date. No `date` → 400 `date_required` |
| POST | `/valuation/refresh` | Manually trigger the valuation engine cron (HMAC) |

> **The `/valuation/*` routes are no longer called by nodes on the powerlaw-dca release or later.** Auto-Buy now decides on each node from a fixed power-law model and a Coinbase spot price (`app/api/src/autoBuy/powerLaw.ts`). The Worker side (these routes, the valuation cron, the HMAC secret and the KV keys) stays live for nodes that have not updated, until a removal date is ruled.
| GET | `/daybreak/edition` | Daybreak member read — subscriber-base (any subscriber token): current edition + held-over status. Worker-owned fields rebuilt by allowlist (reason codes, never detail); an available Z carries the `bands` stamped at intake from KV key `daybreak_powerlaw_bands_v1` (table + classification, or unavailable with a reason; never read at request time — shape in `docs/API.md` § Daybreak; the key is seeded by the operator, not by code); a store or KV failure is 503 `daybreak_read_failed`. No cache |
| POST | `/daybreak/draft` | Daybreak drafting-agent write (Radar) — **bearer secret** `DAYBREAK_DRAFT_SECRET` in `Authorization: Bearer`, compared in constant time and checked BEFORE the body is read; not JWT-gated, not HMAC. Body `{ date, sections }`, capped at 32 KiB. Writes ONLY `daybreak:<date>:draft`, via intake, and only when `date` is the next due date (the earliest due date whose 6:00 AM Central is strictly after now). Sections are validated against the section-key contract and rejected otherwise. Intake fetches the corn and Bitcoin closes from Yahoo through `src/daybreak/yahooCloses.ts` (see § Price Sources) and computes the Z from them. When it cannot, the Z is unavailable with one of intake's reason codes: `params_unavailable` if the power-law params are unseeded, `fetch_failed` for any Yahoo failure (429 included), or `future_dated_close` / `stale_close` / `computation_failed` (listed in `docs/API.md` § Daybreak). Codes only: 200 `{ date, z: { status, reason? } }`; 503 `daybreak_draft_not_configured`; 401 `missing_bearer` / `invalid_bearer`; 413 `body_too_large`; 400 `invalid_json` / `invalid_body` / `invalid_date` / `invalid_sections` / `unknown_section` / `invalid_section` / `invalid_link` (the last four and `invalid_body` may carry `field`); 422 `not_next_due_date`; 503 `daybreak_draft_write_failed` |
| GET | `/daybreak/editor` | Daybreak CMS read — **bearer secret** `DAYBREAK_EDITOR_SECRET` in `Authorization: Bearer` (constant time; not JWT-gated, not HMAC; `DAYBREAK_DRAFT_SECRET` and member JWTs are refused), checked before any KV read. Called only by the treasury API's proxy. Takes no date: returns both editable editions, `{ next, recent }` — `next` is N, the next due date (the earliest due date whose 6:00 AM Central is strictly after now), and `recent` is P, the most recent due date (the latest at or before now), published or not. Each is `{ date, published, content }` with the working copy, else the draft, its Worker-owned block rebuilt by the member read's allowlist (`sanitizeEditionContent`); or `{ date, published, code: "no_draft" }`. `published` is yes/no, never a time. Codes only: 503 `daybreak_editor_not_configured`; 401 `missing_bearer` / `invalid_bearer`; 503 `daybreak_editor_failed` |
| POST | `/daybreak/editor/save` | Daybreak CMS save — same bearer, checked BEFORE the body is read. Body `{ date, sections }`, capped at 32 KiB; `date` must be N or P. Sections are validated against the section-key contract before anything is written (a supplied `workerOwned` is rejected, not discarded). With no draft for the date, the save first creates it through intake with the same sections (Yahoo closes, Worker-stamped Z — so a no-draft save for P can store an unavailable Z with `future_dated_close`), then writes `daybreak:<date>:working` via `saveWorking`. An available Z (working's, else the draft's) is kept frozen; when the Z it would copy is unavailable, the save fetches the closes again and recomputes it through intake's own computation — bands included, the draft key untouched — and a failed re-fetch stores unavailable with the new reason. No author or caller detail is stored. Codes only: 200 `{ date, z: { status, reason? } }` (the working key's Z after the save); 503 `daybreak_editor_not_configured`; 401 `missing_bearer` / `invalid_bearer`; 413 `body_too_large`; 400 `invalid_json` / `invalid_body` / `invalid_date` / `invalid_sections` / `unknown_section` / `invalid_section` / `invalid_link` (the last four and `invalid_body` may carry `field`); 422 `not_editable_date`; 503 `daybreak_editor_failed` |
| POST | `/daybreak/editor/publish` | Daybreak CMS publish — same bearer, checked BEFORE the body is read. Body `{ date }`, capped at 32 KiB; `date` must be N or P. `publishEdition`: copies working, else draft, to `daybreak:<date>:published`, overwriting any earlier publish with no mark, time or author. Codes only: 200 `{ date }`; 503 `daybreak_editor_not_configured`; 401 `missing_bearer` / `invalid_bearer`; 413 `body_too_large`; 400 `invalid_json` / `invalid_body` (+ `field`) / `invalid_date`; 422 `not_editable_date`; 409 `nothing_to_publish`; 503 `daybreak_editor_failed` |
| POST | `/base/onramp-session` | Stablecoin rail — **full-scope**: Coinbase Onramp for the linked wallet. Accepts `{ address, asset }`, `address` a 0x address and `asset` `USDC` or `ETH`, and asks Coinbase for that one asset on `base` only → `{ sessionToken }`. 400 `invalid_json` / `invalid_address` / `invalid_asset`; the same 502 and 503 codes as `POST /`. A separate path from `POST /`, which sells bitcoin only |
| GET | `/base/contract-info` | Stablecoin rail — public: SettlementRouter address + live state |
| POST | `/base/contract-state` | Stablecoin rail — **full-scope**: allowlisted ABI read wrapper |
| GET | `/base/balance` | Stablecoin rail — **full-scope**: convenience ERC-20 `balanceOf` |
| POST | `/base/events` | Stablecoin rail — **full-scope**: allowlisted `eth_getLogs` wrapper. Each log has `block_timestamp`, when its block was made in Unix seconds, from the same answer (its `blockTimestamp`), so it costs no request; `null` when the provider leaves that out |

### Secrets (stored in Cloudflare, never in git)

- `CDP_KEY_NAME`
- `CDP_PRIVATE_KEY` — SEC1 format (`-----BEGIN EC PRIVATE KEY-----`); Worker converts to PKCS#8 for the Web Crypto API via `sec1ToPkcs8Pem()`. An **ECDSA** key only: see § Rotating the CDP key
- `USDA_NASS_KEY`
- `DAYBREAK_DRAFT_SECRET` — bearer secret for `POST /daybreak/draft`, held by Radar (the Daybreak drafting agent) in Hyperagent locked to this Worker's host. **Worker-only:** it is never on a member node, and no app, compose or `.env` configuration carries it. Set with `npx --no-install wrangler secret put DAYBREAK_DRAFT_SECRET` in `cloudflare-worker`, after `npm ci` there; unset → the route returns 503 `daybreak_draft_not_configured`
- `DAYBREAK_EDITOR_SECRET` — bearer secret for the three CMS editor routes (`GET /daybreak/editor`, `POST /daybreak/editor/save`, `POST /daybreak/editor/publish`). The SAME value is held server-side by the **treasury** API, which proxies Kevin's editor to these routes; it never reaches the browser and is never handed to a member node. Distinct from `DAYBREAK_DRAFT_SECRET`: neither opens the other's routes. Set with `npx --no-install wrangler secret put DAYBREAK_EDITOR_SECRET` in `cloudflare-worker`, after `npm ci` there; unset → each editor route returns 503 `daybreak_editor_not_configured`

### Price Sources

| Commodity | API | Key | Notes |
|-----------|-----|-----|-------|
| Bitcoin | Coinbase Spot (client-side, not via Worker) | No | Spot price |
| Gold | TradingView futures scanner (`COMEX:GC1!`) | No | ~10-min-delayed front-month futures |
| Corn, Soybeans, Wheat | TradingView futures scanner (`CBOT:ZC1!`/`ZS1!`/`ZW1!`) | No | ~10-min-delayed front-month futures |
| Corn (historical only) | USDA NASS QuickStats via `/prices/corn-history` | `USDA_NASS_KEY` | Monthly PRICE RECEIVED, 2014+ |
| Corn + Bitcoin, Daybreak Z only | Yahoo Finance v8 chart (`ZC=F`, `BTC-USD`), `range=5d&interval=1d`, via `src/daybreak/yahooCloses.ts` | No | Fetched once per symbol at draft intake (`POST /daybreak/draft`); no cache, and every failure fails closed. **Only the latest FINISHED daily close is used.** Bitcoin: the last bar dated BEFORE the clock's UTC date, so neither the in-progress bar nor a future-dated one is ever returned. Corn: the day's bar once 1:20 PM Central has passed on its date (CBOT's close, hardcoded). Corn arrives in cents (`USX`) and is divided by 100; a currency other than `USX`/`USD` fails closed. Not the Market Snapshot tile, which still reads `CBOT:ZC1!`. |

The live `/prices` surface is the TradingView **futures scanner** (`scanner.tradingview.com/futures/scan`) — an undocumented public endpoint with no API key, no SLA, and no versioning. Prices are front-month continuous futures contracts (not spot), delayed ~10 minutes upstream. KV namespace `PRICES_CACHE` caches the live response for 10 minutes (matched to the upstream delay) plus a 24-hour last-known-good fallback; corn history is cached 24 hours. See `cloudflare-worker/src/handlers/prices.ts` for the operational-risk notes.

## Environment Variables

Required in the API container (`docker-compose.yml`):

- `COINBASE_APP_ID` — Coinbase Developer Platform Project ID. **Not a secret** — embedded in the Onramp URL visible to users. If unset, both onramp routes return 503 `coinbase_not_configured`.
- `COINBASE_WORKER_URL` — URL of the Cloudflare Worker (e.g. `https://bitcorn-onramp.ethancail.workers.dev`). If unset, returns 503.
- `DAYBREAK_EDITOR_SECRET` — **treasury only.** The bearer secret the treasury API's three proxies (`GET /api/daybreak/editor`, `POST /api/daybreak/editor/save`, `POST /api/daybreak/editor/publish`) send to the Worker's `/daybreak/editor*` routes, at `COINBASE_WORKER_URL`; the SAME value as the Worker's `DAYBREAK_EDITOR_SECRET` above. **Sensitive** — never commit. Set in the treasury's `bitcorn-lightning-node/.env` as shown below (`openssl rand -hex 32`, then `npx --no-install wrangler secret put DAYBREAK_EDITOR_SECRET` with the same value, then restart the app). The compose line ships empty to every node; it is never set on a member node. If unset, each proxy returns 503 `editor_not_configured`.

### Setting the operator secret (Umbrel install)

On Umbrel, the deployed docker-compose.yml lives at `~/umbrel/app-data/bitcorn-lightning-node/docker-compose.yml`. Put operator secrets in a sibling `.env` file — Docker Compose auto-reads it, and `.env` is gitignored:

```bash
# 1. Generate the secret
openssl rand -hex 32   # copy the output

# 2. Put it on the Umbrel node
sudo nano /home/umbrel/umbrel/app-data/bitcorn-lightning-node/.env
# Add a line:  DAYBREAK_EDITOR_SECRET=<hex from step 1>   (treasury only)
# Save and exit.

# 3. Put the SAME value on the Worker
cd cloudflare-worker
npm ci
npx --no-install wrangler secret put DAYBREAK_EDITOR_SECRET
# paste the hex, Ctrl-D (it applies at once; no deploy needed)

# 4. Restart the app so the api container picks up the new env
sudo umbreld client apps.restart.mutate --appId bitcorn-lightning-node
```

After restart, the treasury's Daybreak Editor page can load. (Until powerlaw-dca this section set `VALUATION_SUBMIT_HMAC` for the treasury's manual valuation inputs; the node no longer reads it.)

## Redeploying the Worker

```bash
cd cloudflare-worker
npm ci
npm run deploy          # redeploy code changes: a clean checkout of main only (docs/RELEASE.md)

# Update secrets (paste value, then Ctrl-D):
npx --no-install wrangler secret put CDP_KEY_NAME
npx --no-install wrangler secret put CDP_PRIVATE_KEY
npx --no-install wrangler secret put USDA_NASS_KEY

# Live Worker logs:
npx --no-install wrangler tail
```

**Secret format:** paste the raw key name / raw PEM from the CDP JSON file — do **not** wrap in quotes.

### Rotating the CDP key

1. In the CDP portal, create a **Secret API key**. Under **Advanced Settings**, change the signature algorithm to **ECDSA**. The portal's default is Ed25519, which the Worker can't use.
2. Check the key's file: `privateKey` starts with `-----BEGIN EC PRIVATE KEY-----`. A bare base64 string is an Ed25519 key; go back to step 1.
3. Set `CDP_KEY_NAME` and `CDP_PRIVATE_KEY` as above. Both, since the name changes with the key.
4. Open a Coinbase page from the app (Fund Node, then Continue to Coinbase) and close it without buying. That costs nothing.
5. Delete the old key in the portal only after step 4 worked.

If step 4 fails, `wrangler tail` says why. `CDP key unusable` is the wrong key type or a bad paste (the Worker answers 503 `cdp_key_unusable`). `Coinbase token API error: 401` is a name and key that don't match, or a deleted key (502 `coinbase_refused`).

## Clearing the Price Cache

After changing API keys or forcing a refresh:

```bash
cd cloudflare-worker && npm ci
npx --no-install wrangler kv key delete commodity_prices --namespace-id=62c68c41830141cc8b0b6e7cdb193461
```

The next read then fetches live. A second key, `commodity_prices_fallback`, keeps the last good prices for 24 hours and is served only when that live fetch fails. To stop those being served as well, delete it with the same command.

## UI Integration

Every buy button takes two clicks, in `app/web/src/onramp/`. The first asks the node for a session. The second is a real link the member clicks, because a `window.open` after a wait is outside the click, and a browser may block it silently. In between, the page shows the address Coinbase will deliver to.

- `BuyBitcoin.tsx`: "Fund Node" and "Buy Bitcoin" on both dashboards, the sidebar, Top Up and the Membership panel.
- `stablecoin/components/BuyOnBase.tsx`: "Add USDC" on the Stablecoin page, whose button is the first click. It is keyed on the linked wallet, so replacing the wallet drops a page made for the old one. A send refused for too little USDC links to it. The page sells no ETH (R-106: members pay in USDC only), though the route still accepts it.
- `onrampSession.ts` holds what they share: one request at a time, the 45 s limit, and expiry 4.5 minutes after the request, checked against the clock on the second click and on return to the page.
- `onrampError.ts` words a failure. It shows the node's `detail`, says "couldn't reach your node" only when the node didn't answer, and never shows a code.

## Price Ticker (Worker `/prices`)

`PriceTickerStrip` in `app/web/src/components/CommodityPricesPanel.tsx` renders a 5-ticker strip (BTC, Gold, Corn, Soy, Wheat) below the Power Law chart on the Charts page. BTC comes from Coinbase Spot (client-side); commodities come from `api.getCommodityPrices()` with 10-minute refresh, matching the Worker's cache. `/api/commodity-prices` (in `app/api/src/index.ts`) proxies `GET` requests to the Worker's `/prices` endpoint. Returns 503 if `COINBASE_WORKER_URL` is unset (`commodity_prices_not_configured`) or the Worker can't be reached, and 502 if the Worker answers with an error (both `commodity_prices_unavailable`).

## Known Upstream Quirks

- **TradingView free widgets** restrict futures symbols; ETF symbols show fund share prices, not spot prices (e.g. GLD ~$475 vs gold spot ~$5,165)
- **Frankfurter API** does NOT support XAU — only fiat
- **metals.dev** has 25 req/month free — too tight even with 24h caching
- **PAXG on Coinbase** trades at premium over gold spot — not a substitute
- **Yahoo chart daily bars** (Daybreak's closes; captures of 2026-09-28/29 in `cloudflare-worker/tests/daybreak/fixtures/yahoo/README.md`):
  - **Timestamps are local midnights.** Corn bars are stamped at New York midnight and Bitcoin bars at UTC midnight. A bar's date is its timestamp's UTC date; through Central time, both land on the day before.
  - **The last bar is usually in progress.** Bitcoin's current UTC day is always the last bar. Corn's reported trading period is a whole-day envelope, not CBOT's session.
  - **The finished corn bar changes value later.** After the day-session close it holds the last trade, and it is later replaced by CME's settlement.
  - **Yahoo returns 429** to this repo's own network, and has not been tried from Cloudflare.
