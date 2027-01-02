# API Reference

Base URL is the API container (see `docker-compose.yml`). All responses are JSON unless noted. CORS: a request with **no** `Origin` header (server-to-server, CLI) gets `Access-Control-Allow-Origin: *`; a browser `Origin` is echoed back only when its hostname is the one the request itself was sent to (the `Host` header; ports are not compared), so only this node's own page reads a reply, and that hostname is an IP literal in a private range (IPv4 `10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `127/8`; IPv6 `::1`, `fc00::/7`), exactly `localhost`, or ends in `.local` — every other origin, including another device on the same network, public names that merely start like a private address (`10.attacker.example`) and unparseable ones, gets no `Access-Control-Allow-Origin`. Every response carries `X-Content-Type-Options: nosniff`, and every one past the public-name check `Vary: Origin`. Configured methods are `GET`, `POST`, `PATCH`, `DELETE`, `OPTIONS`; allowed request headers are `Content-Type` and `x-bitcorn-confirm` (see Per-Action Confirmation below).

A `limit`, `offset`, `before_block` or `before_log_index` in the address that isn't a whole number counts as not sent: the route answers with its default (`utils/query-number.ts`).

## Access Rules

- **Public:** No role check
- **Member:** Requires `membership_status === "active_member"`
- **Treasury:** Requires `node_role === "treasury"`; returns 403 otherwise
- **Node-local (stablecoin; members and the treasury):** identity is the local node's own pubkey; gated by local-network CORS — no role check, no bearer token

Role is derived from identity + treasury channel state — not bearer tokens.

### Requests by a public name

Port 3101 has no caller authentication; the LAN and tailnet are the login. So a request that arrives **by a public name** reaches only the three routes a member's node calls on the treasury:

- `POST /api/subscription/token`
- `GET /api/subscription/status`
- `GET /api/subscription/payments`

Everything else by a public name — reads, writes, `OPTIONS`, `/health` — is refused with **421 `{ "error": "host_not_served" }`**, before CORS and dispatch, with no `Access-Control-Allow-Origin`. The method and the path (before `?`) are compared exactly. The rule is the same on every node, member nodes included.

- **Private:** the `Host` hostname (port ignored) is an IP literal, exactly `localhost`, or ends in `.local`; or there is no `Host`. Everything answers as the rest of this file says.
- **Public:** any other `Host`, or any request carrying `CF-Connecting-IP` or `CF-Ray`, whatever its `Host`. That covers the treasury's tunnel hostname, a `trycloudflare.com` name, a Tailscale MagicDNS name (`*.ts.net`), a LAN DNS name such as `umbrel.lan`, a container name, and a web page whose DNS name was rebound to the node.

The list is `PUBLIC_NAME_ROUTES` in `app/api/src/index.ts`, and it is the source of truth; the Cloudflare rule on the treasury's hostname mirrors its paths ([operator-runbook.md](operator-runbook.md), step 5). To add a route: [RELEASE.md § A new member-facing route](RELEASE.md#a-new-member-facing-route-goes-in-two-lists).

## Public Endpoints

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/health` | Liveness and DB check |
| POST | `/lnd/sync` | Trigger full LND sync. One round runs at a time: if one is running, this waits for it and then runs its own |
| GET | `/api/node` | Current node info (`node_role`, `membership_status`, etc.). Also `app_version`: this node's BitCorn Lightning release, baked into the API image by CI as `APP_VERSION` (`null` on a local build); and `app_update_version`: the newer release's version when the Worker's `/app-release` reports one above `app_version`, else `null` (see § App release). Settings shows both, in both shells. `dollar_wallet: true` is there only on a member's node that offers the BitCorn wallet: the menu then says "Dollar wallet" instead of "Stablecoin" |
| GET | `/api/node/balances` | Total / on-chain / lightning balances. `lightning_sats` and `total_sats` count ACTIVE channels only (the treasury dashboard reads them); `lightning_inactive_sats` is the local balance in inactive channels, which the member dashboard adds to its Total (drive-mode P3, `api/nodeBalances.ts`). On any node but the treasury also `member_total_sats`, all of the member's bitcoin with what is on its way, `on_the_way_sats`, and its parts `on_the_way` (`unconfirmed`, `opening`, `closing`, `top_up`, `withdrawal`; § Bitcoin on its way). All three are null when LND can't give them, and the rest still answers |
| GET | `/api/node/preflight` | Pre-flight check array (e.g. `keysend_enabled`) |
| POST | `/api/node/address` | A new on-chain address in this node's wallet: `{ address }`, a different one on every call, which is why it isn't a GET. No body. Confirmation: EXEMPT. 500 `failed_to_generate_address` |
| GET | `/api/node/onchain-status` | `{ confirmed_balance_sat, pending_balance_sat, recent_deposits }`, read from LND now. `recent_deposits`: the last 20 incoming transactions, newest first, each `{ tx_hash, amount_sat, confirmations, is_confirmed, block_height, time_stamp }`. 500 `failed_to_fetch_onchain_status` |
| GET | `/api/peers` | Persisted peers |
| GET | `/api/channels` | Persisted channels |
| GET | `/api/channels/pending` | Pending channel opens (for ConnectToHub reload persistence) |
| GET | `/api/member/stats` | Hub pubkey, membership, role, is_peered_to_hub, treasury_channel, forwarded_fees (24h/30d/all-time), keysend_enabled, `lifetime_received_sats` (SUM of `payments_inbound.tokens`: every settled inbound invoice the sync loop has recorded, less the node's own top-ups (a Loop In's payment carries its swap's hash); the dashboard's "Received so far"). `treasury_channel` is **the hub channel** (`lightning/hubChannel.ts`): the largest active channel to the treasury, the lowest short channel ID in numeric order between equal sizes; with none active, the largest inactive one for display only (`is_active: false`). It carries both capacity figures and their parts: `room_to_send_sats` (local − local reserve; for a member who opened the channel, also minus lnd's fee headroom for adding an HTLC — never above what lnd will send, R23(i), `capacity.ts`), `room_to_receive_sats` (remote − remote reserve), `local_reserve_sats`, `remote_reserve_sats`, `pending_outgoing_sats` / `pending_incoming_sats` (in-flight HTLCs, reported, not subtracted) and `commit_fee_sats` (reported only). `lnd_live_read_ok`: whether both of this request's live LND reads succeeded; `false` means the channel figures are the last ones stored. `cert_expiry`: the LND TLS certificate's expiry, read from disk on each request, so it is there when LND is not: `{ level, message, not_after_ms }`, `level` one of `ok`, `expiring_soon`, `expired`, `unknown` (the certificate could not be read); `message` is the member's sentence, `null` at `ok`; `not_after_ms` is `null` when the certificate could not be read. The whole field is `null` only when the check itself failed (`lightning/certExpiry.ts`). `node_update_notice`: the member's one-line "Lightning Node app is out of date" sentence when LND's version is below 0.21.2, else `null` (also `null` before the sync loop's first read and on an unparseable version); held in memory from the sync loop's 15 s read, never stored (`lightning/lndVersion.ts`). `node_health`: what the sync loop last read from LND, for the dashboard's one line about the node: `{ lnd_version, synced_to_chain, read }`, `read` as `treasury_channel.freshness` (older than 5 minutes is no longer `fresh`), `null` before the first read. `app_update_notice`: the body of the member's "A newer BitCorn Lightning is available" notice ("Version X is out; this node runs Y. …") when the Worker reports a newer release than `app_version`, else `null` (see § App release) |
| GET | `/api/member/costs` | Fees this node paid over the last 30 days (`api/member-costs.ts`), read-only: `{ since_ms, payment_fees_sat, withdraw_fees_sat, topup_fees_sat, total_sat }`. Payment fees are succeeded sends settled in the window (`network_payments`; failed, expired and pending sends pay none); swap fees are this node's swaps that ended in the window, failed ones too, `actual_fee_sat` per direction. No subscription line and no treasury call. The dashboard's "Costs, last 30 days" |
| POST | `/api/member/open-channel` | Open channel to hub (`{ capacity_sats, fee_rate, partner_socket? }`, min 100k). `fee_rate` (sat/vB) is required and confirmed: a positive JSON integer up to 200, else 400 `invalid_fee_rate` / `fee_rate_above_ceiling` (absent, null or non-numeric: 400 `confirmation_required` from the gate); it is the rate passed to LND. If LND refuses that rate as below this node's relay floor ("fee preference too low"), 400 `fee_rate_below_network_minimum` (also on `/api/treasury/expansion/execute`, and on a cooperative close via `/api/treasury/rotation/execute`, where LND refuses before anything is proposed to the peer); nothing is broadcast. **Membership gate:** before any funding step it reads the treasury's `open_channel_allowed` (see `GET /api/subscription/status` below); `false` → **403 `{"error":"membership_not_paid"}`** and nothing goes on chain. An unknown verdict (field absent from an older treasury, `null`, a failed status fetch, or a status the node could not verify as the treasury's) lets the open through, and the treasury's channel acceptor decides; if the acceptor refuses, the route answers the same 403 (it reads LND's text from ln-service's array error, `err[2].err`). **One hub connection (lightning-tx 1, R1 = b):** after the membership gate, and before any dial or funding step, it reads LND's pending and open channels: an opening channel to the hub → **409 `hub_channel_pending`**, any open channel to it → **409 `hub_channel_exists`**, a failed read → **503 `hub_channel_check_failed`**; nothing is sent. **An opening that hangs (`lightning/memberOpening.ts`):** each opening is written to `treasury_expansion_executions` before it starts. While one has no end, a second → **409 `hub_open_unfinished`**, for an hour at most. After 55 s without an answer from LND → **504 `hub_open_unanswered`**; the opening itself goes on, and its end is recorded when it comes. The same answer when the line to LND breaks in mid-opening (`openingCutOff`; ln-service's `UnknownChannelOpenStatus` included): the record stays open too, and after an hour it is settled by what LND has (`settleStaleExpansions`). **Other failures (lightning-tx 2):** a wallet that cannot fund the open answers **422 `InsufficientFundsToCreateChannel`** (the member asked for more than the node holds; ln-service classes it as the caller's, 400; nothing is broadcast). Any other ln-service refusal the page has words for answers 500 with its code (`PeerIsNotOnline`, `RemotePeerDisconnected`, `RemotePeerExited`, `WalletNotFullySynced`, `RemoteNodeSyncing`, `PeerPendingChannelsExceedMaximumAllowable`), the peer dial's deadline answers 500 `peer_dial_timeout`, and anything else 500 `{ error: <message> }` or `failed_to_open_channel`. ConnectToHub shows each code's line (`OPEN_FAILURE_LINE`, `connectToHubDescriptor.ts`), any other code its generic line. ConnectToHub shows the 403 as "Your membership isn't paid yet, so the hub can't accept your channel. Pay your membership, then connect." |
| GET | `/api/contacts` | List contacts. `?named=1`: for showing one name per peer (`utils/peer-name.ts`): your own label, then the name the member set, then their public alias. Each contact comes under that name, and a peer with a name but no contact as a row of `id` 0. A contact that sync-peers imported and nobody renamed holds a public alias, not a label. The form that pays an invoice uses the plain list without those, and shows the key for those: a node chooses its other names itself |
| POST | `/api/contacts` | Create contact |
| PATCH | `/api/contacts/:pubkey` | Update contact. `updated_at` moves only when the name changes: later than `created_at`, it marks an imported name as the owner's own |
| DELETE | `/api/contacts/:pubkey` | Delete contact |
| POST | `/api/contacts/sync-peers` | Import channel peers + live connected peers and, on the treasury, members who have paid at least once, connected or not (a sign-up that never paid is left out). A contact is added ONLY for a peer announcing a real alias — none for an empty alias, LND's 20-hex default, a node not in the graph, or a failed lookup. Response: `{ ok, added, skipped, none_announced, not_in_graph, failed }` (`skipped` = already in contacts). Not role-gated |
| GET | `/api/exchange-rate` | The cached BTC/USD rate (`price/btcUsdCache.ts`, in memory, refreshed every 60 s): `{ usd, source, fetched_at, age_ms, state, last_attempt_at, last_error }`. `state` is `fresh` (≤ 10 min), `stale` (older) or `none` (> 6 h, or no rate yet), and in `none` `usd` is null. Always 200, never a 502 |
| GET | `/api/treasury-info` | How to reach the treasury (proxied from Worker). 503 `worker_not_configured`; 502 or 503 `treasury_info_unavailable` |
| GET | `/api/network/recommended-peers` | The Worker's list of outside peers, each with this node's own state: `connected`, `has_channel`, `channels`. 503 `lnd_unavailable` when LND can't be read, never an empty state; 503 `worker_not_configured`, 502 `recommended_peers_unavailable`. Reads only: nothing opens a channel from it |
| POST | `/api/network/invoice` | Create BOLT11 invoice (Request Payment). It can be paid for 24 hours; `expires_at` (ms) says until when |
| POST | `/api/network/decode` | Decode BOLT11 for preview. Adds `max_fee_sats`: the most the payment can cost in fees — the member limit, 10 sats + 1%, rounded up; null on the treasury. A request without an amount, or one that has expired, is refused with a sentence: **400** `{ error: <sentence> }`; `/api/network/pay` refuses both too, with **409**, before LND and with no row written |
| GET | `/api/network/payments` | Payment history. Each row carries `fee_state`, derived from status and fee: `paid`, `under_one` (a fee under 1 sat: `fee_sats` 0, `fee_msats` the exact one), `zero`, `pending`, `failed` (failed or expired) or `none` (a receive); and `expires_at` (ms), until when this node's own unpaid request can be paid, read from the request itself, else null |
| DELETE | `/api/network/payments/:id` | Delete a payment record. Refuses a succeeded row (400) and a pending send (409 `payment_in_flight`: it may still settle, and the sync loop resolves it). A pending receive's invoice is cancelled in LND first; if LND refuses (already settled) the row is kept (409 `invoice_not_cancelled`) |
| POST | `/api/network/sync-settlements` | Match pending receives against `payments_inbound` |
| GET | `/api/liquidity/status` | Member-side advisor classification + recommendation, plus the declared `channelRole` (present even when the treasury channel is inactive and `classification` is null). `recommendation.withdrawNow` is true when a farmer's `channel_upgrade` says to withdraw instead: the connection is full and `/api/swaps/options` would offer a withdrawal now. `loopAlert: { loop_out, loop_in }`: per direction, the member-facing Loop-unavailable alert `{ text, action: { label } }` or null when that direction is available, present with or without a classification. Rendered API-side (`memberAdvisor/loopAlert.ts`) in four cases — credentials absent, unreachable, Loop Out terms failed, Loop In terms failed — so `loopAvailability.unavailableReason` stays API-internal (2026-09-02 D2(b)). The dashboard shows the member's direction; Withdraw shows `loop_out`, Top Up `loop_in` |
| GET | `/api/liquidity/history` | Past classifications |
| PATCH | `/api/liquidity/config` | Set member advisor config (including `channel_role`) |
| GET | `/api/transfers/settings` | Drive-mode P3: the member's automatic-transfer settings (`transfers/transferSettings.ts`). `settings` (what applies), `stored` (what the member saved; null = the code default; `strategy` is the raw column and may hold a dropped `manual`), `defaults` (R15(3) `save`; the per-transfer fee limit by `channel_role`, R48/R59(3): farmer and unknown $3, merchant $5, no percent; R15(2) $10/day fees, $500/day moved), `floors_usd_cents` (R16(2)), `day_boundary_tz` (`America/Chicago`, R16(4)), and `member`: `role`, `capacity_sats` (the display hub channel), `hub_active`, and the one formula's live `save` / `open` minimum connection sizes with their terms (`transfers/minimumConnection.ts`, `memberMinimums.ts`; null with no rate or no synced commitment fee). One loopd terms read; nothing written |
| PATCH | `/api/transfers/settings` | Drive-mode P3: save any of `strategy` (`save`/`open`; `manual` was dropped by R59(4) and is a 400; a stored `manual` reads as `save`), `fee_limit_usd_cents` (the one per-transfer fee limit; the percent was removed by R59(1), and sending `fee_limit_pct_bps` is a 400 unknown field), `daily_fee_budget_usd_cents`, `max_moved_per_day_usd_cents` (positive integers); `null` resets a field to the default. Any bad or unknown field, or none: 400 `invalid_transfer_settings` with `details`, nothing written. Returns the GET body. **Exempt** from action-confirmation ("policy config", R40(4); the 2026-09-03 decision). Nothing in P3 reads these values to move money |
| POST | `/api/coinbase/onramp-session` | Buy bitcoin through Coinbase, sent to this node's own on-chain wallet. No body → `{ url, wallet_address }`: a single-use Coinbase page (expires after 5 minutes) that delivers to `wallet_address`, a new address on every call. Failures: the table in `docs/COINBASE_INTEGRATION.md` § When Coinbase can't be opened. A POST so the cross-site guard covers it; it replaced `GET /api/coinbase/onramp-url`, which is gone |
| GET | `/api/commodity-prices` | Gold / corn / soybeans / wheat (proxied from Worker) |
| GET | `/api/fee-estimates` | The one fee-estimate source for the three confirmation-speed cards (`fees/feeEstimates.ts`). On mainnet only, the Worker's public `GET /fees` first: used when valid and no older than 30 min, its data's age measured from the body's `fetched_at`. Otherwise LND's curve at targets 2 / 3 / 6 (`estimate: true`). Unavailable when that fallback is flat at exactly 25 at every target or any target errors. The treasury's two cards then take a typed rate (a whole number, 1 to 200, the server's own limit); a member's card waits. Rates: Priority projected block 1, Normal 3, Economy 6 (`medianFee`; a missing block takes the last present one; zero blocks → every option the minimum), rounded up except within 0.05 of an integer, minimum 1. Body: `{ source: "worker"\|"lnd"\|"unavailable", worker_source, data_fetched_at, data_age_seconds, unavailable_reason: null\|"lnd_flat_25"\|"lnd_error", ceiling_sat_per_vbyte: 200, sizes_vb: { open: 155, close: 192 }, options: { priority, normal, economy } \| null }`, each option `{ key, rate, block, target, time_minutes: { min, max }, estimate, cost_sats: { open, close } }`. Always 200; read-only |
| GET | `/api/corn-history` | Historical monthly corn price (proxied from Worker) |

## App release (Worker `GET /app-release`, read by every node)

`appRelease.ts` reads `{COINBASE_WORKER_URL}/app-release` at boot and every 12 h with a plain fetch (no bearer token, as `tokenRefresh.ts` reads `/treasury-info`), and holds the answer in memory; no migration. A 404 (a Worker deployed before the route), any failure, or `{ "version": null }` means nothing to say: `app_update_version` and `app_update_notice` are `null`. The node sends nothing about itself; the compare is local and reuses `lightning/lndVersion.ts`'s parse and whole-tuple compare, so 1.18.9 is below 1.18.10.

The Worker route (`cloudflare-worker/src/handlers/appRelease.ts`) is public and returns `{ "version": "x.y.z" | null }`. It reads `version:` from `main`'s `bitcorn-lightning-node/umbrel-app.yml` on raw.githubusercontent.com at most once per 30 min (KV key `app_release_checked`), keeps what it saw and when in `app_release_state` (expires 7 days after the last good read), and reports a version only once it has been seen on `main` for 2 hours; until then it reports the previous version that had passed its hold, or `null`. Not part of `/treasury-info`.

## Bitcoin on its way

What `on_the_way` counts, with LND's own field for each state (0.20.1). A state
not listed is in the confirmed balance or in an open connection. Each sat is
counted once (`src/api/onTheWay.ts`).

| State | Counted | LND's field |
|---|---|---|
| Change, or a deposit, unconfirmed | `unconfirmed` | `unconfirmed_balance` (WalletBalance) |
| Connection opening, opened by this node | `opening` | `pending_open_channels[].channel.local_balance` |
| Connection opening, opened by the other side | nothing until it confirms | the same, with `initiator` remote |
| Closing, the payout not in the wallet | `closing` | `waiting_close_channels[].limbo_balance`, which is `local_balance` |
| Closing, the payout in the wallet | `unconfirmed`, or the confirmed balance | the wallet has a credit that spends the connection's funding output, while the connection is still listed |
| Closed by force, confirmed, waiting | `closing` | `pending_force_closing_channels[].limbo_balance` |
| The same, its sweep unconfirmed | `unconfirmed`, and `closing` less what was swept | `limbo_balance` stays as it was until the sweep confirms |
| Top-up sent, not yet received or refunded | `top_up`, the amount | the wallet's transaction labelled `loopd -- InHtlc(swap=…)`; the swap's invoice isn't settled; no credit spends that transaction |
| Withdrawal being paid | `withdrawal`, what has left | the open connection's `pending_htlcs` with the swap's hash, plus the prepay |
| Withdrawal paid, the bitcoin not in the wallet | `withdrawal`, the amount | the payment is `SUCCEEDED`; no credit to the swap's address |

Not counted: a Lightning payment on its way that isn't a swap, and a top-up whose
start Loop hasn't confirmed to BitCorn.

## Daybreak Endpoint (proxied from Worker)

Guard: `assertNonEmpty(node_role)` — the same guard as the Auto-Buy reads; 403 when the node has no role yet. It authenticates no caller. The Worker call carries this node's own entitlement token (`workerFetch`); the Worker route is subscriber-base scope. No cache.

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/daybreak/edition` | Daybreak member read: `{ state: "current" \| "held_over", dueDate, edition: { date, content } }` or `{ state: "unavailable" }`, relayed from the Worker's `GET /daybreak/edition` |

`edition.content.workerOwned.z` is always present, in one of two shapes:

- `{ status: "unavailable", reason }` — `reason` is one of intake's codes (`params_unavailable`, `fetch_failed`, `future_dated_close`, `stale_close`, `computation_failed`) or `unrecognized_z` for a stored block that fits neither shape.
- `{ status: "available", value, corn, btc, bands }` — each close is `{ date, close, fetchedAt }`. `bands` is stamped at intake with the Z and never read live:
  - `{ status: "available", table, index }` — `table` is Kevin's band table as stamped, an ordered, contiguous list of `{ lower, upper, label }`, open-ended at both extremes (`lower: null` on the first band, `upper: null` on the last), lower bound inclusive. `index` is the band holding `value`.
  - `{ status: "unavailable", reason }` — `reason` is the loader's code (`absent`, `unparseable`, `wrong_shape`, `unordered`, `overlapping`, `gapped`), or `unrecognized_bands` for stamped bands that fit neither shape, including an edition stamped before bands existed. The Z is still shown.

Dates (`edition.date`, `dueDate`, each close's `date`) are US Central calendar dates, `YYYY-MM-DD`.

Unlike the other Worker proxies, this one **keeps the rejection reason** (codes only — no Worker or transport detail reaches the body):

| Status | Body | Cause |
|--------|------|-------|
| 403 | `{ "error": "node_role_required" }` | This node has no role yet (the `assertNonEmpty(node_role)` guard). A code, not the shared thrower's sentence — this route only |
| 401 | `{ "error": "auth_missing" }` | Worker 401 `missing` — this node holds no entitlement token |
| 401 | `{ "error": "auth_invalid" }` | Any other Worker 401 (expired, bad signature, …) after `workerFetch`'s one refresh-and-retry |
| 403 | `{ "error": "scope_insufficient" }` | Worker 403 `scope_insufficient` |
| 503 | `{ "error": "worker_unavailable", "reason": "<code>" }` | Worker 503 carrying its own reason code (e.g. `daybreak_read_failed`, `service_unconfigured`) |
| 502 | `{ "error": "upstream_error", "status": <n> }` | Any other Worker non-OK, including a 503 whose reason is not a code |
| 502 | `{ "error": "invalid_worker_response" }` | Worker 200 with a non-JSON body |
| 503 | `{ "error": "worker_unreachable" }` | Network failure reaching the Worker |
| 503 | `{ "error": "worker_not_configured" }` | `COINBASE_WORKER_URL` unset on this node |

## Daybreak Editor Endpoints (treasury → Worker, the CMS)

Guard: `assertTreasury(node_role)` — the node-role check, NOT caller authentication; the editor's login is tailnet membership, as for every treasury page. On any other node the Worker is never called. Each proxy sends `Authorization: Bearer <DAYBREAK_EDITOR_SECRET>` to the Worker at `COINBASE_WORKER_URL`, and nothing else from the caller — no author, address or User-Agent is forwarded or recorded. Save and publish are exempt from per-action confirmation (no money moves). Paths match exactly: a query string misses the route (404 for the GET, 400 `confirmation_required` for a POST). No cache.

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/daybreak/editor` | Both editable editions, relayed from the Worker's `GET /daybreak/editor`: `{ next, recent }` — `next` is the next due edition, `recent` the most recent — each `{ date, published, content }` or `{ date, published, code: "no_draft" }`. Takes no date |
| POST | `/api/daybreak/editor/save` | Body `{ date, sections }`, forwarded byte-for-byte to `POST /daybreak/editor/save`. 200 `{ date, z: { status, reason? } }` |
| POST | `/api/daybreak/editor/publish` | Body `{ date }`, forwarded byte-for-byte to `POST /daybreak/editor/publish`. 200 `{ date }` |

Save and publish bodies are capped by the proxy at 32 KiB, the Worker's own cap; a declared `Content-Length` over it is refused unread. Codes only — no Worker `detail` or transport message reaches the body:

| Status | Body | Cause |
|--------|------|-------|
| 403 | `{ "error": "treasury_role_required" }` | This node is not the treasury (or has no role yet) |
| 503 | `{ "error": "editor_not_configured" }` | `DAYBREAK_EDITOR_SECRET` unset on this node — the Worker is not called |
| 503 | `{ "error": "worker_not_configured" }` | `COINBASE_WORKER_URL` unset on this node |
| 415 | `{ "error": "unsupported_content_type" }` | Save or publish without `Content-Type: application/json` (a charset parameter is fine) — refused before the body is read, the Worker is not called. `handleRequest` now refuses this for every write (see Write Requests below); the proxy's own check remains as a second line. CSRF hardening: a cross-site page can POST `text/plain` or a form encoding without a CORS preflight, but not JSON |
| 413 | `{ "error": "body_too_large" }` | Save or publish body over the proxy's cap — the Worker is not called |
| 4xx | `{ "error": "editor_refused", "reason": "<code>", "field"?: "<name>" }` | The Worker refused the request, with its status and code: 400 `invalid_json` / `invalid_body` / `invalid_date` / `invalid_sections` / `unknown_section` / `invalid_section` / `invalid_link` (`field` is a section name such as `worthReading.link`), 413 `body_too_large`, 422 `not_editable_date`, 409 `nothing_to_publish` |
| 502 | `{ "error": "worker_auth_rejected", "reason"?: "<code>" }` | Worker 401 — the treasury's secret and the Worker's disagree |
| 503 | `{ "error": "worker_unavailable", "reason": "<code>" }` | Worker 503 with its reason code (`daybreak_editor_not_configured`, `daybreak_editor_failed`) |
| 502 | `{ "error": "upstream_error", "status": <n> }` | Any other Worker non-OK, or a refusal whose `error` is not a code |
| 502 | `{ "error": "invalid_worker_response" }` | Worker 200 with a non-JSON body |
| 503 | `{ "error": "worker_unreachable" }` | Network failure reaching the Worker |

## Auto-Buy: the power-law model (powerlaw-dca)

What powerlaw-dca changed. The routes it didn't touch are under "Auto-Buy: the other routes" below:

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/autobuy/model` | The one read route for the model (S4). Guard `assertNonEmpty(node_role)`. `{ model: { a, b, genesis_date, days_per_year, spot_max_age_minutes }, tiers: [{ from, below, multiplier }], today: { date_utc, fair_value_usd, thresholds: [{ ratio, price_usd }], spot: { usd, fetched_at, age_ms, usable }, ratio, multiplier, next_buy_usd } }`. Reads the spot cache and config only |
| GET | `/api/autobuy/status` | No longer serves `config.zone_multipliers`; runs carry `multiplier` (the tier) and `decision_price_usd`, `model_a`, `model_b`, `fair_value_usd`, `ratio`, not `z_score`/`zone`. Adds `config.cap_warning` (below) and `entitlement` (`{ entitled, reason?, scope, expires_at }`, read locally). `missed` serves `ratio` and `price_usd` for the old `zone` and `valuation_updated_at` |
| GET | `/api/autobuy/history` | Rows as in status |
| PATCH | `/api/autobuy/config` | A body containing `zone_multipliers` (or `multipliers`, `tiers`) → 400 `multipliers_fixed`, nothing written (R13). Response adds `cap_warning`: `null`, or `{ multiplier: 3, exceeded: [{ cap: "single" \| "7d" \| "30d", cap_usd, spend_usd, buys }] }` — 3 × base against the single-buy cap, and 3 × base × the buys a rolling window holds at the frequency against that window's cap (R4, R21) |
| POST | `/api/autobuy/catch-up` | `valuation_unavailable` and `valuation_stale` (with `staleness`) are gone. New refusals, each with no row and no alert (R12, R22): `not_entitled` 403 (`reason`: `no_token` \| `payment_scope` \| `expired`), `price_unavailable` 503 with `price: { age_minutes, limit_minutes: 15 }` |

The buy decision makes no Worker call. Gates, in order (R17): enabled → **limits valid** (F47: a zero, negative or malformed `AUTOBUY_*` limit pauses with `paused_reason` `invalid_limit:<NAME>[,<NAME>]`, no row, no alert; catch-up answers `not_schedulable` with that `reason`, and a `base_unit_usd` PATCH answers `base_unit_exceeds_cap` with it as `detail` when the base-unit limit is the bad one) → whitelisted → due → pending row → **entitlement** (a full-scope token in `subscription_local_token`, more than 60 s from expiry; a payment-scope token, a lapsed member's → `skipped_not_entitled` + `AUTOBUY_NOT_ENTITLED`; a token that is missing or out of date says nothing about the membership, so the buy stays pending as without a price, one `AUTOBUY_MEMBERSHIP_UNCONFIRMED` per outage) → **spot** (Coinbase spot fetched ≤ 15 min ago; else the buy stays pending, one `AUTOBUY_PRICE_UNAVAILABLE` per outage) → **tier** (0 → `skipped_zero_multiplier`) → caps on base × tier (a hit raises `AUTOBUY_CAP_HIT`; a partial never slips under a cap, R34) → credentials → balances → **minimum** on base × tier (Kraken's from AssetPairs, priced at the spot; Coinbase's `quote_min_size` for BTC-USD and BTC-USDC from its public product data, $1.00 when unreadable; below it → `skipped_below_minimum` + `AUTOBUY_BUY_BELOW_MINIMUM`, R47) → **funds** (`autoBuy/partialBuy.ts`): a full buy of base × tier when one allowed balance covers it plus the exchange's fee room (Kraken 0.80%, Coinbase 1.20% provisional; R35, R49, R52); otherwise a **partial** of floor-to-cent(balance ÷ (1 + fee room)) from the larger allowed balance (R37), placed if at or above the minimum, recorded with `intended_buy_usd` = base × tier and `error_code` `partial_funds:ordered=X.XX` (R40), raising `AUTOBUY_PARTIAL_BUY` ("bought $X of $Y; $Z short", cleared only by a later full buy, R38, R45); otherwise `skipped_insufficient_funds` + `AUTOBUY_INSUFFICIENT_FUNDS` with `minimum_usd` in its context (null when Kraken's minimum could not be read, in which case no partial is placed, R39, R50) → buy. Auto-Buy being on is read again when the buy is written down and directly before the order leaves: paused meanwhile, nothing is sent, no row or alert is left and the buy stays due (a catch-up answers `not_schedulable`). Execute-now runs the same path. Catch-up never buys a partial (R41); its funds check uses the same fee room, and an `insufficient_funds` refusal's `funds.needed_usd` is the total plus that fee room, rounded up to the cent (R53). The `/api/valuation/*` routes are removed.

## Auto-Buy: a buy whose outcome is unknown (kraken-unknown-outcome)

Rulings 2026-12-14; Coinbase too since 2026-12-28. A buy whose answer was lost (on Coinbase also an empty reply, a 5xx, or a reply with neither an order id nor a refusal), and that the adapter's lookup did not find, is HELD as a run with status `buy_outcome_unknown`. Every buy, scheduled or caught up, is written as such a run before the order is sent, so a stop of the app in mid-call leaves one too (then it counts no failure and raises no alert); the answer turns it into `buy_placed`, or replaces it by the skip or `failed_buy` it ended with. It holds: the slot, the decision (multiplier, `intended_buy_usd`, the decision columns, `currency_used`, a partial's `error_code`), and, for a catch-up, the missed intervals it claims. The next tick looks it up by its client order id **before every gate** (`reconcileHeldBuys`, `policy.reconcileBuys`): found → `buy_placed` under that order, as decided, the slot advances, `consecutive_failures` resets; not found, and the key was connected since the order was sent (`connected_at` at or after the held run's `created_at`, on both exchanges) → never placed again: the run ends as `buy_not_known`, a scheduled slot advances, a catch-up keeps its claims, and `AUTOBUY_BUY_NOT_KNOWN` stands until the member dismisses it; otherwise not found → re-placed under the same id at the original amount after entitlement and the caps only (a refusal settles the row as that skip; a catch-up's claims are released), or left held while a limit is rejected or the membership token is missing or out of date; the lookup failing → still held, no `failed_buy`, and a failure counted only when the key was refused, so an outage of the exchange turns nothing off. While one is held nothing new is bought. The lookups go on while Auto-Buy is off, whatever the reason, and place nothing then: found → recorded as above, and its bitcoin goes home; not found, and the order was last sent at least 10 minutes ago → `failed_buy` with `error_code` `not_placed_while_paused`, the slot advances, a catch-up's claims are released, so the exchange can be changed (while a limit is rejected it stays held). The order id is tied to the buy's slot, so a restart, or a second process, finds the order instead of buying again, and one order never gets two rows. Coinbase's list has no filter for the id: every page since the slot is read, and a page that can't be read is a failed lookup, never "not found". A withdrawal without a clear answer is not held: it ends as `failed_withdraw` with `withdraw_outcome_unknown` and is never sent again (below). A first buy has no `next_run_at` yet; it is written down with the run.

| Method | Path | Change |
|--------|------|--------|
| POST | `/api/autobuy/execute-now` | Body `{ expected_next_run_at }`: the `config.next_run_at` the page showed, null before the first buy; without it 400 `scheduled_buy_required`. 409 `{ error }` and the schedule cursor left alone when `not_enabled`, `tick_in_flight`, `buy_outcome_unknown`, or `schedule_moved` (the cursor is no longer the expected one, so a press repeated after a lost answer buys nothing); else it moves `next_run_at` to now, unless the buy is already due, which keeps its slot and so its order id, and runs a tick, 200 `{ ok: true }` |
| POST | `/api/autobuy/catch-up` | 409 `{ error: "buy_outcome_unknown", reason }` while a held run exists, checked right after `not_schedulable`, or `{ error: "tick_in_flight", reason }` while a tick is running, checked first; nothing placed or claimed, no row, no alert. While a catch-up runs, a tick buys nothing (a due buy waits for the next one) and Execute Now is refused as `tick_in_flight` |
| POST | `/api/autobuy/provider` | The drain guard counts `buy_outcome_unknown` runs and `sending` withdrawals: 409 `provider_switch_in_flight` |
| GET | `/api/autobuy/status` | `config.failure_pause_threshold` (the env threshold, null when its value was rejected), `config.buy_outcome_unknown` (boolean), `config.tick_in_flight` (boolean: a tick is running now); `kraken_credentials.address_whitelisted` (matched and approved; false during a withdrawals pause); `in_flight` lists `buy_outcome_unknown` runs |
| GET | `/api/autobuy/history` | `status=buy_outcome_unknown` filters the held runs, `buy_not_known` those closed after a key change |
| POST | `/api/autobuy/credentials`, `/api/autobuy/kraken/credentials` | Never refused because a buy is held |

## Auto-Buy: withdrawals, accounts and the wallet

Since 2026-12-28 (`autoBuy/scheduler.ts`).

- **Written down first.** A withdrawal is an `autobuy_sweeps` row with status `sending`, its runs already `withdraw_placed`, before the exchange is asked. After a stop in between, the next tick that finds it at least 2 minutes old finishes it (`stepFinishWithdrawal`): Coinbase is asked again with the same `idem` ("If a previous transaction with the same `idem` parameter exists for this sender, that previous transaction is returned and a new one is *not* created", [Transactions](https://docs.cdp.coinbase.com/coinbase-app/track-apis/transactions)); Kraken's create call has no such field, so its [withdrawal list](https://docs.kraken.com/api-reference/funding-beta/list-funding-withdrawals) is read and nothing is sent again. No answer: asked again for a day. Not to be found out: `failed`, `withdraw_outcome_unknown`.
- **Ended by the exchange.** Coinbase's `canceled` and `expired` end a withdrawal like `failed`. A word the node doesn't know leaves it as it is.
- **One notice each.** `AUTOBUY_SWEEP_FAILED`, `AUTOBUY_BUY_NOT_KNOWN` and `AUTOBUY_OLD_ACCOUNT_BTC` are never merged and no success resolves them; only a dismissal ends one. `AUTOBUY_SWEEP_FAILED` carries `sweep_id`, `btc_amount`, `sent_at`, `error_code`, `provider` (Kraken only) and `old_account`.
- **A refused Coinbase withdrawal** (`coinbaseProvider.ts`, `NOT_THE_ADDRESS`). An id that [Coinbase documents](https://docs.cdp.coinbase.com/coinbase-app/api-architecture/error-messages) as something else than the address (`two_factor_required`, `param_required`, `personal_details_required`, `identity_verification_required`, `jumio_verification_required`, `jumio_face_match_verification_required`, `unverified_email`) becomes the sweep's `error_code`: the withdrawal has failed, counts as a failure, and nothing pauses for it. That page has no id for an address off the allow list, nor for too little bitcoin, so any other 400 is taken as the address, as before: `address_not_whitelisted`, and Auto-Buy pauses. Either way the withdrawal is never repeated. After an address refusal, on either exchange, nothing more is withdrawn (`autobuy_config.withdrawals_wait`, served as `config.withdrawals_wait`) until the address is confirmed again (PATCH `/api/autobuy/config` with `whitelist_confirmed: true`; on Kraken a Verify or a new key that finds it) or `/enable`: what comes free meanwhile stays `sweep_assigned`. It holds only while Auto-Buy is off: a node that an older version turned on goes on withdrawing. Confirming ends the pause `address_not_whitelisted` too and leaves Auto-Buy off, so nothing is bought.
- **Not enough bitcoin at Coinbase.** When the account has less bitcoin available than is due, nothing is asked of Coinbase: the runs stay `sweep_assigned`, with `AUTOBUY_NOT_ENOUGH_BTC` (`btc_amount`, `btc_available`), once until it is over. If it is still short on a later withdrawal day, the sweep ends `failed` with `not_enough_bitcoin`, unsent, so that later buys go on.
- **Still on hold at Kraken.** Kraken refuses a withdrawal of more than the account may withdraw now with HTTP 400 and `"type": "tag:kraken.com,2025:InsufficientFunds"` (seen live 2026-12-03; not in its API pages). For this answer only, ruling G6 no longer holds since 2026-12-28: the sweep ends `on_hold` (`funds_on_hold`), its runs are `sweep_assigned` again, no failure is counted, `AUTOBUY_WITHDRAWAL_ON_HOLD` (`btc_amount`) once until it is over, and Kraken is asked again on the next withdrawal day, as often as it takes. It can't be sent twice: the answer is a refusal, and the runs go back only when Kraken's withdrawal list was read right after it and has no such withdrawal. One in the list is recorded as sent; a list that can't be read ends the withdrawal as `failed`, as before. If the account has less bitcoin than is due, it isn't a hold: `failed`, `not_enough_bitcoin`.
- **When Coinbase doesn't answer.** A refused key (401, 403) pauses Auto-Buy as `credentials_invalid` and raises `AUTOBUY_AUTH_FAILURE` on every path, also while a withdrawal is only followed; a stored key that can't be decrypted does the same as `credentials_corrupted`, on both exchanges. A passing fault while a withdrawal is followed is kept in `autobuy_sweeps.check_failing_since`; after a day without an answer, whatever the reason (no key and no bitcoin account included), `AUTOBUY_WITHDRAWAL_UNCHECKED` (`sweep_id`, `btc_amount`, `sent_at`, `since`). Kraken tells each such fault at once, as before. Both notices are one per outage: a dismissed one stays away until the exchange answers again, a key is saved, or Auto-Buy is turned on.
- **Low funds.** While Auto-Buy is on, every tick has the balances read once, on both exchanges. When what the next buys may draw from covers fewer than 2 of them at the current tier, `AUTOBUY_LOW_FUNDS` (`currency`: `USD`, `USDC` or `USD,USDC`; `usd_available`, `usdc_available` on Coinbase, `next_buy_usd`, `buys_covered`, `multiplier`, `read_at`), once until 2 are covered again, also when it was dismissed. Kraken counts USD. Coinbase follows `currency_preference`, and with two currencies the whole buys each covers are added up, since a buy is paid from one. Only Kraken's balance is stored and served (`balance_snapshot`, `funds`).
- **Accounts at Coinbase.** Every page of the account list is read (250 a page, at most 20 pages; a list that can't be read to its end is a failed read), and vaults are left out. No bitcoin account when a withdrawal is due: nothing is sent, `AUTOBUY_NO_BTC_ACCOUNT` once until one is found.
- **Filled in part.** A `CANCELLED`, `EXPIRED` or `FAILED` Coinbase order with a filled amount is a fill of that amount, as on Kraken. One with a filled amount of 0 ends as `failed_buy`, and a catch-up's missed intervals are free again, one second later each, so that the next catch-up gets a new order id.
- **What a buy cost.** `filled_usd` includes the exchange's fee: Kraken's cost plus fee, and since 2026-12-28 Coinbase's `filled_value` plus `total_fees`. Coinbase buys filled before that keep `filled_value` alone, about 1% less; nothing corrects them, and they leave the 30-day limit within 30 days.
- **A buy belongs to its account.** Buys that aren't newer than the key (`connected_at`) are looked up once by order id in the account it opens (`stepCheckAccount`). Found: they go on. Not there: never withdrawn; a filled one ends as `failed_withdraw` with `error_code` `in_old_account` and `AUTOBUY_OLD_ACCOUNT_BTC` (`btc_amount`, `buys`, `first_bought_at`, `last_bought_at`), an unfilled one as `buy_not_known`. A withdrawal sent with an earlier key that the new account doesn't have ends as `withdraw_outcome_unknown` with `old_account: true`. No answer: neither polled nor withdrawn.
- **The wallet.** Every tick asks LND who the node is and compares it with `withdraw_address_pubkey` (`checkWallet`). Another node: Auto-Buy stops (`paused_reason` `wallet_changed`, `AUTOBUY_WALLET_CHANGED`, cleared by `/enable`), and the address and its approvals go; the next `GET /status` makes a new one. LND doesn't answer: no withdrawal is sent that tick. The same node, or none saved yet: LND is asked at every tick, before anything is sent, whether the address is still its own, because a wallet restored from its words keeps the node's identity and finds only the addresses that were used. LND signs a text with the address's key (`SignMessageWithAddr`, one lookup however many addresses there are): its own. LND can't: its whole address list is read, for up to 30 s; not in the list, or a list with nothing in it, counts as changed once LND is synced, and until then no withdrawal is sent (a wallet being restored finds its addresses as it scans); a list that can't be read (an LND before 0.16, an error, too slow) stops nothing, with a line in the log.

## Auto-Buy: the other routes

Guard `assertNonEmpty(node_role)`: the treasury and members alike. None needs `x-bitcorn-confirm`.

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/api/autobuy/enable` | Turn it on, and clear the pause and the failure count: 200 `{ ok, enabled: true }`. 400 `no_credentials` or `address_not_whitelisted`, for the exchange in use |
| POST | `/api/autobuy/pause` | Turn it off (`user_paused`): 200 `{ ok, enabled: false }` |
| POST | `/api/autobuy/credentials` | Store a Coinbase key: `{ json_blob }` (the file Coinbase gives) or `{ key_name, private_key }`. It is tried on Coinbase first and stored encrypted: 200 `{ ok, key_name, connected_at }`. 400 `invalid_json_blob`, `key_name_and_private_key_required` or `invalid_private_key_format`; 401 or 502 `verification_failed` |
| DELETE | `/api/autobuy/credentials` | Remove the Coinbase key and turn Auto-Buy off |
| POST | `/api/autobuy/credentials/verify` | Try the stored key again: 200 `{ ok, last_verified_at, accounts: [{ currency, available }] }`. 400 `no_credentials`, 500 `credentials_corrupted`; 401 or 502 with Coinbase's own error |
| POST | `/api/autobuy/kraken/credentials` | Store a Kraken key: `{ api_key, api_secret }`. Its permissions and the node's saved withdrawal address are checked first: 200 `{ ok, connected_at, address_status, minimum_warning }`. 400 `api_key_and_api_secret_required`, `invalid_kraken_key_format`, `key_permissions_missing` or `key_permissions_too_broad`; 401 or 502 `verification_failed` or `address_lookup_failed`; 409 `ambiguous_withdraw_method` or `no_withdraw_methods` |
| DELETE | `/api/autobuy/kraken/credentials` | Remove the Kraken key; turns Auto-Buy off when Kraken is the exchange in use |
| POST | `/api/autobuy/kraken/credentials/verify` | Check the stored key and address again: 200 `{ ok, last_verified_at, address_status, balances, minimum_warning }`, `balances` (`usd`, `usdc`, `btc`) null when they couldn't be read. Refusals as above, plus 400 `no_credentials` and 500 `credentials_corrupted` |
| GET | `/api/autobuy/alerts` | `{ alerts }`: the active ones. Several of one type only for the "one notice each" types above |
| GET | `/api/autobuy/alerts/history` | `{ alerts }`: those of the last 30 days, newest first, whatever their status |
| GET | `/api/autobuy/alerts/badge-count` | `{ active_count, highest_severity }` (`warning`, `critical` or null) |
| POST | `/api/autobuy/alerts/:id/dismiss` | Dismiss one alert: 200 `{ ok, alert }`, also when it was dismissed before; 400 `invalid_alert_id`, 404 `alert_not_found` |

## Member Endpoints

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/api/pay` | Pay a BOLT11 invoice (`{ payment_request }`). Forces `outgoing_channel` to the hub channel (unpinned when none is active). A member's payment carries the fee limit below. A rejection that does not say whether sats left (ln-service `UnexpectedPaymentError`: a broken stream, an LND restart) answers **202** `{ outcome: "unknown", payment_hash }` and records the attempt in `payments_outbound` as `unknown`, not `failed`, so it still counts toward the per-minute rate limits; other failures are recorded `failed` as before. `/api/pay` has no `network_payments` row, so the sync loop does not reconcile it |
| POST | `/api/network/pay` | Pay via network payment flow (recorded in `network_payments` + `payments_outbound`). The pre-check refuses above room to send, before LND and with no row written: **422** `{ error: <sentence> }`, the sentence naming the amount and the room ("Insufficient outbound on treasury channel to send … sats. You have … sats available on the hub channel." on the hub channel; its direct-peer and no-hub forms likewise). A member node that is not an active member (no active hub channel) is refused with **403** `{ error: <sentence> }` ("Nothing was sent: your node isn't connected to BitCorn right now. …", or that it is still catching up with the Bitcoin network; `utils/membership.ts`), as on `/api/pay`; a rate limit with **429**. A fault (the invoice could not be read, LND unreachable) stays 500. A member's payment carries `max_fee_mtokens` = 10,000 + amount_msat / 100 (10 sats + 1%; `MEMBER_PAY_MAX_FEE_BASE_SAT`, `MEMBER_PAY_MAX_FEE_PPM`); the treasury's carries none. A payment whose cheapest route costs more fails and pays nothing; after such a NO_ROUTE failure one read-only route query without the limit tells a fee refusal (its own sentence) from a real no-route. The limit is stored as `network_payments.max_fee_sats`. An invoice already paid, or still being paid, is refused before LND with **409**. When the payment call does not say whether sats left, the server asks LND (`getPayment`): settled → 200, failed → 402, still unknown → **202** `{ ok: false, outcome: "unknown" }` with the row left `pending`; the sync loop settles it later. The rate limits count sends still in flight |
| GET | `/api/swaps/limits` | The effective member swap limits per direction — the stricter of the env limits and loopd's live terms, the bounds the policy enforces — with `daily_max_sats` and `daily_remaining_sats` (less the swaps started in the last 24 hours; a quote alone uses nothing); `loop_available: false` and the env limits when loopd is down. `loop_out.available_now_sats`: the most a withdrawal can be now and pass the pre-quote policy — the effective maximum, today's remaining amount, and the hub channel's room to send (headroom-aware for a funder) less the 50,000 swap-only buffer, never local balance − 50,000. `loop_out.always_stays`: what a withdrawal never takes from the connection — the local balance less (room to send − the buffer) — as `total_sats` with `reserve_sats`, `fee_headroom_sats` and `swap_buffer_sats` (capped at room to send), which sum to it; null with no hub channel. Withdraw's "Why not all of it?" only. `loop_in.onchain_rule` / `onchain_floor_sats` / `available_now_sats`: Top Up's rule — needed on-chain = amount + 50,000 reserve + the HTLC fee (lnd's fee rate × 221 vB before the quote; the quote's HTLC fee after it) + min(10,000 × public anchor channels, 100,000); null when lnd cannot give the balance or the fee rate. A read |
| GET | `/api/swaps/options?direction=loop_out\|loop_in` | Drive-mode P3: Withdraw's / Top Up's option cards (`swaps/swapOptions.ts`). READ ONLY: raw loopd quotes (no `swap_requests` row, no route probe), cached ~60 s per amount. `state` (`ok`, `connection_down`, `no_hub_channel`, `nothing_movable`, `daily_limit`, `unavailable`), `cards` (`key`, `amount_sats`, `fee_sats`, `over_fee_limit`, `recommended` — exactly one recommended), `reason`, `strategy`, `floor_sats`, `room_sats`, `calm` (`unknown` until 7 days of fee samples), `min_sats`, `trigger_sats` (Withdraw with nothing movable: the connection balance at which the minimum can move — the full reserve, fee headroom and swap buffer, plus the minimum and its quoted fee; null when loopd cannot quote or the connection can never hold it), `quote_state`, `fee_limit_checked`. A card is over the limit when its fee exceeds the member's dollar fee limit at the cached rate (default by `channel_role`); with no rate `fee_limit_checked` is false and no card is flagged (R59(2)). Loop Out's `now` card is R25's quote-based maximum: amount + quoted fee (swap + sweep) ≤ room to send − 50,000. Top Up's `now` is the Keep-room-open level − room to send (R32), at least Loop's minimum, capped by room to receive and the wallet. A card only pre-fills the existing quote-then-confirm flow |
| GET | `/api/swaps/:id` | One of this node's swaps: `{ swap_request, execution, events, receipt }` (403 `not_your_swap` for another node's; the treasury sees all). Every swap that is read, here, in the history and on the treasury's swap routes, carries `unchanged_seconds`: since its `updated_at`, by the node's clock (a browser's may differ). On a **member** node, a loop-out row's `failure_reason` — here and in `GET /api/swaps/history` — and the event fields that can carry daemon text (`initiation_failed.error`, `status_changed.failure_reason`) carry a known value unchanged and anything else as `loop_failed`; `swap_initiated.server_message` (the Loop server's text, on a swap that started) is omitted (`swaps/memberFailureReason.ts`, an enumerated set; loop-out-errors R8, R20–R22). The raw text stays in the database and the server log; the treasury node and Loop In rows get the stored values. `receipt` (`swaps/swapReceipt.ts`): for a completed swap, `{ total_sat, swap_fee_sat, network_fee_sat, routing_fee_sat }` — loopd's `cost_server`, `cost_onchain` and `cost_offchain` from the completed `provider_update` event, summing to the total, which is the stored `actual_fee_sat` (a Top Up's network fee, also a refunded one's, is read from the node's own transactions when LND has them: loopd's `cost_onchain` is about 1 vB too low; the event keeps it as `loop_cost_onchain`. While LND can't be read the cost stays null and is asked for again at every poll); null when not completed or no costs were stored. No migration. `lost_prepay_sat`: what a failed withdrawal lost of its prepay, as LND told the poller (0: it wasn't paid; null: not known). A failed swap's `actual_fee_sat` is what loopd says it cost plus that prepay; null until both are known. Since drive-mode P3 every `swap_request` also carries `actual_fee_usd_cents` (migration 082): the fee in cents as of completion, stored only with a fresh rate; null → the page shows sats, never today's price |
| GET | `/api/swaps/history?limit=N[&type=loop_out\|loop_in][&started=true][&running=true]` | `{ swaps }`, newest first, 20 by default: this node's own (the treasury sees all). `type` keeps one direction; `started=true` leaves out quotes that were never started (`quote_created`, `expired`); `running=true` keeps only the ones the pages follow (`swaps/running.ts`): started and not over, a failure Loop still works on (`FAILURE_REASON_TEMPORARY`, `FAILURE_REASON_INCORRECT_AMOUNT`), and for an hour a start Loop didn't confirm. All filter before the limit. Cash Out and Top Up each find their own running swap with `type` and `running`; their recent lists use `type` and `started` |
| POST | `/api/swaps/loop-out/quote` | Member Loop Out quote. The pre-quote policy runs **first**: a refused amount answers 429 `policy_violation` before any `swap_requests` row or loopd quote exists. The fee phase after the quote stays advisory (`policy_check`). The connection's stored figures are read again from LND first when they are 5 minutes old or more, here and at the start; if LND doesn't answer, nothing more is refused, and this answer (and either route's 429) carries `figures_from_ms`, the time they are from, which the page shows. Loop down, or its Loop Out terms failing: 503 `{ error: "loop_unavailable", detail }`, the sentence Withdraw's Loop banner shows (`memberAdvisor/loopAlert.ts`, via `swaps/loopOutUnavailable.ts`). `destination_address` may be left out here; one that is sent is checked as at the start (next row). The quote call failing: 502 `{ error: "loop_failed", detail }`. No daemon text in either body; it goes to the server log (`[swaps]`) (loop-out-errors R1, R5, R9) |
| POST | `/api/swaps/loop-out` | Member Loop Out execute. `destination_address` must be one of the node's own wallet, which the node asks LND (`walletrpc.ListAddresses`: every address the wallet made, used or not): another one is 400 `address_not_own`, and 503 `address_unchecked` when LND doesn't answer. Both carry a `detail` the page shows, and nothing has started. Top Up takes no address: loopd refunds to the node's own wallet. Policy refusals: 429 `policy_violation`, except Loop down or its terms failing: 503 `loop_unavailable` as on the quote (one Loop check, on that branch only; R3, R11). The fresh quote or the LoopOut call failing: 502 `{ error: "loop_failed", detail }`; after a LoopOut call without loopd's answer the row is `failed` / `outcome_unknown` until loopd is found to have the swap (§ A start Loop didn't confirm). Loop In answers that case the same way. The admin Loop Out routes still answer a Loop failure with its raw text (R12); the admin quote with Loop down is 503 `{ error: "loop_unavailable", detail }` and stores nothing, any other failure a 500 |
| POST | `/api/swaps/loop-in/quote`, `/api/swaps/loop-in` | Member Loop In (Top Up): quote, then execute. A member node that is not an active member is refused with **403** `{ error: <sentence> }` ("Nothing was sent: your node isn't connected to BitCorn right now. …", or that it is still catching up with the Bitcoin network; `utils/membership.ts`), before the body is read, as on the Loop Out routes. The treasury is refused with **403** `treasury_does_not_top_up` |

## Member Profile Endpoints (member-node local)

Member-only: `assertMember` rejects the treasury role (403 `member_required`). It authenticates no caller. Until this node has read its identity from LND for the first time, every route here, and every `/api/subscription/pay-from-node` route, answers 503 `node_not_ready` with a sentence for the member in `detail`.

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/profile/name` | The member's Bitcorn-level name: `{ bitcorn_name, bitcorn_name_set_at, treasury_name_status }` (the first two null until set). **Not** the LND alias. Stored on this node and sent to the treasury with every token refresh under its own signature (see `POST /api/subscription/token` below). `treasury_name_status` is what the treasury last said about **the current name** — `"accepted"` / `"rejected"` / `null` (nothing said about it, e.g. an older treasury, or a status that was about an earlier name). |
| POST | `/api/profile/name` | Set/overwrite the name (`{ name }`). Normalized (trim, collapse whitespace), then validated: non-empty, `[A-Za-z0-9 .\-_'!?&,/()]` only (no `:` — permanent: the name signature's format depends on it), ≤ 64 characters. A treasury older than the five marks `& , / ( )` answers `rejected` for a name with one, and `accepted` at the first refresh after its update. 400 `invalid_name` carries a **specific** `detail`. No DELETE — overwrite only. A 200 save then fires **one** token refresh (fire-and-forget) so the treasury learns the name in seconds; a failed refresh never fails or changes the save. Exempt from per-action confirmation (`local profile field`). |
| GET | `/api/profile/alias` | The member's public Lightning alias: `{ alias, alias_set_at, alias_applied_at, pubkey, default_alias }`. `alias` is null when none is set; `default_alias` is the one LND derives from the pubkey. It is applied when `alias_applied_at` is at or after `alias_set_at` |
| POST | `/api/profile/alias` | Set it (`{ alias }`, at most 32 bytes) and announce it from this node's LND. 200 `{ ok, alias, applied_at }`; 400 `alias_not_available`, which never says why; 503 `alias_lnd_failed` when LND refused: the alias is kept and applied again at the next start |
| DELETE | `/api/profile/alias` | Clear it and go back to the default. 200 `{ ok }`; 503 `alias_lnd_failed` when only the local copy was cleared |
| GET | `/api/profile/auto-pay` | The subscription's automatic renewal: `enabled`, `enabled_at`, `last_acknowledged_price`, `last_acknowledged_price_at`, `current_price` (null unless the treasury's status is verified and payable), `price_change_pending`, `status_verification`, `status_verification_reason`, `price_refusal`, `active_alerts` and `badge`. The warning about an address or a price this node won't pay is raised at the scheduler's next look (each minute), due or not; the one about a price not accepted yet, once the renewal is due; the one about a status this node can't check because its LND is silent, once that has lasted 10 minutes, so that a restart raises none. A renewal without a network fee rate waits, looks again each minute, and is told after an hour without one (`AUTOPAY_FEE_ESTIMATE_FAILED`). While the wallet is short, that alert's figures follow the fee rate each minute (`subscription/autoPayScheduler.ts`) |
| POST | `/api/profile/auto-pay` | Turn it on or off (`{ enabled }`, a boolean). 200 `{ enabled, enabled_at }`. Turning it on accepts today's price only when that price is verified and payable; otherwise nothing is paid until the member accepts one |
| GET | `/api/profile/auto-pay/history` | `{ alerts }`: the last 30 days, newest first, whatever their status |
| POST | `/api/profile/auto-pay/alerts/:id/dismiss` | Dismiss one alert: 200 `{ ok, alert }`, 400 `invalid_alert_id`, 404 `alert_not_found` |
| POST | `/api/profile/acknowledge-price-change` | Accept the price the member was shown (`{ price_sats }`, a whole number). 200 `{ acknowledged_price, acknowledged_at }`, and never lowers a higher one already accepted. Records nothing on a refusal: 409 `acknowledged_price_mismatch` / `price_above_cap` / `price_not_integer`, 503 `status_unavailable` / `status_unverified` |

## Subscription Token Endpoint (served by the treasury)

`/token` is authenticated by the LND-signed challenge itself, not by role. `/status` below is documented only for its channel-gate field. The `/pay-from-node` routes are member-local.

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/api/subscription/token` | Mint the caller's entitlement JWT. Body `{ challenge, signature, name?, name_signature? }`. `challenge` = `bitcorn:token-request:<pubkey>:<unix_seconds>` (at most 60 s old, and at most 60 s ahead for clocks that differ), signed with LND `signMessage`, and accepted once: the same one again gets 401 `already_used`, except within 5 s, because a node that asks twice in one second signs the same text; 400 `missing_challenge_or_signature`, 401 with the `ChallengeAuthError` reason. A node without a member row gets one, unless this hour's places for newcomers are used up: 429 `sign_ups_full`, and nothing is stored. Not limited: a node that has a row, one with a channel to the treasury, and one in its Contacts (`subscription/signUpLimit.ts`; numbers there). The optional pair (present together or not at all) carries the member's Bitcorn-level name: `name_signature` signs `bitcorn:member-name:<challenge>:<name>`, both exactly as sent. The treasury verifies that over the exact received bytes (signer must be the challenge's verified pubkey), then normalizes, validates, and checks its operator's `blocked_aliases`, and stores it (`member_private_name`) only from a **strictly newer** challenge timestamp. An absent name never clears a stored one. **Nothing in the name path affects the token.** The 200 body is the token (`{ jwt, scope, issued_at_sec, expires_at_sec }`) plus an additive `name_status`: `none` (no name field) / `accepted` (the treasury now holds exactly this name) / `rejected` (bad signature, invalid, blocked, or not newer than a different stored name — never says which). `name_status` is omitted on an internal error. Exempt from per-action confirmation (`token exchange`). |
| GET | `/api/subscription/status` | The caller's subscription status. Runs on every node: the treasury computes it for the Bearer JWT's pubkey; a member node proxies it to the treasury with its cached token, which it uses only for a request that did not come by a public name (401 `missing` otherwise; `/payments` too). When the treasury says that this token has run out (401 `expired`, after a day off), the node answers 503 `treasury_unreachable`, here and on `/payments`, until it has renewed it; every other refusal is passed on. **Channel-gate field (membership-gating T4):** every response shape, applicable or not, carries `open_channel_allowed` — `true`, `false` or `null` — the treasury's own verdict on whether this pubkey may open a channel to it: `true` for a subscriber whose tier is `current` (paid, or inside the 30-day renewal grace) or a peer the treasury classifies as `external_peer` (curated list incl. ACINQ, or `external` / `external-peer` contact tags); `false` otherwise; `null` when the treasury could not evaluate it. It is the same predicate the treasury's ChannelAcceptor applies, so the app check on `POST /api/member/open-channel` and the acceptor cannot disagree. A treasury older than this field omits it, which callers treat as unknown. **Not ready after a start:** the treasury answers 503 `treasury_unreachable`, here and on `/payments`, until it has scanned for payments once with LND synced to the chain, so no node pays again on a date that is missing a payment; while LND is still syncing, a finished scan lets members it finds `current` be answered. After that only a member who isn't `current` and has a confirmed payment not credited yet gets it (`subscription/firstLook.ts`). `/token` is not held back: it carries no date and no address. **Close-enforcement field (L2):** every applicable (tier-carrying) response carries `close_enforcement` — `"dry_run"` or `"live"` — from `CLOSE_ENFORCEMENT` in `tier3Scheduler.ts`, whether Tier 3 can actually close the member's channel. It is `"dry_run"` until Stage 6 adds the real close call, and never follows `SUBSCRIPTION_TIER3_LIVE`. Member copy that says the connection stays open renders only while it isn't `"live"`; a treasury older than this field omits it, which members read as `"dry_run"`. `grace.fresh_until` is still sent for older member nodes but describes no grace (fresh grace was removed). **Signed response (treasury-price-trust):** a request carrying `X-Bitcorn-Status-Nonce: <32 lowercase hex>` gets its 200 body signed by the treasury's LND (`signmessage`) over `bitcorn:treasury-status:v1:<member_pubkey>:<nonce>:<sha256(body bytes)>`, returned in `X-Bitcorn-Status-Signature`, with `Cache-Control: no-store`; the body is byte-identical to the unsigned one. No nonce (an older member): unsigned, the same bytes as before. Signing failure: the same bytes, unsigned, and one `[subscription] status signing failed:` log line. A member verifies the signature against the release-pinned `TREASURY_PUBKEY` before any reader acts (`subscription/memberStatusClient.ts`); an unsigned, invalid or unverifiable status moves no money and is shown to its web for display only. The member's proxy adds `treasury_signature` (`verified` / `unsigned` / `invalid` / `unverifiable`), `treasury_signature_reason` (`key_unset` / `lnd_unavailable` / null) and, when verified, `treasury_pay_refusal` (`price_above_cap` / `price_not_integer` / `deposit_address_changed`, or null), overwriting any field of those names the treasury sent. **When there is no status, on a member:** if the treasury answered with an error, the proxy passes it on, with `answered: true` beside the code `treasury_unreachable`, which it uses itself too; any error of the treasury's must carry a code in `error`, which is how a member tells it from a gateway's page. If BitCorn gave no answer at all (no connection, a timeout, or a gateway's 502/503/504/52x/530 page), it is 503 `treasury_unreachable` with `offline`: for this node's own membership, what the node knows itself, else null. `offline.state` is `paid_up`, `waiting` (this node paid or may have), `renew` (with the checked address and price: only once the last checked paid-through date has passed, and with every other rule in `subscription/offlineMembership.ts` met) or `ask` (run out, but no address or amount this node can stand behind). For display only. The pay-from-node quote and send refuse `status_unverified` (503, with `reason`), `price_above_cap` / `price_not_integer` (409, with `price_sats`) and `deposit_address_changed` (409, with `pinned_address`, `stated_address`); `SUBSCRIPTION_PRICE_CAP_SATS` is `subscription/priceCap.ts`'s constant (see § Subscription price cap below) |
| GET | `/api/subscription/payments` | The caller's subscription payments, newest first: `{ member_pubkey, payments }`, each `{ id, txid, vout, amount_sats, amount_usd_cents_at_receipt, received_at, confirmed_at, period_extension_days, kind, admin_reason, status }` (`kind`: `onchain` / `admin_override`; `status`: `confirmed` / `pending` / `admin_override`). Runs on every node like `/status`: the treasury answers for the Bearer JWT's pubkey; a member node sends its cached token to the treasury and returns the answer. `?member_pubkey=` is refused. 503 `no_local_token` / `treasury_unreachable` on a member node (`/status` also has `sign_ups_full`: a node without a membership yet, which the treasury told to ask again later); 503 `treasury_unreachable` from the treasury itself until it has looked for payments (see `/status`); 500 `payments_read_failed`. `subscription/paymentsHandler.ts` |
| GET | `/api/subscription/pay-from-node/quote` | **Member node, member-only** (403 `member_required`). What paying from this node would send: `{ amount_sats, deposit_address, fee_rate, estimated_fee_sats }`: the rate the payment goes out at, in whole sat/vB, and the fee that makes over the coins LND will spend. The rate is the six-block option of `/api/fee-estimates`, never under the minimum this node's LND reports (`fees/paymentFeeRate.ts`). Refuses whatever the send would refuse about the treasury's status, with the same codes; 502 `fee_estimate_failed` when there is no fee source or its rate is above the ceiling; 503 `lnd_unavailable` / 502 `send_failed` when the wallet can't be read. Sends nothing |
| POST | `/api/subscription/pay-from-node` | **Member node, member-only** (403 `member_required`). Sends the subscription price on-chain from this node's wallet to the member's own deposit address. Body `{ amount_sats, deposit_address, fee_rate, estimated_fee_sats, repeat_acknowledged?, price_acknowledged? }`, all confirmed by `x-bitcorn-confirm`. The amount and address echo what the member was shown: the server derives both again, refuses a mismatch, and sends only its own values. The fee and its rate echo the quote: the payment goes out at exactly that rate, unless the fee at the rate of now, or at the rate shown over the coins of now, is no longer about the one shown (`feeStillTrue`): then 409 `fee_changed`. 200 `{ txid }`; 400 `invalid_request` / `insufficient_funds`; 409 for a guard that refused (`pay_target_changed`, `fee_changed`, `fee_rate_too_low` when LND says the network's minimum is higher, `payment_in_flight`, `repeat_unacknowledged`, `price_above_acknowledged`, `price_not_integer`, `price_above_cap`, `deposit_address_changed`); 502 `fee_estimate_failed` / `send_failed`; 503 `lnd_unavailable` / `status_unavailable` / `status_unverified` / `status_incomplete`. `insufficient_funds` carries `shortfall_sats` (what the wallet lacks for the price, the fee and the bitcoin LND keeps back; 0 when enough is there but not confirmed. It counts a network fee for every coin in the wallet and one more, so adding exactly this pays. LND can also refuse after the node's own check: the figure is the same, or null when the wallet already holds more than that) and `reserve_sats`. **`may_have_been_sent: true`** comes with any code whose send had no clear answer: the marker stays, and the payment may be out. Every refusal without it sent nothing. `subscription/payFromNode.ts` |
| GET | `/api/subscription/pay-from-node/pending` | **Member node, member-only** (`assertMember`; a treasury gets 403 `member_required`). The newest active pay-from-node send marker (migration 073), for the Settings panel's and dashboard banner's "payment sent, waiting for confirmation" state (drive-mode R45): `{ pending: null }`, or `{ pending: { amount_sats, txid, sent_at, origin, paid_through_at_write, count } }` — `txid` is null when the broadcast never returned (the payment may not have been sent), `sent_at` is the marker's `created_at` (epoch seconds), `count` the number of active markers. Reads this node's database only: it never fetches the treasury's status and never clears a marker (`sendMarker.ts` says what does). The web hides the state once a **verified** status shows the credit (`web/src/components/pendingPayment.ts`). `subscription/pendingPayment.ts` |

### Subscription price cap

`SUBSCRIPTION_PRICE_CAP_SATS = 100,000 sats`, set at `app/api/src/subscription/priceCap.ts:34`. It is the most a member node pays for one subscription payment, whatever the treasury states; a verified price above it is refused `price_above_cap`, and `price_acknowledged` does not lift it. Set 2026-11-11, when the price was 50,000 sats per 30 days (the cap is 2× that).

To change it, edit that line and ship a release. Raise the cap in a release **before** raising the price: members get the new cap only when they update, so a price raised first is refused by every node still on the old cap. It is never a per-node `.env` setting. `priceCap.test.ts` fails if the value or line stated here disagrees with the code.

## Stablecoin Endpoints (node-local)

The Stablecoin page's surface of the BASE/USDC rail, on member nodes and on the treasury (live on Base mainnet, chain 8453; a local build uses Base Sepolia unless told otherwise). Identity is the local node's own pubkey — same trust model as the subscription endpoints: local-node identity + local-network CORS, not role checks or bearer tokens. See `docs/ARCHITECTURE.md` § Stablecoin Rail.

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/api/stablecoin/wallet/challenge` | Issue SIWE challenge (single-use nonce) for wallet registration. The message's `domain` is the requesting page's `host[:port]` and its `uri` is the page's origin, both from the `Origin` header — not the API's `Host`, because the wallet compares the domain with the page that asks it to sign. `Origin` is required: 400 `origin_required` without it (no fallback to `Host`), and 400 `page_address_unsupported` when the page is at an IPv6 address, which the message can't name. The wallet is checked against the sanctions list first: 403 `wallet_sanctioned` when listed, 503 `sanctions_list_unavailable` without a current list, and no challenge is issued |
| POST | `/api/stablecoin/wallet` | Register BASE wallet — verifies the signed SIWE message (EOA or ERC-1271 smart wallet). The expected domain is derived from this request's `Origin` the same way as at issue, and so is the expected `uri`, so both calls must come from the same page origin (otherwise 400 `domain_mismatch`, or `uri_mismatch` when only http and https differ); 400 `origin_required` without `Origin`. Optional `kind: "bitcorn"`: the signature came from the BitCorn wallet. Remembered only where that wallet is on, and never for a 65-byte (plain key) signature. With it `replaces`: the wallet the member was asked about replacing, or null; when another one is linked by now, 409 `linked_changed` and nothing changes |
| GET | `/api/stablecoin/wallet` | Wallet registration status: `wallet_address`, `registered_at` (Unix ms), `registered_seconds_ago` (since then, by the node's clock: a browser's may differ), `is_active`. Where the BitCorn wallet is on, also `bitcorn_wallet_url`, `wallet_kind` (`bitcorn`, `other` or null) and `test_network`. Where it is off, `wallet_kind: "bitcorn"` alone when the last wallet this member linked, on this network, is a BitCorn wallet, also once it is unlinked: the page then says where its money is. A wallet linked on another network than this node is on now counts as not linked, here and everywhere |
| POST | `/api/stablecoin/wallet/ticket` | BitCorn wallet only. Body `{ for: "new_wallet" \| "linked_wallet" }` or `{ for: "payment", payment: { trade_ref, recipient_address, amount_units, note? }, attempt }` → `{ ticket }`, or `{ ticket: null, why }`. A payment is written down on this node first, with the first time it was asked for and the last `attempt` (a name for this one request). `why`: `not_a_member` only on the treasury's word; `not_set_up` when something is wrong on BitCorn's side, which is logged; `other_wallet` for a payment asked of a wallet linked before; `limit`; `unreachable`. See below |
| GET | `/api/stablecoin/payments/asked` | BitCorn wallet only. Payments that may have left (`maybe`), from any wallet this node has had linked, and those from the linked one that somebody says went (`sent`), until the sync loop has indexed them. A `sent` that isn't in the node's list when that is whole up to 10 minutes later (`complete_to`, below) is `maybe` again: about 40 to 75 minutes after it was said. The node asks the network when that block was made (`BASE_RPC_URL`, or Base's public node), once for each block and only while there is such a `sent`; with no answer it stays `sent`. `went`: payments that went from a wallet of this member's that isn't linked now, on this node's network, for four weeks, counted from when the indexer read it or the wallet said so (`seen_at` is when its block was made, and only where that isn't known when the indexer read it), and not from its first try (`asked_at`): `by` is `bitcorn` or `other` (MetaMask), and `asked_at` is null for one that was never written down here. The page asks before the same bill is paid with the wallet linked now |
| POST | `/api/stablecoin/payments/ended` | BitCorn wallet only. `{ trade_ref, state: "not_sent", attempt }` (counts only from the last request for that payment), `{ trade_ref, state: "dismissed" }` or `{ trade_ref, state: "sent", tx_hash }` (a later one takes the place of an earlier). While a `sent` is believed, neither of the others undoes it |
| POST | `/api/stablecoin/payments/note` | BitCorn wallet on, MetaMask paying: keeps the member's note for a payment, the last one given before it was indexed. Body as `payment` above; `note` null or empty clears it, left out keeps it |
| GET | `/api/stablecoin/names` | BitCorn wallet only. The member's own names for addresses, on this node's network: `{ names: [{ address, name, place }] }`. `place`: their account elsewhere, not somebody they pay |
| POST | `/api/stablecoin/names` | BitCorn wallet only. `{ address, name, place? }` names an address, or renames it. 400 `invalid_address`, `invalid_name` (1 to 40 plain letters, numbers and signs, and nothing in it that reads as an address: `stablecoin/names.ts`) or `invalid_place`; 409 `name_taken` with the `address` that has it, also when the two only look alike; 409 `too_many_names`. Like every route here it has no login, so a name proves nothing: the wallet's own window compares it with what that browser remembers (`wallet/SECURITY.md`) |
| DELETE | `/api/stablecoin/names/<address>` | BitCorn wallet only. Forgets that address's name |
| DELETE | `/api/stablecoin/wallet` | Unlink the registered wallet |
| GET | `/api/stablecoin/balance` | Cached USDC balance for the registered wallet (from the sync loop) |
| POST | `/api/stablecoin/onramp-session` | Buy on Base through Coinbase. Body `{ asset: "USDC" \| "ETH" }` → `{ url, wallet_address, asset }`: a single-use Coinbase page (expires after 5 minutes) that delivers `asset` on Base to `wallet_address`. The destination is the linked wallet from `member_base_wallet`; an address in the request is ignored. 400 `invalid_asset`, 404 `no_wallet`, 409 `test_network` on any network but Base's main one (Coinbase delivers there only), whichever wallet is linked, 503 `node_not_ready`, and the failures it shares with the bitcoin route: `docs/COINBASE_INTEGRATION.md` § When Coinbase can't be opened. `detail` is the sentence the page shows |
| GET | `/api/stablecoin/contract-state` | Cached SettlementRouter governance state (feeBps, paused, fee recipient) + staleness |
| GET | `/api/stablecoin/sync-cursor` | BASE sync-loop cursor + staleness signal |
| GET | `/api/stablecoin/settlements` | Indexed settlement history for the registered wallet (query: `limit`; `before_block` paging, and with it `before_log_index`: of the last block before that one, only what is below this log index, since a page can end inside a block; `without_dust=1` leaves out what came in under one cent). `block_made_at` is when the network made the payment's block, in Unix ms, or `null`: this node doesn't know (stored before migration 105, or the Worker gave none). `settled_at` and `discovered_at` are both when this node read it, which can be days later: never show either as the payment's time. `missing_since`, in Unix ms, is since when the network no longer has the payment (below), or `null`: count such a row as neither paid nor received. A row the member sent carries their `note` when this node has one and the BitCorn wallet is on |
| POST | `/api/stablecoin/screen` | The sanctions check before a send. Body `{ recipient_address, sender_address, amount_units }`; answer `{ result: "clear" \| "listed" \| "unavailable", listed: "recipient" \| "own_wallet" \| null }`, always 200 for a valid body. Answered from this node's copy of the list; the addresses go nowhere |

### The BitCorn wallet

Off unless `BITCORN_WALLET_URL` is set to the wallet page's address: `https://`, and nothing after the host. No compose file sets it. Anything else counts as unset, with a warning in the log. Off, the four routes above marked "BitCorn wallet" answer 404 `wallet_off`, no other answer changes on a node that never had it on, and the Stablecoin page is MetaMask only. Always off on the treasury, and off while the node doesn't know its own ID yet (no LND read so far) or has no `TREASURY_PUBKEY`: it could be the treasury. To turn it on for members it has to be a line in `bitcorn-lightning-node/docker-compose.yml`, in a release: members run their own nodes, so an `.env` value never reaches them.

- **The ticket** (`stablecoin/bitcornWallet.ts`): the wallet's server pays network fees for members only. The node sends its own membership token to that server (`POST /ticket`, through `workerFetch`, redirects refused) and gets a ticket back, which the page passes on. The token never reaches the page. The ticket is for the wallet this node has linked; a wallet named in the request is ignored. `wallet/SECURITY.md` says what a stolen one can do.
- **One payment, one reference:** where the wallet is on, every payment goes out with a random `trade_ref`, MetaMask's too. MetaMask's keeps its reference only when it is sent again with the same note and amount while its first try may have gone (`unclearTries.ts`); with another note it is another payment. The note stays in `stablecoin_payment` on this node and is not in the reference. Where it is off, a payment with a note has the start of the note's `keccak256` as the first half of its reference, and the rest is random. Every payment from before has the whole `keccak256`, or zero without a note.
- **Turned on and later off,** every answer has its old form again, but for `wallet_kind: "bitcorn"` on `GET /api/stablecoin/wallet` for a member whose last linked wallet is one: the page then tells them where to go. What stays: a wallet linked meanwhile stays linked, a BitCorn wallet too, on a page that then can only send with MetaMask; one linked on another network than the node's stays not linked; payments made meanwhile keep their random `trade_ref`; and the rows of `stablecoin_payment`, notes included, stay in the database and show again when it is turned on again. **Money in a BitCorn wallet stays the member's, and this page can't move it any more:** they open the wallet's own page and move it out from there, which needs no ticket and no membership. Tell them before it is turned off. Step by step, and what doesn't work any more: `wallet/README.md`, "Turned off while there is money in the wallet".
- **Before it is turned on for members:** the shipped compose file sets `BASE_CHAIN_ID` to 8453. While `MAINNET_ON` in the wallet is off, its window makes wallets on the test network and refuses every link from such a node.
- **What the wallet's own contract with the app is:** `wallet/README.md`.

### Sanctions screening

`stablecoin/sanctions.ts` reads OFAC's own SDN file (`sanctionslistservice.ofac.treas.gov`, no key, about 30 MB, streamed) at boot and every 6 h, on every node, and keeps every `0x` address in it, whatever its currency label. The Worker is not involved. The read names the version the node already has (`If-None-Match`, `If-Modified-Since`); a 304 downloads nothing and counts as a good read. Without a stored version it is a full read.

- **The last good copy** is in SQLite (`sanctions_list`), so it survives a restart. Only a complete file replaces it: a publish date, as many entries as OFAC's own `Record_Count`, and at least one `0x` address. Anything else is logged as `[sanctions] OFAC list NOT updated: …` and changes nothing.
- **The 7-day limit** counts from the last good read. Past it, or with no copy at all, the answer is `unavailable` and sends and wallet links are refused. Such a check also starts a new read, at most one every 2 minutes.
- **A hit** writes one `sanctions_hit` row on this node. Passes are not recorded and nothing is sent to Bitcorn.
- **The web app** (`settleFlow.ts`) sends only on `clear`, and asks before the balance reads and any wallet prompt. This is a check in the member's own software, not a barrier: a wallet can still transact without it. A pass means "not listed", never "safe".

### How far the settlement history has been read

`GET /api/stablecoin/sync-cursor` and `freshness` in `/api/admin/rail/fee-revenue`. `last_synced_block_number` moves with every part read (10,000 blocks at most, fewer after a failed search), and a restart goes on from there. `last_success_at` moves only when a run read everything up to 64 blocks below the newest block it saw when it began, and it is the time that run **began**: later payments may be missing, however long the run took. A run that failed partway leaves it alone, and so does one whose time was up: a run starts no new search after a minute, so that a long first sync keeps the balance, the fee and the pause current, and the next run goes on at once from the same place. The one that reaches the end is the first success. `last_attempt_at` is when the last run ended, good or not. So `never_synced` with a block above 0 is a first sync, or the first since a move (below), that is part finished: the settlements served so far are only a part of the history. It says nothing about whether the node is reading now: the Worker may have stopped answering, and with no wallet linked a member's node reads nothing.

**`complete_to`** (`sync-cursor` only): every settlement made on `chain_id` through `settlement_router_address`, up to and including `block_number`, is in this node's list. `null`: nothing is promised yet. `made_at`, only where the BitCorn wallet is on: when the network made that block, in Unix ms, by the node that `BASE_RPC_URL` names or Base's public one. Left out when that node is on another network, or doesn't say which one it is on. It is there once a payment has been in doubt for 85 minutes and this node has been told; until then it is left out, and whoever needs it asks the network. Go by this one before saying that a payment never went. The blocks after it, up to `last_synced_block_number`, were read once, seconds after they were made, and a payment in them can be missing: the Base node that answered may have been a little behind, or the chain dropped its newest blocks.

- **How:** every block is read a second time once it is at least 30 minutes old. A block's turn comes 30 to 62 minutes after it was made, whether somebody looks or not. That is one more Worker call every half hour, about 48 a day. After a restart the half hour begins again.
- **A move** to another network or router starts both readings anew, and `last_success_at` with them. Another router counts once two runs in a row name it: while a change of the Worker spreads, its servers name both in turn. The run that names it first changes nothing: the place, `last_success_at` and `contract-state` stay the old router's. The rows stay. A payment through the old router isn't covered at any block, so compare the router.
- **A payment that comes back in another block** keeps its one row, with the new block and log index. A row is overwritten only by what is provably the same payment: the same transaction, network, router, sender, recipient, amount and reference. A row from before migration 095 doesn't say its router, so there the block and log index must be the same too.
- **In doubt there are two rows**, never one payment in another's place. The list and the fee totals leave the old row of a payment out, and only when it is sure (`ONE_ROW_PER_PAYMENT`, `base/store.ts`): (1) the row is from before migration 095 and this node has since read the same transaction in another block; (2) the payment came back in another transaction. For (2) the second reading must have missed the old row (`missing_since`), and one other row, read later and at most 25,000 blocks away, must have the same sender, recipient, amount, network, router and reference, a reference that is not all zeros and that no other found payment has. Two real payments that look alike are both on the chain, so both count. For (2) both rows show until the second reading comes to the old one, 30 to 62 minutes after it was made; and they stay when the reference can't tell, or when the router was moved before that. A row whose log index now belongs to another payment of its transaction has a `log_index` below 0.
- **A stored payment that the second reading doesn't find** (its block was dropped, and it never came back, as far as this node can tell) stays in the list and in the fee totals. Its row gets `missing_since`, the log names it, and the member's list says so on that payment. The node asks every minute for ten minutes before `complete_to` passes it.
- **What it rests on:** the Worker's Base provider answering for a 30-minute-old block in full. A payment that the node never knew and that is missing from both answers stays unnoticed. When the provider falls behind, `complete_to` waits: a run never reads a second time past 64 blocks below the newest block it was told about.

**How often the node asks the Worker** (`base/sync.ts` § How often). Every request counts toward the Worker's daily limit, which all nodes share.

- **By itself:** a run every 10 minutes. Every minute while something is half done: another router named for the first time, a stored payment asked for again, more to read.
- **When somebody asks:** every `GET /api/stablecoin/*` but `/wallet`, and the fee revenue, starts a run first when the last one began over 55 seconds ago, and waits for it, 5 seconds at most. So a page that opens after a night shows what is so now, and while it is open (it asks every 15 s) there is a run a minute. When the run takes longer or fails, the answer is what is stored, with its true age.
- **Whoever reads these figures in the code, not through a route,** gets them up to 10 minutes old: call `currentForReader()` first.
- **A run** is three requests, two on a node without a linked wallet (the treasury): contract info, the balance, the settlements. The fee recipient is asked once an hour. After a refusal (401 or 403) nothing more is asked in that run.

## Treasury Endpoints

**Metrics & policy**

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/treasury/metrics` | Aggregate metrics (flow, liquidity, capital efficiency) |
| GET | `/api/treasury/channel-metrics` | Per-channel profitability and payback |
| GET | `/api/treasury/peers/performance` | Per-peer totals over its channels (capacity, local, forwarded volume and fees, rebalance costs, net fees), `weighted_roi_ppm`, `uptime_ratio`, and `peer_score`, the two multiplied |
| GET | `/api/treasury/fee-policy` | Current routing fee policy |
| POST | `/api/treasury/fee-policy` | Save the policy (`{ base_fee_msat, fee_rate_ppm }`) and set it on every channel, one by one, each with the time lock it has: `{ ok, policy, not_applied: [{ channel_id, error }] }`. A channel whose time lock can't be read is left alone (`time_lock_unknown`), and one that LND refuses carries LND's reason. 500 when no channel took it; the policy is saved all the same. The sync loop sets the saved policy on a channel opened later, and on one this save didn't reach |
| GET | `/api/treasury/fees/dynamic-preview` | The fee rate each channel would get from its liquidity health: `[{ channel_id, peer_pubkey, health_classification, imbalance_ratio, base_fee_rate_ppm, target_fee_rate_ppm, adjustment_factor }]`. Changes nothing |
| GET | `/api/treasury/liquidity-health` | Per-channel health + recommendations |
| GET | `/api/treasury/capital-policy` | Current capital guardrails |
| POST | `/api/treasury/capital-policy` | Update guardrails (partial body) |
| GET | `/api/treasury/alerts` | Operator alert list, computed on read |

**Alerts** (`GET /api/treasury/alerts`)

Computed on read — nothing is persisted. Each entry is
`{ type, heading, severity: "info" \| "warning" \| "critical", message, data, at }`. Polled every
60s by the treasury Dashboard, which renders only `critical` and `warning`, so an
`info` alert is not shown in the alert list.

`heading` is the plain-language title the Dashboard prints (e.g. "Daily loss limit
reached"). The API sets it where each alert is created — `treasury-alerts.ts`,
`channelDataStaleness.ts`, `lndFaultAlerts.ts`, `subscription/creditWaitAlert.ts`, `subscription/setAside.ts`, `subscription/paymentInChain.ts`,
`subscription/signUpLimit.ts`, `lightning/channelAcceptor.ts`, `lightning/lndVersion.ts`, `db/safeCopy.ts`, `api/treasury-fee-policy.ts` — and the Dashboard falls back to
"Treasury alert" without it; it never derives a heading from `type`.

Types: `ROTATION_CANDIDATES_PRESENT` · `DAILY_LOSS_CAP_EXCEEDED` ·
`DAILY_LOSS_CAP_NEAR` · `DAILY_EXPANSION_LIMIT_REACHED` · `DAILY_DEPLOY_LIMIT_NEAR` ·
`ONCHAIN_RESERVE_BREACHED` · `ONCHAIN_RESERVE_NEAR` ·
`LOOP_OUT_AVAILABLE` · `LOOP_NOT_INSTALLED` ·
`CHANNEL_DATA_STALE` · `CHANNEL_PEERS_UNCLASSIFIED` ·
**`LND_FAULT`** · **`ONCHAIN_RESERVE_CHECK_SKIPPED`** · `SUBSCRIPTION_PAYMENT_UNCREDITED` ·
`SUBSCRIPTION_PAYMENT_SET_ASIDE` · `SUBSCRIPTION_PAYMENT_GONE` · `SIGN_UPS_FULL` ·
`LND_VERSION_OUTDATED` · `CHANNEL_GATE_OFFLINE` · `SAFE_COPY_OLD` · `SAFE_COPY_REFUSED` ·
`FEE_POLICY_NOT_SET`

**`SAFE_COPY_OLD`** ("No recent safe copy of the member records") — `warning` when the
treasury's last good copy of its own database is more than 3 hours old, or when none was made
in the 3 hours since it first ran a version that makes them. Silent for the first 15 minutes
after a start. `data`: `{ last_copy_at, problem }`, `problem` being why the last try gave no
copy, or `null`. Treasury only. `db/safeCopy.ts`; [DATABASE.md](DATABASE.md) § The treasury's
safe copies.

**`SAFE_COPY_REFUSED`** — `warning`, as soon as a copy fails its check ("The member records may
be damaged") or holds fewer members or payments than the last good one ("Member records may be
missing"), or when no older copy can be read and nothing says what they held ("The safe copies
can't be read"; `problem` is `copies_unreadable`). One older copy that can't be read, with a newer
good one in place, is told as past only. No 3 hours and no quiet minutes after a start, and it is remembered across restarts
(`db-copy/refused.json`). It stands until a newer good copy is in place, in the place of
`SAFE_COPY_OLD`, whose fact it states too; after that it is told as past, under another heading,
until 24 hours after the refusal. `data`: `{ problem, refused_at, put_right, last_copy_at }`.
Treasury only. `db/safeCopy.ts`.

**`CHANNEL_GATE_OFFLINE`** ("Channel gate offline") — `warning` while the hub's stream for
checking new channel requests is not open, or when a check failed in the last hour. Either
way opens from unpaid members can be accepted. `data`: `{ stream_open,
last_predicate_error_at }`. Treasury only.

**`LND_VERSION_OUTDATED`** ("Lightning Node app is out of date") — `warning` when the
treasury's LND reports a version below 0.21.2 (Umbrel's Lightning Node app shipped an
end-of-life Tor before its 2026-07-10 update). `data`: `{ version, minimum }`. Read from the
sync loop's in-memory value, so it is silent before the first read; its heading is set in
`lightning/lndVersion.ts`.

**`FEE_POLICY_NOT_SET`** ("Routing fee not set on a channel") — `warning` when an active channel
still doesn't have the saved routing fee an hour after both the channel was first seen and the
fee was saved. The sync loop tries every round until LND takes it. `data`: `{ channel_ids }`.
Treasury only. `api/treasury-fee-policy.ts`.

**`SUBSCRIPTION_PAYMENT_UNCREDITED`** ("Membership payments not credited yet") —
a subscription deposit output with ≥6 confirmations that is in neither
`subscription_payment` nor `subscription_pending_attribution`, whatever the cause:
`warning` at ≥6, `critical` at ≥144. `data.outputs[]` names each output, its
confirmations and its `cause` (`time_unavailable`, `credit_threw`, `held_behind`,
`unknown`). Built from the detector's in-memory snapshot, so it is absent until the
first scan after an API start, and silent until the subscription first-run gate is
acknowledged (member nodes never are). The wait is in confirmations, so a restart
does not reset it. recredit-check, spec §4.4 (G3).

**`SUBSCRIPTION_PAYMENT_SET_ASIDE`** ("Membership payment not counted") — `warning` while a
confirmed payment at a member's address stands set aside because it is below every price that
counts for it (`docs/DATABASE.md`, `subscription_price_change`). It gave no membership time.
`data.payments[]`: `{ outpoint, member, amount_sats, confirmed_at, price_sats }`. Read from the
database, so a restart keeps it. It ends when the operator counts the payment or leaves it:
operator-runbook.md § Counting a payment by hand. That is a command, not a route.

**`SUBSCRIPTION_PAYMENT_GONE`** ("A counted membership payment is gone") — `warning` when a
payment that was counted at its first confirmation is in no block any more, seen at two block
heights in a row by an LND that was synced (`subscription/paymentInChain.ts`). Looked for once
per new block until it has 6 confirmations. Nothing is taken back. `data.payments[]`:
`{ outpoint, member, amount_sats, counted_at }`. Read from the database, so a restart keeps it.
It ends when the payment is in a block again, or when the membership time it gave has passed:
operator-runbook.md § A counted payment is gone.

**`SIGN_UPS_FULL`** ("New members had to wait") — `warning` for 24 hours from the first new node
turned away because the hour's places were used up (`subscription/signUpLimit.ts`); a node held
back only because its own internet connection had its share does not raise it. One a day at
most. `data`: `{ per_hour }`. In memory, so a restart ends it, and the next node turned away
starts a new one. What to do: operator-runbook.md § A new member can't get in.

`LND_FAULT` and `ONCHAIN_RESERVE_CHECK_SKIPPED` are emitted when the on-chain reserve check cannot complete. Before they
existed, an LND fault made `ONCHAIN_RESERVE_BREACHED` / `_NEAR` silently vanish,
leaving this array **byte-identical to a comfortably-funded treasury** — a capital
guardrail that read healthy because it was silent, not because it passed.

**`ONCHAIN_RESERVE_CHECK_SKIPPED`** — always `critical`. Emitted whenever the reserve
check did not run, whatever the cause. It is deliberately a separate type from
`LND_FAULT`: the fault is *why* the check is missing, this is *what that costs*, and a
consumer must be able to tell "reserve is fine" from "nobody checked". `data.reason` is
`lnd_fault` (a scope reported a fault), `transient` (the follow-up probe found nothing),
or `probe_failed` (the probe itself threw). There are now three observable states where
there were two: breached, passing, and could-not-tell.

**`LND_FAULT`** — emitted only when a scope actually reports a fault. Runs the same
three-scope probe as `/api/node/lnd-probe` (all of `info:read`, `offchain:read`,
`onchain:read`, not just the `onchain:read` the reserve call used — one scope cannot
distinguish a narrowed credential from a broken one). `data.kinds` lists the distinct
fault kinds and `data.scopes` carries the full per-scope report **including the healthy
scopes**, so a partial fault stays legible. Severity is the worst among faulted scopes:
`auth` / `permission` / `files_absent` → `critical`; `malformed` / `connectivity` →
`warning`; `unresponsive` → `warning`, and `critical` once the last full reading of LND
(`lnd_node_info.updated_at`) is 5 minutes old. That single severity is a display priority forced by the alert shape — no
kind is collapsed.

`unresponsive` is an LND that is there but doesn't answer (it needs a restart by hand);
`connectivity` is one that isn't there, or is starting (it comes back by itself). Both the
probe and the reserve call before it are bound at 3s, so neither hangs this endpoint.

**`CHANNEL_PEERS_UNCLASSIFIED`** — every peer in `lnd_channels`, whatever its `active`
value, that the server classifier (`classifyLanePurpose`) calls `unclassified`. Such a
peer is outside billing and enforcement until its contact is tagged. `warning`, or
`critical` when an alerted peer's own subscription row is `close_due`. `data.count` is
the number of peers, not channels. `data.names` holds one name per peer, in this order:
`contacts.name` unless it is pubkey-derived, `member_private_name.name`,
`peer_public_alias.alias`, then the first 16 hex characters of the key. SQLite only, with
no LND call. The Dashboard prints the heading and message; `data.names` stays in the API
response.

**LND credential/connectivity probe**

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/node/lnd-probe` | Per-scope LND fault report. Treasury-only (403 elsewhere) |

Report-only: it changes no behaviour and moves no capital. It gives the fault
classifier in `app/api/src/lightning/lndHealth.ts` a consumer — before it, no LND
credential, permission or connectivity fault was observable anywhere in the app,
because `isLndAvailable()` only checks that the two files EXIST (a present-but-wrong,
revoked or under-scoped macaroon reads as available) and the 15s sync loop discarded
the resulting `err.code`/`err.details` into a `console.warn`.

Probes three read-only scopes independently — `info:read`, `offchain:read`,
`onchain:read` — and reports **one result per scope with no aggregate verdict**. The
absence is deliberate: the dangerous state is PARTIAL (`onchain:read` alive,
`offchain:read` lost), where `/api/node/balances` still returns 200 with one live
number and one silently-frozen one. Any rollup hides exactly that case, so a consumer
computes its own.

Each scope reports one `kind` — `ok` · `files_absent` · `connectivity` · `unresponsive` · `auth` ·
`permission` · `malformed` — plus the raw gRPC `code` and `detail`, which are
preserved rather than discarded so an unrecognised fault stays diagnosable. On LND
0.20.0-beta and 0.21.8-beta every credential fault arrives as gRPC 2 UNKNOWN, so `auth` and
`permission` are separated only by the detail text.

Each probe is bound by a 3s deadline (`lightning/lndProbeRoute.ts`). Without it a
wedged-but-connected LND would hang the request, since neither the LND client nor the
classifier carries a timeout. A timed-out probe reports `unresponsive`, with
`ETIMEDOUT` in `detail`; a refused or unreachable port fails sooner and is `connectivity`.

```
GET /api/node/lnd-probe
{ "checked_at": 1755634800000, "files_present": true, "probe_calls_attempted": 3,
  "scopes": [
    { "scope": "info:read",     "kind": "ok",         "code": null, "detail": "" },
    { "scope": "offchain:read", "kind": "permission", "code": 2,    "detail": "…permission denied…" },
    { "scope": "onchain:read",  "kind": "ok",         "code": null, "detail": "" } ] }
```

⚠ **Ships with NO caller authentication, by decision.** The 403 is
`assertTreasury(node_role)` — a *node-role* check ("am I the treasury node?"), which
passes for every caller once this node is the treasury. It is not caller
authentication. Port 3101 is published on `0.0.0.0`, so on the treasury node anything
that can route there can read this; the disclosure is named and accepted in
`bitcorn-research/decisions/2026-08-19-lnd-health-endpoint-unauthenticated-treasury-only.md`,
which also records the obligation to move the endpoint behind caller auth once that
mechanism lands.

⚠ Because `node_role` is itself derived from a successful `getLndInfo()`, a treasury
node that has never completed a first LND sync has no `lnd_node_info` row and this
endpoint returns 403 — the total pre-existing-fault case is not readable. Pre-existing
mechanism, not introduced here.

**Expansion**

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/api/treasury/expansion/execute` | Open channel (`{ peer_pubkey, capacity_sats, fee_rate, is_private?, dry_run? }`). The capital limits come first (`docs/ARCHITECTURE.md` § Capital Guardrails): a breach is `429 { error }`, and the reserve counts the network fee at `fee_rate`. The fee also counts toward `max_daily_loss_sats`: 429 when it would reach it. When the line to LND breaks in mid-opening, or LND doesn't answer after a failed one, it answers 500 and the execution stays `requested`, with its charge: after an hour LND is asked, and it ends `succeeded`, or `failed` with the charge taken back |

**Rotation (closing a channel that doesn't earn)**

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/treasury/rotation/candidates` | Channels worth closing, never a member's (tagged merchant or farmer, or with a subscription row, paid up or not), each with its earnings, `payback_days`, `rotation_score` (higher: more urgent) and `reason` |
| POST | `/api/treasury/rotation/execute` | Close one: `{ channel_id, is_force_close?, fee_rate?, dry_run?, member_agreed?, started_from? }`. `started_from: "channel_list"` (what the Channels page sends) only sets the words kept in `reason`. Confirmed; the fields and the `fee_rate` rule are under Per-Action Confirmation. Whoever opened a channel pays its closing fee, so when LND says the other side did, a real close needs `member_agreed: true`, the operator's word that they agreed: 409 `member_agreement_required` without it, and the record's `reason` keeps it. Refuses an inactive channel and the treasury channel (400), and an unknown one (404). 429 once `max_daily_loss_sats` is reached, or when the treasury pays this close and its fee would reach it |
| GET | `/api/treasury/closed-channels` | What each close cost (`api/closedChannels.ts`): closes under way, then the 50 newest finished ones, whoever started them. `{ peer_pubkey, capacity_sat, closed_at, closing_txid, fee_sats, confirmed, paid_by: "us"\|"them"\|null }`. `fee_sats` is the capacity less what the closing transaction pays out; `null` until LND reports the close finished (`confirmed`), and for good when LND doesn't have that transaction (none of it came to this node). Read from LND each time, nothing stored |
| GET | `/api/treasury/rotation/executions` | Past closes with `status` (`requested`, `submitted`, `failed`), `closing_txid` and `error` (query: `limit` default 50, max 500) |

**Rebalance executions**

The manual circular rebalance route (`POST /api/treasury/rebalance/circular`) was deleted by ruling D1 of `decisions/2026-10-13-dormant-money-paths-dispositions-d1-d4.md` (bitcorn-research); a POST to it is now refused as unclassified (400 `confirmation_required`).

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/treasury/rebalance/executions` | Rebalance execution history (query: `limit` default 50, max 500) |

**Loop Out (submarine swap)**

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/treasury/rebalance/loop-out/terms` | Min/max swap amounts from loopd |
| GET | `/api/treasury/rebalance/loop-out/quote?amount_sats=N[&channel_id=…]` | Quote breakdown (swap fee, prepay, miner fee, `swap_payment_dest`), plus `acceptable` and `refusal` — see below |
| GET | `/api/treasury/rebalance/loop-out/status` | Loop availability + `in_flight_swaps`: the Loop Outs Loop itself still runs, `null` when Loop doesn't answer |
| POST | `/api/treasury/rebalance/loop-out` | Manual swap (`{ channel_id, amount_sats }` — nothing else is read) |

**The preview's `acceptable`** means the manual swap would not be refused at
that moment: the preview runs the same pre-checks the swap runs before any
money moves (Loop terms; the 15% swap-fee sanity check; the treasury's limits;
the fee-rate check; the route probe). When `acceptable` is `false`, `refusal` is `{ code, detail }` — `code`
is one of the refusal codes below, or `null` for an uncoded check (terms, 15%).
Without a `channel_id` it says whether any channel passes the limits. Running it
costs two loopd quotes and up to a few route queries; it moves nothing.

**Manual swap body.** Only `channel_id` and `amount_sats` are read. The
`max_swap_fee_sats`, `max_miner_fee_sats` and `conf_target` body fields were
dropped (loop-fee-ceilings F6, ruling 1): the ceilings come from the swap's
own in-call quote and the sweep targets `LOOP_CONF_TARGET` (default 6). A
coded refusal answers `409 { error: <code>, detail }`; other refusals keep
`400 { error }`, and the loss cap `429 { error }`. It obeys the same limits as
`POST /api/admin/swaps/loop-out` (the table below), from the same code.

### Loop fee ceilings (swaps)

Every Loop call that moves money sends loopd ceilings taken from the quote,
never a fixed default (loop-fee-ceilings spec, bitcorn-research). For Loop Out
(member `/api/swaps/loop-out`, admin `/api/admin/swaps/loop-out`, and the
treasury rebalance paths): `max_swap_fee` = the quoted swap fee;
`max_prepay_amt` = the quoted prepay; `max_miner_fee` = the quoted sweep fee;
`max_swap_routing_fee` / `max_prepay_routing_fee` = `LOOP_ROUTING_FEE_CAP_PPM`
(default 1%) of the swap amount / of the prepay. For Loop In
(`/api/swaps/loop-in`): `max_swap_fee` = the quoted swap fee alone, and
`max_miner_fee` = the quoted HTLC fee.

**Quote responses** (`POST /api/swaps/loop-out/quote`,
`POST /api/admin/swaps/loop-out/quote`, `POST /api/swaps/loop-in/quote`) carry
`ceilings` beside `quote`:

```json
"ceilings": {
  "max_swap_fee_sat": 835, "max_prepay_amt_sat": 30000, "max_miner_fee_sat": 1200,
  "max_swap_routing_fee_sat": 2500, "max_prepay_routing_fee_sat": 300
}
```

Loop In's carries only `max_swap_fee_sat` and `max_miner_fee_sat`. The Loop In
quote response also carries `miner_fee_margin_pct` (a number,
`LOOP_MINER_FEE_MARGIN_PCT`, default 50) **beside** `ceilings`, not in them: it
is not sent to loopd, not echoed, and not hashed. The web uses it for Loop In's
"Most you authorize in fees" = swap fee + ceil(miner fee × (100 + pct) / 100),
the fee-rate check's limit before initiation, rounded up to a whole sat (ruling tt); without
it, no maximum is shown. The Loop Out quotes do not carry it. The member
Loop Out quote no longer takes `max_fee_sat` (it used to replace the 15%
sanity check; nothing sent it), and no `swap_request` in any response carries
`max_fee_sat` — the column stays in the database, unread. A `swap_request` now
carries the stored components `quoted_swap_fee_sat`, `quoted_prepay_sat`
(Loop Out only) and `quoted_miner_fee_sat`.

**Execute bodies echo `ceilings` unchanged**, and the confirmation hash covers
them: after the existing fields, in the order above (see the admin Loop Out
shell idiom below). In the hash they are *optional* fields: when sent they are
hashed like any other, and a confirmation computed without them does not
authorise a body that carries them. A body without them passes the gate and is
refused by the handler before any loopd call — `requote_required` for a quote
stored before the ceilings existed, `ceiling_mismatch` for any other.

**Refusals before initiation.** Each is `409 { error: <code>, detail }` (on the
treasury manual route, the same codes, from its own in-call quote), and none
reaches a loopd call that moves money:

| Code | Sites | When |
|---|---|---|
| `requote_required` | A, B, D | The stored quote predates the quote-component columns |
| `ceiling_mismatch` | A, B, D | The echoed ceilings differ from the stored quote's (altered, missing, or computed under a different routing-cap setting) |
| `fee_rate_over_quote` | all | A fresh quote's miner fee exceeds the quoted one plus `LOOP_MINER_FEE_MARGIN_PCT` (default 50%) |
| `route_fee_over_cap` | Loop Out | A probed route for the swap or the prepay costs more than the routing cap |
| `route_not_found` | Loop Out | Neither the quote's `swap_payment_dest` nor any `LOOP_SERVER_PUBKEYS` entry routes |
| `miner_fee_unknown` | D | The HTLC-fee estimate failed or is zero; refused at the Loop In quote too, so 0 is never shown as the fee |
| `swap_in_progress` | A, B, D | Another execute of the same quote already holds it: the first execute atomically claims the quote (status `initiating`) before any loopd call, so a quote reaches loopd once |
| `swap_not_executable` | A, B, D | The quote is in any other non-executable status (`initiated`, `expired`, `failed`, `completed`, …): already used or ended. The row is not touched |
| `swap_running` | A, D | This node has another swap running in the same direction. Member quotes answer it too, before any other check. A swap unchanged for a day (an unconfirmed start: an hour) no longer counts, so nobody is locked out (`swaps/running.ts`) |
| `daily_limit_exceeded` | A, D | With the swaps already started in the last 24 hours, this one would pass the member's daily limit. The quote and the withdrawal's route say so earlier, as 429 `policy_violation`; this is the check at the start itself |
| `quote_expired` | A, B, D | The quote is past its expiry (`SWAP_QUOTE_EXPIRY_SEC`, 300 s). The row is marked `expired` |

After the claim, `ceiling_mismatch`, `route_fee_over_cap`, `route_not_found`
and any other pre-initiation error release the quote back to its prior status
(it can be retried until it expires); `requote_required`,
`fee_rate_over_quote` and `miner_fee_unknown` mark it `expired` with the code
as `failure_reason` (get a new quote). `quote_expired` marks it `expired` too,
with no `failure_reason`, as before.

**The treasury's manual Loop Out (`POST /api/admin/swaps/loop-out`)** always
pays an address the server makes in the treasury's own LND wallet when the swap
starts (ruled 2026-12-22). It takes no address: a body that carries
`destination_address`, even empty, is `400 destination_address_not_accepted`,
before the confirmation is checked. The member routes `/api/swaps/loop-out` and
`/api/swaps/loop-out/quote` answer `403 treasury_uses_swap_operations` on the
treasury node. Every treasury Loop Out, from the button or
`POST /api/treasury/rebalance/loop-out`, has these limits
(`swaps/treasuryLoopOutGuards.ts`).
The quote shows them in `policy_check`; execute answers `409`, starts nothing
and releases the quote:

| Code | Limit | Number from |
|---|---|---|
| `daily_loss_cap` | Fees (swap + miner, never the prepay) in 24 hours | capital policy `max_daily_loss_sats` |
| `channel_floor` | What the channel must keep after the swap and its highest fees | `SWAP_TREASURY_EGRESS_RESERVE_SAT` (100,000) |
| `channel_half_capacity` | At most half the channel's size in one swap | — |
| `swap_in_flight` | One swap at a time per channel, while loopd may still pay from that channel. Also on every channel, for an hour, while a Loop Out isn't confirmed: Loop's answer was lost, or the API stopped before it | — |
| `channel_unavailable` | The channel is active on this node | — |
| `daily_amount_limit` | Sats looped out in 24 hours, a start loopd did not answer included | `TREASURY_MAX_DAILY_LOOP_OUT_SAT` (2,000,000; never off) |

With no `channel_id`, loopd may use every channel that passes these limits for
the whole amount, once one of them has a route. The row's `channel_id` is then
null unless only one passed; the `route_probed` event's `allowed_channel_ids`
lists them all. One treasury Loop Out starts at a time, whichever
way it came; a second gets `swap_in_progress`. The fees are recorded once in
`treasury_rebalance_costs` as the swap starts. They are taken back only when
loopd itself refuses, or later reports the swap failed off-chain at no cost and
LND shows no prepay paid (loopd leaves a lost prepay out of its cost). A higher
cost loopd reports for such a failure, or for a swap that succeeded (its Lightning
routing), replaces them. The check before a swap counts the quote's fees only. In every other case, a start
loopd did not answer included, they stay.

**A start Loop didn't confirm.** loopd stores a swap before it answers, so a
late or lost answer says nothing about whether it runs. Each swap carries its
request's id as loopd's label (`bitcorn-<id>`). The request is then `failed` with
`failure_reason`:
- `outcome_unknown`: the call ended without loopd's answer. (An answer that is an
  error, gRPC status 2, is a refusal, and its text is stored as before.)
- `interrupted`: the API stopped mid-initiation. A sweep at every poller tick
  marks a row an earlier process left `initiating`, once it is 10 minutes old.

The poller asks loopd for the label: every 15 seconds for ten minutes, then every
ten minutes, for 30 days. When loopd lists it with the same type and amount, the
request gets its execution row and loopd's state, and an event
`corrected_from_loop` keeps the old status and reason. Not finding it changes
nothing. A treasury Loop Out's charge carries the same label from before Loop is
asked (`treasury_rebalance_costs.swap_label`; `POST /api/treasury/rebalance/loop-out`
gives its swap one of its own), so the charge finds its swap too, after a lost
answer and after a stop, and takes its real cost. A charge whose swap Loop never
lists stays: nothing proves that the swap never started. Such a request counts toward the daily limit, and is never released to
be executed again (`src/swaps/unconfirmed.ts`).

**A swap Loop calls failed but still works on** stays followed. loopd reports
`FAILURE_REASON_TEMPORARY` and `FAILURE_REASON_INCORRECT_AMOUNT` as failed and
goes on with the swap. The request reads `failed` with that reason, counts
toward the daily limit and is corrected when loopd ends the swap. A record from
before this is put right at the first poll, dated when loopd ended the swap.

The Loop Out route probe tries the quote's `swap_payment_dest` first and falls
back to the configured Loop servers; on the fallback branch the final hop
(Loop server → destination) is Loop's own channel and is not probed.

**Swaps (treasury-only, `assertTreasury`)**

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/api/admin/swaps/loop-out/quote` | Quote a treasury Loop Out (`{ amount_sat, channel_id? }`): `{ swap_request, quote, ceilings, policy_check }`. 400 `invalid_amount`, 503 `loop_unavailable` |
| POST | `/api/admin/swaps/loop-out` | Start a quoted one: `{ swap_request_id }` and its five ceilings, confirmed (above): `{ swap_request, execution }`. 404 `swap_request_not_found`, 429 `policy_violation` |
| POST | `/api/admin/swaps/loop-in/quote`, `/api/admin/swaps/loop-in` | Always 410 `treasury_loop_in_deprecated`: the treasury doesn't Loop In |
| GET | `/api/admin/swaps` | `{ swaps }`, newest first (query: `limit`, default 50) |
| GET | `/api/admin/swaps/:id` | `{ swap_request, execution, events }`, or 404 `swap_not_found` |

**Peers**

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/treasury/peers/live` | Live connected peers (with contact resolution, ping) |
| POST | `/api/treasury/peers/connect` | Connect by URI (`pubkey@host:port`) |

**Admin — subscriptions (treasury-only, `assertTreasury`)**

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/admin/members` | Stage 5b members list, read in a fixed number of queries however many members there are — the enrollment ledger: one row per member across the UNION of channel peers and subscription rows (a channel-less subscription row still appears), carrying subscription state, lane, tier, paid-through, last payment and `standing`: `member` as long as they pay, with or without a channel (tier `current`, its days of grace included), `stopped` for a lapsed one, `other` for a node that never paid or has no subscription, such as ACINQ. Pubkeys are emitted canonical-lowercase. `totals.total_members` counts the `member` rows; `totals.by_state` counts every row |
| GET | `/api/admin/subscription/revenue` | Per-member on-chain revenue sums (kind=`onchain` only) + dashboard aggregates: total earned (sats/USD-at-receipt), recurring entitlement vs actual for the current policy window, member counts: `member_count` is everybody who is a member now, the same number as `/api/admin/members`' `total_members`; `active_paid_member_count` those of them with ≥1 confirmed on-chain payment; `paying_member_count` everybody who ever paid, those who stopped included. Names are joined client-side from contacts |
| GET | `/api/admin/subscription/public-key` | The key the Worker checks membership tokens with (its `SUBSCRIPTION_PUBLIC_KEY`): `{ algorithm, curve, public_key_b64url, jwk }`. The pair is made on the first read. 500 with the reason |
| GET | `/api/admin/subscription/first-run-status` | `{ acknowledged, acknowledged_at }`: whether the operator has done the step below |
| POST | `/api/admin/subscription/acknowledge-first-run` | The operator's first-run acknowledgement of the subscription rail (no body; exempt from confirmation, "local flag"). The call that first sets `subscription_policy.first_run_acknowledged_at` runs the one-shot backfill, which grandfathers every in-scope peer already in `lnd_channels` (tier `current`, a founding-member credit) and answers `{ acknowledged_at, backfill: { members_seen, newly_allocated, already_present, skipped_out_of_scope, errors } }`. A repeat call answers `{ acknowledged_at, backfill: null }` with the stored timestamp and grants nothing (security swarm 2026-12-21, membership-01): peers that appear after the acknowledgement start in prepay via the detector's per-tick discovery |
| GET | `/api/admin/members/public-aliases` | The public-alias store: `{ aliases: [{ pubkey, outcome, alias, outcome_at, last_attempt_at, last_attempt_ok }] }`. `outcome` is `alias` / `none_announced` / `not_in_graph`, or null when never definitively learned. Read separately by the roster so its failure degrades one column |
| POST | `/api/admin/members/public-aliases/refresh` | Button-driven gossip lookup of every roster pubkey (channel peers ∪ subscription rows), at most 4 in flight, each with the 10s gossip deadline. Returns `{ ok, total, alias, none_announced, not_in_graph, failed }`; `409 refresh_in_progress` if one is already running. Never writes `contacts`. Confirmation: EXEMPT |
| GET | `/api/admin/members/private-names` | The treasury's store of members' Bitcorn-level names: `{ names: [{ pubkey, name, signed_at, received_at }] }` — each sent by the member under its own signature on `/api/subscription/token`, then verified, validated and blocklist-checked. `signed_at` is the challenge timestamp that signed it. 500 `private_name_read_failed`. Read separately by the roster so its failure degrades one column. A read — GETs are not classified for confirmation |

**Admin — stablecoin rail (treasury-only, `assertTreasury`)**

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/admin/rail/fee-revenue` | Fees the router charged, in USDC, from this node's own copy of the settlements (`stablecoin/feeRevenue.ts`): `{ all_time, last_24h, freshness, basis: "delivered", fee_recipient_address, currency, decimals }`. Each total is `{ fee_units_raw, fee_human, gross_units_raw, gross_human, settlement_count }`. `last_24h` adds `from_at`: it counts the settlements whose block was made since then, 24 hours before this node's last good sync began. `untimed_count` of them have no block time here, and count by when this node read them, which is later: with any, the figure can be too high after the node was off, never too low. The totals mean nothing without `freshness`: under `never_synced` they are not zeros (§ How far the settlement history has been read) |

**Member liquidity (treasury-side) — removed 2026-10-13**

The treasury push routes under `/api/member-liquidity/*` were deleted by ruling D2 of `decisions/2026-10-13-dormant-money-paths-dispositions-d1-d4.md` (bitcorn-research). A POST to one is now refused as unclassified (400 `confirmation_required`); a GET falls through to 404. Steady-state member rebalancing is the Member Liquidity Advisor on the member node — see `/api/liquidity/*` above.

## Write Requests: JSON only, no cross-site browsers

**Every write — every `POST`, `PATCH` and `DELETE`, with or without a body —
must send `Content-Type: application/json`.** From the shell:

```bash
curl -sS -X POST http://localhost:3101/lnd/sync -H 'Content-Type: application/json'
```

`curl -X POST` alone sends no Content-Type, and `curl -d` alone sends
`application/x-www-form-urlencoded`; both are refused. Both checks run in
`handleRequest` before the body is read and before classification, so they
cover confirmed, exempt and unclassified routes alike:

- **403 `{ "error": "cross_site_refused" }`** — the request carries an `Origin`
  header that is not this node's own page (the same rule as CORS above: the
  address the request was sent to, and a private one). A request with **no** `Origin` — server-to-server, `curl`,
  the treasury's own token self-mint — is not affected.
- **415 `{ "error": "unsupported_content_type" }`** — the media type is not
  `application/json`. A `charset` parameter and any capitalisation are fine; a
  missing Content-Type is refused.

A write that passes both checks and is classified (confirmed or exempt) then has
its body read once, capped at **1 MiB: over it, 413 `{ "error": "body_too_large" }`**
and no handler runs. No route takes a larger body; the Daybreak editor's proxy
caps its own at 32 KiB. A body that is not JSON, or is JSON but not an object
(`null`, a bare number or string), is 400 `{ "error": "invalid_json", "detail":
"This request couldn't be read, so nothing was done." }`, on every route, and no
handler runs. An empty body passes on to the route.

Why: CORS stops a page reading a reply, not the request running. A browser sends
a `text/plain`, form-encoded, multipart or untyped `POST` cross-site *without* a
preflight, and the handlers parse the body as JSON whatever its type — so,
without this check, a page on any site could trigger every route exempt from
per-action confirmation, including bodiless ones that move funds. A JSON
Content-Type cannot be sent cross-site without a preflight, and the preflight
is answered by origin. Reads (`GET`/`HEAD`) and `OPTIONS` are untouched.

## Per-Action Confirmation (capital-moving routes)

Routes that move funds require an `x-bitcorn-confirm` header carrying a value
derived from **that same request's own consequential caller-supplied fields**.
The server recomputes it from what actually arrived and compares.

This proves PARAMETER KNOWLEDGE, not identity. It stops a blind scanner, a
replay carrying different parameters, and a mis-click. It does **not** stop an
in-page script or a determined caller on the tailnet — those are the
capital-guardrail layer's problem, not this one. There is no login, no stored
credential, and treasury reads stay open.

The route table and per-route field lists live in
`app/api/src/utils/action-confirmation.ts` and are the authority; the coverage
test re-derives which routes need this from the source and fails if the table
drifts.

**Value:** `sha256_hex` of the fields joined as `name=value&name=value`, in the
order the route's field list declares — not alphabetical, and not the order
they appear in your JSON. Numeric fields are normalised through `Number()`, so
`250000` and `"250000"` produce the same value. Text fields are hashed exactly
as sent, with no trimming. Boolean fields mirror the route's own `=== true`
test, so they hash as `true`/`false` — and the *string* `"true"` hashes as
`false`, because that is what the route acts on.

### Optional fields: absent and empty are different requests

| Case | Contributes | Example |
|---|---|---|
| **Absent** — key missing, `undefined`, or `null` | **nothing at all** | `{channel_id:"111"}` → `channel_id=111` |
| **Present**, any value incl. empty | always a token | `{channel_id:"111",is_force_close:false}` → `channel_id=111&is_force_close=false` |

Consequences worth knowing before you write a caller:

- **Omitting a field and sending it empty produce different confirmations.**
  A UI must hash **exactly what it sends**; it cannot omit a field from the
  hash while including it in the body.
- **Adding an optional field invalidates a confirmation computed without it.**
  That is deliberate — it is what stops a confirmation for a cooperative close
  being reused for a force close, or a fee ceiling being raised after the fact.
- **Adding an optional field to a route does not break existing callers** who
  never sent it, since absent contributes nothing.
- **An optional *number* that arrives empty is refused** (400), not hashed (no
  current route takes one; the rule is the mechanism's, pinned in its tests) —
  `Number("")` is `0`, and hashing that would read an empty field as a
  deliberate zero. An optional *text* field may legitimately be empty and
  hashes as the bare `name=`.
- **Required fields never take part in this**: absent or empty is always a 400.

**Shell idiom** — build the body, derive the value from it, send both. `jq -rj`
matters: `-j` suppresses the trailing newline, and hashing one would give a
value the server rejects. Optional fields need the conditional form shown below.

```bash
# POST /api/pay
BODY='{"payment_request":"lnbc1..."}'
CONFIRM=$(jq -rj '"payment_request=" + .payment_request' <<<"$BODY" | sha256sum | cut -d' ' -f1)
curl -sS -X POST http://localhost:3101/api/pay \
  -H 'Content-Type: application/json' -H "x-bitcorn-confirm: $CONFIRM" -d "$BODY"
```

```bash
# POST /api/admin/swaps/loop-out
#   fields: swap_request_id, then the quote's five ceilings (optional numbers;
#   send them), echoed from the quote response's `ceilings` object
# No address: the swap pays the treasury's own wallet, and a body that carries
# destination_address is refused.
# The ceilings are in the hash so a confirmation cannot be reused with
# raised fee limits; the server also refuses any that differ from the
# stored quote (ceiling_mismatch).
BODY='{"swap_request_id":"swap-ghi",
       "max_swap_fee_sat":835,"max_prepay_amt_sat":30000,"max_miner_fee_sat":1200,
       "max_swap_routing_fee_sat":2500,"max_prepay_routing_fee_sat":300}'
CONFIRM=$(jq -rj '"swap_request_id=" + .swap_request_id
                + "&max_swap_fee_sat=" + (.max_swap_fee_sat|tostring)
                + "&max_prepay_amt_sat=" + (.max_prepay_amt_sat|tostring)
                + "&max_miner_fee_sat=" + (.max_miner_fee_sat|tostring)
                + "&max_swap_routing_fee_sat=" + (.max_swap_routing_fee_sat|tostring)
                + "&max_prepay_routing_fee_sat=" + (.max_prepay_routing_fee_sat|tostring)' \
          <<<"$BODY" | sha256sum | cut -d' ' -f1)
# -> 93d76c7c03566e4de6593c5232d6c024f6c985caee5c2bc0d3d57f3405906d64
```

### `dry_run` is hashed on the two routes that accept it

`expansion/execute` and `rotation/execute` return a preview instead of acting
when `dry_run` is `true`. Nothing else in the body distinguishes a preview from
the real thing, so `dry_run` is part of the hash on both: **a confirmation computed for a preview will not execute, and one
computed for the real act will not preview.** Both directions return 409.

It is optional and hashed last, so a caller that never sends it is unaffected —
the confirmations from before this field existed are byte-identical.

Being a boolean, it mirrors the route's own `=== true` test: only the literal
`true` is a preview, and `"true"` or `1` hash as `false`, exactly as the route
treats them.

```bash
# POST /api/treasury/rotation/execute
#   fields: channel_id, is_force_close (optional boolean), fee_rate (optional
#   number in the table; see below), dry_run (optional boolean),
#   member_agreed (optional boolean: the other side agreed to pay the closing fee)
# is_force_close is in the hash because it changes WHAT HAPPENS, not just the
# cost: a force close pays on-chain fees now and timelocks the balance.
# fee_rate (sat/vB, the rate PROPOSED to the peer) is in the hash so a confirmed
# rate is the rate sent. The table marks it optional because the rule is
# conditional, and the ROUTE enforces it: required on a cooperative close,
# refused on a force close (400 fee_rate_not_allowed), not required on dry_run.
# A positive JSON integer up to 200, else 400 (invalid_fee_rate,
# fee_rate_required, fee_rate_above_ceiling).
BODY='{"channel_id":"842391119757312","fee_rate":3}'
CONFIRM=$(jq -rj '"channel_id=" + .channel_id
                + (if .is_force_close == null then ""
                   else "&is_force_close=" + (if .is_force_close == true then "true" else "false" end) end)
                + (if .fee_rate == null then ""
                   else "&fee_rate=" + (.fee_rate|tostring) end)
                + (if .dry_run == null then ""
                   else "&dry_run=" + (if .dry_run == true then "true" else "false" end) end)
                + (if .member_agreed == null then ""
                   else "&member_agreed=" + (if .member_agreed == true then "true" else "false" end) end)' \
          <<<"$BODY" | sha256sum | cut -d' ' -f1)
# fee_rate:3 (a cooperative close) -> fcf9fc7ae8a762277a5eada82e669a566432eaab370118d38c5d67b3c33a8696
# fee_rate:3 + dry_run:true        -> 6e47a50e6be0e0b1ac82c5ee828e8a2be189bbd861554843be3952be03604d7c
# The values below clear the GATE; without fee_rate the route then refuses a
# cooperative close (fee_rate_required). Force close and dry_run proceed.
# both absent                    -> 0dafc2024c1ae41d5a774d5b660d7dfb91bd1abf6507c4e5aa205d6b366c7a59
# is_force_close:true            -> 24857f591516de3f6b6ee5bac4e1b1477acee42ca29b042d001488afbccf1115
# is_force_close:false           -> c18ba191fb7e4cdcebc8b59d66e33a6ec00f6280769fd093f8d41ce8e5f7816f
# dry_run:true                   -> 865610b782bddee0fd6f1772d2b5c3053766357fe4b15d421c3ef0ebaad577ae
# is_force_close+dry_run both t. -> 1bea03555187896bad168a67b9bc009ec9c02e48999e24eb02c8dd86b77a3a31
```

```bash
# POST /api/treasury/expansion/execute
#   fields: peer_pubkey, capacity_sats, fee_rate (optional number in the table),
#   dry_run (optional boolean)
# fee_rate is optional in the table only because a dry_run preview sends
# nothing to LND and does not require it; the ROUTE requires it on every real
# open (400 fee_rate_required), a positive JSON integer up to 200.
BODY='{"peer_pubkey":"02b759b1552f6471599420c9aa8b7fb52c0a343ecc8a06157b452b5a3b107a1bca","capacity_sats":2000000,"fee_rate":3}'
CONFIRM=$(jq -rj '"peer_pubkey=" + .peer_pubkey
                + "&capacity_sats=" + (.capacity_sats|tostring)
                + (if .fee_rate == null then ""
                   else "&fee_rate=" + (.fee_rate|tostring) end)
                + (if .dry_run == null then ""
                   else "&dry_run=" + (if .dry_run == true then "true" else "false" end) end)' \
          <<<"$BODY" | sha256sum | cut -d' ' -f1)
# fee_rate:3     -> 24f1f9010819378f0a4c284387a6353ef8b92d905d6907c8003130ffb0cff700
# The two below clear the GATE; without fee_rate the route refuses a real open.
# dry_run absent -> 08fd5898f57826759cb81ecb19b3b5b52395f4b0b4323e24e03e7d34a1696aec
# dry_run:true   -> 9de7c20a804ed9c62070bc17aa96791c3a20c31b7f9e7140bc4588b5fb254618
```

```bash
# POST /api/member/open-channel
#   fields: capacity_sats, fee_rate (REQUIRED number), partner_socket (optional text)
# The gate refuses an absent or null fee_rate; the route refuses anything but a
# positive JSON integer up to 200.
BODY='{"capacity_sats":1000000,"fee_rate":3}'
CONFIRM=$(jq -rj '"capacity_sats=" + (.capacity_sats|tostring)
                + "&fee_rate=" + (.fee_rate|tostring)
                + (if .partner_socket == null then ""
                   else "&partner_socket=" + .partner_socket end)' \
          <<<"$BODY" | sha256sum | cut -d' ' -f1)
# fee_rate:3                      -> 14ab162e1b0b2fe77bb8a4c9a04ac2566361c7e4116314294aac48f50bd022f7
# fee_rate:3, partner_socket set  -> 0775b005a2423c261322873c38de1f4e7d5cabd5ff689ba17172f6bc174c2b0b
#   (partner_socket "1.2.3.4:9735")
```

```bash
# POST /api/treasury/rebalance/loop-out   (fields: channel_id, amount_sats)
# max_swap_fee_sats is sent below only to show an extra field is not hashed;
# the route no longer reads it (loop-fee-ceilings F6).
BODY='{"channel_id":"842391119757312","amount_sats":500000,"max_swap_fee_sats":5000}'
CONFIRM=$(jq -rj '"channel_id=" + .channel_id
                + "&amount_sats=" + (.amount_sats|tostring)' <<<"$BODY" | sha256sum | cut -d' ' -f1)
```

Only the fields a route's entry declares are hashed. `max_swap_fee_sats` above
is **not** one of them. `fee_rate` **is** hashed on all three open/close routes
(fee-estimates O5), so a confirmed rate is the rate sent. Sending extra body
fields is fine and does not change the value.

The hex values commented above are produced by these exact recipes and are
pinned as tests (`action-confirmation.route.test.ts`), so this documentation
cannot drift from the implementation without the suite going red.

**Responses**

- **400 `confirmation_required`** — header absent or empty, or a declared field
  is missing/empty so no value can be derived. Empty is rejected on both sides:
  an empty header never matches anything.
- **409 `confirmation_mismatch`** — a value arrived but does not match the
  parameters in this request. This is what a replay with changed parameters gets.

**Default-require.** Classification is default-require on mutations with a
derived exempt list, not opt-in on the capital routes. A mutation route that
matches neither table is refused with 400 `confirmation_required` rather than
waved through, so a newly added route fails closed until someone classifies it.

Reads (`GET`/`HEAD`), `OPTIONS` preflight, and `/health` are untouched by confirmation.

## Error Handling

- **400:** Bad request (invalid body or parameters), or `confirmation_required`
- **400 `ambiguous_path`:** any request, reads included, whose path (before `?`) holds a `.` or `..` segment, an encoded slash, dot or backslash (`%2F`, `%2E`, `%5C`, any case) or a raw backslash; refused before dispatch, because dispatch matches the raw path by prefix while the tunnel's Cloudflare WAF rule matches the normalized one (security swarm 2026-12-21, routes-1). The query string is not checked
- **403:** Forbidden (not treasury, or membership not active for pay), or `cross_site_refused` on a write — see Write Requests above
- **409:** `confirmation_mismatch` — see Per-Action Confirmation above
- **413:** Request body over the 1 MiB limit `handleRequest` applies to every classified write (`POST`/`PATCH`/`DELETE`), confirmed and exempt alike, before dispatch (security swarm 2026-12-21, inputs-1)
- **415:** `unsupported_content_type` — a write without `Content-Type: application/json`; see Write Requests above
- **421:** `host_not_served` — a request by a public name for anything but the three member routes; see Requests by a public name above
- **429:** Rate limit or capital policy violation
- **500:** Server or LND error. `internal_error` alone is also the answer when a route throws and nothing in it caught that; the cause is in the server log only (`utils/request-failure.ts`)
- **502:** Upstream (Cloudflare Worker or Loop) down
- **503:** Required env var unset (e.g. `COINBASE_WORKER_URL`)

Error body shape: `{ "error": "message" }`. Some endpoints include a machine-readable `code` (e.g. `coinbase_not_configured`) for UI mapping.
