# Architecture

## Mission

Bitcorn Lightning is a **Lightning Treasury Capital Allocation Engine** — not a wallet, not a UI product, not a generic routing node.

**Core objective:** Maximize risk-adjusted net sats by deploying capital into channels, rebalancing intelligently, enforcing strict capital guardrails, and tracking true profitability:

```
Net Sats = inbound + forwarding fees − outbound fees − rebalance costs
```

Rebalance costs are the treasury's Loop Out fees and, since migration 099, the network fees of the channels it opens or closes.

Economic truth > vanity metrics. Do not optimize for channel count, node size, or gossip presence.

### Architectural Roles

- **Treasury node** — capital allocator, channel provisioner, expansion authority, profitability engine, guardrail enforcer. Operates the routing hub and earns forwarding fees. Does **not** orchestrate steady-state rebalancing — that lives on member nodes.
- **Member nodes** — own their channel-side rebalancing decisions via the role-aware Member Liquidity Advisor (farmers run Loop Out, merchants run Loop In, both locally). Outbound payments are routed through forced treasury hops.

### Non-Negotiables

- Guardrails cannot be bypassed by automation
- Capital reserve floors must always be respected
- Deploy ratio limits must always be enforced
- Rebalance costs must always be accounted for
- Automation must be auditable and deterministic
- Safety > growth

## Hub-and-Spoke Topology

- **Treasury Node** (hub): Provides liquidity; has access to all treasury endpoints
- **Member Nodes** (spokes): Pay invoices via treasury channel
- **Node role** is computed on each sync cycle and stored in SQLite (`node_role` column)
  - `treasury`: pubkey matches `TREASURY_PUBKEY` env var
  - `member`: has active treasury channel
  - `external`: no treasury channel

`TREASURY_PUBKEY` is hard-coded in `docker-compose.yml` so all member installs get correct role detection without configuration.

## Sync-Driven State

A sync loop runs every 15s (`src/lightning/sync.ts`), pulling LND state into SQLite. One round runs at a time: a timer that fires while one runs starts no second, so a slow LND makes the next round late, not doubled. Wallet info, peers and channels are each read once per round. The database is the source of truth for metrics, guardrails, and membership. Live LND calls are only used for critical operations (payments, channel opens, apply fee policy).

The sync loop:
1. Fetches LND wallet info, peers, channels
2. Upserts current channels/peers and **deletes stale rows** (closed channels, disconnected peers) — keeps SQLite in sync with LND
3. Computes `membership_status` and `node_role`
4. Writes node info + history
5. Syncs confirmed inbound invoices
6. Paginates LND forwarding history: all of it the first time, then from an hour before the newest forward stored
7. Auto-cleans stale `requested`/`submitted` expansion executions older than 1h, and closes the app didn't see the end of: LND is asked, and the fee charged for one that never happened leaves the loss record
8. Asks LND for each pending receive no `payments_inbound` row matches (`reconcilePendingReceives`, `getInvoice`): a settled invoice gets its `payments_inbound` row (step 5 reads only LND's 100 newest invoices), a cancelled one (LND cancels at expiry) marks the row `expired`; then auto-settles inbound network payments by matching against `payments_inbound`
9. Settles pending sends against LND's own record (`reconcilePendingSends`, `getPayment`): a payment whose stream broke, or whose API process restarted mid-payment. Rows a payment call in this process is still paying are skipped
10. Treasury only: sets the saved routing fee on each active channel that hasn't had it (`applyFeePolicyWhereDue`, `lightning/fees.ts`): one opened since the last save, or one that save couldn't reach. LND is asked nothing while none is due; nothing happens while no fee was ever saved

After each round, one that failed too, the treasury scans for membership payments (`subscription/detector.ts`). The scan makes its own LND reads, so one failing read elsewhere in the round leaves no member without an answer.

## Member Public Alias

A member's public Lightning alias is set while LND runs, not in `lnd.conf`: `updateNodeAlias` (`src/lightning/lnd.ts`) calls ln-service's `updateAlias`, which needs an LND built with the `peersrpc` tag. LND forgets it at restart, so the alias is stored in `member_profile` and `reassertMemberAlias` (`src/index.ts`) applies it again when the API starts. It tries once per start; after a failure the next start, or saving the alias again, retries. An LND restart without an API restart therefore leaves the alias unapplied until then. The treasury's own alias comes from Umbrel/`lnd.conf`, and app code never touches it.

## Three-Layer Pattern

1. `src/lightning/` — LND gRPC integration via `ln-service`
2. `src/api/` — Business logic (treasury metrics, fees, liquidity health, rebalance)
3. `src/utils/` — Guards: membership, rate limits, capital guardrails, liquidity scoring

## Port Assignments

| Port | Purpose |
|------|---------|
| 3101 | User/Admin API (no login: LAN and tailnet only; published on IPv4 only; Umbrel-aware) |
| 3109 | Node-to-Node API — **reserved, no implementation** |
| 3200 | Web UI |

Do not reuse ports 3001 or 3009. Do not expose port 3109 via Umbrel app-proxy. **Port 3109 is reserved in `ports.ts` but has no implementation — the stub files (`hmac.ts`, `node-api.ts`) were removed 2026-05; the longer-term fate of the reservation itself is an open decision.** No N2N infrastructure exists; member liquidity coordination does not use 3109.

## Database

SQLite at `data/db/bitcorn.sqlite` (mounted at `/data` inside the API container; on Umbrel host: `/home/umbrel/umbrel/app-data/bitcorn-lightning-node/data/db/bitcorn.sqlite`). Migrations run automatically on API startup. Migrations must be idempotent. Never mutate schema manually.

To query the live DB, use the read-only command in `docs/DATABASE.md` § Querying the DB on Umbrel. `sqlite3` is on neither the host nor the API image.

See `docs/DATABASE.md` for the full migration and table list.

## Capital Guardrails

Before any channel open, `src/utils/capital-guardrails.ts` checks:
- Minimum on-chain reserve, after the channel's amount and its network fee. The fee is estimated from the chosen rate and the coins LND will spend (`estimateOpenFeeSats`); an open whose fee can't be estimated is refused. A preview (`dry_run`) that names no rate leaves the fee out
- Max deploy ratio
- Max pending opens
- Per-peer capacity cap
- Peer cooldown period
- Daily expansion limit
- Daily total deploy limit

**Network fees.** An open is charged to the cost ledger before it is sent, at the estimate above, and refused with 429 when it would reach `max_daily_loss_sats`. A close is charged the same way when the treasury opened the channel (`fee_rate` × 192 vB; a force close: the commitment transaction's own fee); when the other side opened it, that side pays and nothing is charged, but a close is still refused once the limit is reached. Each sync round puts the transaction's real fee in place of the estimate (`settleChannelFees`, `src/utils/loss-cap.ts`): LND's own figure for an open, the capacity less what the closing transaction pays out for a close. A failed attempt gives its charge back unless LND shows it started or does not answer. Not counted: opens and closes made before migration 099 or outside the app, a member closing a channel the treasury opened, and the later transactions that bring a force close's money home.

**Opens to the treasury.** Its channel acceptor (`src/lightning/channelAcceptor.ts`) asks for 2 confirmations on every open it accepts, so the depth a member's page names doesn't depend on LND's own `bitcoin.defaultchanconfs`.

Returns 429 on violation. Policy stored in `treasury_capital_policy` (single row). A zero cooldown or reserve would switch that protection off: it is refused on writing, and migration 107 replaces one stored earlier. Read/write via `/api/treasury/capital-policy`.

**Subscription-receipt segregation (Path B / V8 fallback).** The on-chain subscription rail receives 50,000 sats / 30 days payments to per-member deposit addresses. Because `bitcoind` direct RPC is not available, the deposit addresses are LND-internal — created via `createChainAddress` and tagged with a per-member label of the form `bitcorn:subscription:<member_pubkey_short>` stored in `subscription.derivation_path`. Receipts therefore co-mingle with the LND hot-wallet balance physically, but are logically segregated by the address set.

The deploy-ratio guardrail must not see those receipts as deployable capital (subscription revenue is not channel-open reserve). `getDeployableChainBalance()` in `capital-guardrails.ts` reads `getLndChainBalance()` and subtracts the sum of unspent UTXOs whose address is in `subscription.deposit_address`. Only the deploy-ratio numerator uses this helper; display, audit, and other read paths keep using the unfiltered balance. An admin "sweep" action (planned, not in v1) is the explicit moment a subscription receipt becomes deployable: once swept to a non-subscription address, it disappears from the helper's exclusion set.

**A payment the wallet has spent already.** LND may spend a member's payment on a channel or a send as soon as it confirms, and then leaves it out of its coin list. So the 15s deposit scan (`subscription/detector.ts`) also reads the raw transactions of each new block (`subscription/spentDeposits.ts`) and counts such a payment by the same rules: once per `(txid, vout)`, from its block's time, at the prices that counted then. The mark of how far it has looked (`subscription_deposits_seen`) moves only when nothing is waiting, so a payment is looked for again after an outage or in a restored copy. What was spent uncounted before migration 110 is not looked for.

**Subscription scope is lane-bound.** Only channels whose lane purpose is `merchant_lane` or `farmer_lane` are in subscription scope. `external_peer` (curated list including ACINQ; also tag-matched as `external` / `external-peer`) and `unclassified` peers are exempt: backfill and member discovery create no `subscription` row for them, and there is no Tier 1/2/3 enforcement and no admin override surface. (Token issuance does not check the lane: any node that signs in at `POST /api/subscription/token` without a row gets one, at `prepay`, within the hourly limit on newcomers, `subscription/signUpLimit.ts`.) The lane-purpose check lives in `app/api/src/subscription/lanePurpose.ts` and is invoked at backfill, at per-tick member discovery in the detector, and as defense-in-depth at Tier 3 close-execute time. The Tier 3 scheduler refuses to issue cooperative-close (even in dry-run mode) against any peer whose lane purpose is not `merchant_lane` or `farmer_lane`, so the treasury's external routing channel (e.g., ACINQ) cannot be closed by the subscription enforcement path even if a stale `close_due` row somehow exists.

**Three-tier graduated enforcement.** Tier 1 (hosted-services lapse) attaches at the Cloudflare Worker via Ed25519-signed entitlement tokens issued by the treasury at `POST /api/subscription/token`. Members authenticate to /token with an LND-signed challenge (member proves control of their LND pubkey by signing a time-bounded string); on success the treasury returns a JWT scoped to `full` (tier `current`) or `payment` (every other tier). Worker-side validation (`cloudflare-worker/src/lib/jwt.ts`) verifies signature against `SUBSCRIPTION_PUBLIC_KEY` (a Cloudflare secret operators copy from the treasury's `/api/admin/subscription/public-key` endpoint), `exp`, `sub`, and `scope` per endpoint. Public endpoints (`/recommended-peers`, `/treasury-info`) bypass auth — members need them before having any token. The Daybreak member read (`GET /daybreak/edition`) is subscriber-base: any valid entitlement token is admitted, whatever its scope, because Daybreak is subscriber-base by Ethan's decision of 2026-09-24. HMAC-gated treasury writes (`/valuation/manual`, `/valuation/refresh`) keep their existing HMAC contract — token auth and HMAC are orthogonal mechanisms per spec §6.6. A third, separate mechanism covers the Daybreak drafting agent: `POST /daybreak/draft` is **bearer-secret-gated** — Radar presents `DAYBREAK_DRAFT_SECRET` (a Worker secret only, never on a member node) as `Authorization: Bearer`, compared in constant time before the body is read. A member's entitlement JWT in that header is simply a wrong secret there; the route is neither JWT- nor HMAC-gated, and it writes only the next due date's draft. Tier 2 (routing-privileges lapse) is not enforced: Lightning payments work in every tier, before the first payment included. Its gate read the node's own `subscription` row, which no node ever has, so it never refused anyone and was deleted (ruled 2026-12-22); a real one would be its own build. The tier names stay: scope, banners and Tier 3 read them. Tier 3 (cooperative-close scheduler) runs every 5 minutes by default; ships in dry-run mode in Stage 3 (structured-logs "would_close" events without calling `CloseChannel`) and promotes to live in Stage 6 after a ≥60-day observation window. Tier 3 is env-flagged (`SUBSCRIPTION_TIER3_LIVE` default false). `SUBSCRIPTION_TIER3_LIVE` only labels Tier 3's logs ("LIVE"/"DRY-RUN", `is_dry_run`): no close call exists on any Tier 3 path yet, so setting it closes nothing. Members learn whether Tier 3 can close from the status response's `close_enforcement` (`CLOSE_ENFORCEMENT` in `tier3Scheduler.ts`, `"dry_run"` until Stage 6 sets `"live"` in the change that adds the close call).

**Entitlement-token lifecycle.** Every node (treasury and members) runs a 12-hour token-refresh scheduler that POSTs to `/api/subscription/token` and caches the JWT in `subscription_local_token`. The 12h cadence overlaps the 24h token validity halfway — a temporary treasury-unreachable window during a refresh doesn't invalidate the node's cached token. A try that fails is repeated about every 10 minutes until one works, at a start (after two quicker ones) and later. On the treasury, the /token endpoint's self-mint carve-out issues a full-scope token for the treasury's own pubkey unconditionally (treasury isn't a subscriber but still needs to authenticate its outgoing Worker calls). The Auto-Buy scheduler reads the cached token's `scope` locally as its entitlement gate (powerlaw-dca R2, R18: `autoBuy/entitlement.ts`, a product gate, not a security boundary — the node keeps the row itself); it no longer reads `/valuation/current`. On member nodes, the treasury API URL is resolved in precedence order: (1) operator-set `TREASURY_API_URL` env on the member, (2) Worker discovery via the `api_url` field of `/treasury-info` (treasury operator publishes once via `wrangler secret put TREASURY_API_URL`), (3) when the Worker gives no answer, the kept address (`subscription_local_token.treasury_api_url`): the last one from which an answer signed with the treasury key in the release arrived, (4) failure with a `transport_error`. So a Worker outage costs nobody their membership, and an address where the treasury doesn't answer never replaces one where it did. Before a member's node keeps a token it checks it (`checkIssuedToken`, `subscription/jwtVerify.ts`): for this node, not run out, and signed with the treasury's key as the Worker names it in the same refresh. A refused one leaves the token held so far and is tried again about 10 minutes later. When the Worker names no key (it is away, or `TREASURY_API_URL` is set on the node), the signature is not checked: a key kept from earlier may be the treasury's old one, and refusing on it would lock the member out. If the treasury's key changed and the Worker still names the old one, members keep no new token until the operator publishes the new key; the Worker refuses those tokens as well. The Worker-discovery path is the production distribution mechanism — it sidesteps the Tailscale ACL asymmetry because the Worker is the common rendezvous point all nodes can reach, and a single operator action populates the URL for every member without needing SSH into customer-owned Umbrels. Token validation has no per-request callback to the treasury — the 24h lifetime is the implicit revocation window, so a tier change mid-lifetime takes up to 24h to propagate. This is by design per spec §6 ("Short lifetime gives revocation without a denylist or per-request callback").

## Liquidity Management

Steady-state rebalancing in Bitcorn is **member-driven and role-aware**, not treasury-coordinated. Each member self-services their channel based on their declared role: farmers run Loop Out (clearing accumulated local balance), grain merchants run Loop In (refilling depleted local balance). The treasury reserves treasury-side rebalancing for provisioning, external-inbound maintenance, and edge cases — not steady-state operation.

Channels are **provisioned asymmetrically** by role: merchants get high outbound capacity, farmers get high inbound capacity. Rebalancing operations restore this provisioned asymmetry rather than flattening the channel toward 50/50.

Imbalance ratio: `local / (local + remote)`. Classifications: `healthy`, `outbound_starved`, `critical`.

### Member-Side Liquidity Advisor (steady-state)

`src/memberAdvisor/` — runs locally on member nodes every 15 minutes; **skips treasury nodes**. This is the active rebalancing intelligence for steady-state operation; the treasury does not coordinate it.

Classifies treasury channel into 5 states by member-local %:
- `healthy` (30–70%)
- `send_heavy` (>70%)
- `send_saturated` (>85%)
- `receive_heavy` (<30%)
- `receive_exhausted` (<15%)

Urgency escalates on consecutive non-healthy runs.

**Role-aware recommendations**: `channel_role` stored in `member_liquidity_advisor_config` (migration 032), defaults to `'unknown'` — never silently auto-classified.
- **Merchant**: low outbound → Loop In; undersized (< 2M) or 3+ exhaustion runs → channel upgrade
- **Farmer**: high local → Loop Out; undersized (< 1M) or 3+ filling runs → channel upgrade, which says to withdraw while the connection is full and a withdrawal is possible now
- **Unknown**: prompts user to set role via Settings

**Close/reopen is never recommended** — Loop In/Out are the normal maintenance path. Each member node ships its own `loopd` sidecar since v1.8.0, so members can execute Loop In/Out locally without treasury involvement.

### Member Loop In (merchant refill)

Since v1.8.0 every node — treasury, merchant, farmer — ships its own loopd sidecar (see `bitcorn-lightning-node/docker-compose.yml`). Between v1.8.4 and v1.18.9 that sidecar was litd running Loop as an integrated subserver, a detour forced by a broken upstream ARM64 image; it is standalone loopd again, from the Bitcorn-published image. Either way the capability is the same and predates the detour: this is what enables *member-side* Loop In, where a merchant uses their own on-chain BTC to restore local Lightning balance on the merchant↔treasury channel.

**Physical flow in the leaf topology:**

```
1. Merchant loopd → Loop server: "swap X sats in"
2. Loop server → returns on-chain HTLC address
3. Merchant on-chain wallet → HTLC address (on-chain tx)
4. Loop server → generates Lightning invoice for merchant
5. Loop server pays invoice via public Lightning routes:
     Loop server → [routes] → TREASURY (external channel)
                                → treasury↔merchant channel
                                  → MERCHANT (local balance ↑)
```

**Dependencies for success:**
- **Treasury inbound on external channels** — the Loop server's invoice payment must reach treasury. If treasury has no remote liquidity on ACINQ/etc., Loop In fails. Treasury-side Loop Out (described below) maintains this inbound as a steady-state plumbing concern.
- **Treasury-local on merchant channel** — treasury must have sats to push across treasury↔merchant. Automatic after merchant has been spending (every merchant payment moves sats to treasury's side of that channel).

**Feedback loop:** Merchant spending naturally accumulates treasury-local on the merchant channel. That's exactly the pool a later Loop In draws from to restore merchant-local. The only external dependency is treasury's inbound on public channels.

**Distinction from treasury-initiated Loop In:** Treasury running Loop In for its own inbound is a DIFFERENT flow that was removed in v1.7.1 (treasury uses Loop Out on external channels instead). `/api/admin/swaps/loop-in` correctly returns 410. Member-side Loop In is a separate flow with its own endpoints.

**When channel lifecycle is the fallback:** If a merchant channel is structurally broken (low ROI, operational issues) or the merchant lacks on-chain BTC entirely, channel rotation/replacement is the backstop. See `docs/plans/2026-03-24-merchant-channel-lifecycle.md`.

### Member Loop Out (farmer cash-out)

Farmers accumulate sats on their local side as they receive payments for commodities. The Member Liquidity Advisor recommends Loop Out once member-local exceeds the threshold; the farmer's own loopd executes the swap, restoring the channel toward its provisioned inbound-heavy shape. Same per-node loopd architecture as merchant Loop In above; Loop Out's mechanics (250k min, ACINQ in-flight cap, prepay-is-not-a-fee) are documented in `docs/LOOP_SETUP.md` and apply identically here.

### Treasury Push (removed 2026-10-13)

`src/memberLiquidity/` — the operator-approved keysend push from treasury to member — was deleted by ruling D2 of `decisions/2026-10-13-dormant-money-paths-dispositions-d1-d4.md` in bitcorn-research, together with its `/api/member-liquidity/*` routes, the `keysendPush()` primitive in `lightning/lnd.ts` and the Member Liquidity page. It had no data path: its detection function went with the cluster engine (2026-05), so its recommendation list was always empty. Its tables (migration 026) are kept, orphaned by decision — see `docs/DATABASE.md`.

### Treasury Loop Out (external-inbound maintenance + edge cases)

Treasury-side Loop Out is **not** the steady-state rebalancing tool for member channels. Two retained uses:

1. **Maintaining external inbound** — Loop server payments returning to treasury during member Loop In flows must arrive over external channels (ACINQ et al.). Treasury Loop Out on those external channels keeps the remote liquidity available so member Loop In can succeed.
2. **Edge-case treasury rebalancing** — one-off operator-driven recovery if a treasury-side channel is misshapen.

Mechanical details (apply to both treasury-side and member-side Loop Out):

- Min swap: 250k sats; need ≥556k channel capacity (ACINQ caps `max_value_in_flight_msat` at 45% of channel capacity)
- Verified mainnet via Loop v0.31.8-beta
- Prepay (~30k) is an **advance on the principal**, counted toward the swapped amount, not a fee
- Net fee = swap_fee + miner_fee (~1–2k typical)

See `docs/LOOP_SETUP.md` for setup, configuration, and gotchas. The treasury never starts a Loop Out by itself: the scheduler that could was off on every node and was removed on 2026-12-28.

### Cluster Rebalance Engine v1 (removed 2026-05)

`src/rebalance/` housed the original three-lever rebalancing architecture (fee steering + circular rebalance + topology monitor) operating on per-peer clusters every 15 min. It was superseded by the member-driven role-based model (Member Liquidity Advisor above) and removed in 2026-05 — see `decisions/2026-05-28-dormant-subsystems-disposition.md` (D2 + D2b) in the bitcorn-research repo. The eight modules (`clusterState`, `feeSteering`, `pairSelector`, `cycleEnumerator`, `cycleScorer`, `rebalanceExecutor`, `topologyMonitor`, `rebalanceScheduler`) and the `GET /api/member-liquidity/clusters` endpoint that read from them are gone. The `CLUSTER_REBALANCE_ENABLED` env var is no longer read.

The associated tables (migrations 023–025) and `seeds/001_initial_clusters.sql` are **retained**. Their last reader, the `memberLiquidity` treasury-push code, was deleted 2026-10-13 (see Treasury Push above), so they now have no reader or writer and are kept by decision (`decisions/2026-10-13-dormant-money-paths-dispositions-d1-d4.md`). A drop migration was deliberately not part of either removal.

### Keysend Status

Keysend push as a *rebalancing tool* was disabled at v1.3.5 — it permanently transfers sats in a hub-and-spoke topology rather than rebalancing the channel. The corresponding module (`lightning/rebalance-keysend.ts`) was removed in 2026-05, and the treasury push — the last user of the `keysendPush()` primitive — was removed with that primitive on 2026-10-13 (D2 of `decisions/2026-10-13-dormant-money-paths-dispositions-d1-d4.md`, bitcorn-research). What remains is the member onboarding pre-flight, `GET /api/node/preflight`, which reads the local node's keysend feature bit via `isKeysendEnabled()` and sends nothing. The `member_keysend_status` table (migration 021) has no reader or writer and is kept by decision; the `MEMBER_KEYSEND_DISABLED` treasury alert that read it was removed the same day (D3).

## Lane Model

Channel purpose (stable) is separate from channel state (dynamic):

- **Purpose**: `merchant_lane` / `farmer_lane` / `external_peer` / `unclassified` — determined only by contact tags, never by balance heuristics
- **State**: computed from balance, interpreted through purpose lens

Treasury Channels page renders four sections (Merchant Lanes / Farmer Lanes / External Routing Peers / Unclassified) with consistent 6-column layout. Closing channels filtered out of lane tables (shown only in CLOSING section).

## Routing & Payments

- **Member payments forced through treasury channel**: `payInvoice()` auto-detects treasury channel via `TREASURY_PUBKEY` and sets `outgoing_channel`. Prevents members with direct peer channels from bypassing treasury (treasury earns nothing if member-to-member direct route is picked by LND pathfinding).
- **Network payments are invoice-based** (BOLT11). Two modes: Request Payment (create invoice + QR) and Pay Invoice (paste, decode, confirm, pay).
- **Settlement sync**: 15s sync loop matches pending receives in `network_payments` against `payments_inbound`. Auto-settles invoices. Pending sends are settled against LND's payment record the same tick.
- **Dual recording**: outbound network payments recorded in both `network_payments` and `payments_outbound` for rate limiting compatibility.

## Stablecoin Rail (BASE/USDC)

A parallel, non-custodial settlement rail between members, and between the treasury and a member, on BASE (Ethereum L2) using USDC, alongside the Lightning rail. Authoritative spec: `bitcorn-research/specs/2026-05-20-stablecoin-settlement-rail-v1.md` (plus the 2026-05-26 frontend-UX amendment). The `SettlementRouter` contract lives in the separate `bitcorn-stablecoin-rail` repo with its own test/audit gates. This section stays at flow level — the spec is normative for detail.

**Non-custodial by construction.** The member's own wallet (MetaMask, or the BitCorn wallet where it is on) signs `approve` → `settle` against the SettlementRouter — an atomic pass-through contract that never holds funds. No key custody, no server relay: the API and Worker only read chain state; neither can move member funds.

Three layers:

- **Browser ↔ BASE**: the wallet transacts with the chain directly. The Stablecoin page drives registration + settlement, in both shells: members, and the treasury since 2026-12-21, so its operator can pay a member in USDC. A node links one wallet, so the treasury's page shows its operator's. The member's page is gated on their membership; the treasury has none, so its page never reads the subscription status and is never gated. wagmi connections live in `RailScope`, which wraps each shell; only the rail uses them.
- **Worker = authenticated read-only RPC proxy**: public `/base/contract-info` plus allowlisted full-scope reads (`/base/contract-state`, `/base/balance`, `/base/events`). RPC URL and contract addresses are Worker secrets; no write methods are proxied.
- **API = sync + identity**: a sync loop (every 10 minutes, and once a minute while somebody looks) ingests `Settled` events through the Worker (64-block confirmation depth, and every block once more when it is 30 minutes old; one row per payment, however often it is read), caches wallet balances + router governance state, and derives the staleness signals behind the UI banners. Wallet↔member binding uses SIWE (EIP-4361; single-use nonce; EOA and ERC-1271 smart-wallet verification). Trust model matches the subscription endpoints: local-node-pubkey identity + CORS, not bearer roles.

**The BitCorn wallet** (`wallet/`, off unless a node sets `BITCORN_WALLET_URL`; never on the treasury, nor on a node that doesn't know yet whether it is): a member's own wallet contract, opened with a passkey at `wallet.bitcornlightning.com`, a page and server of its own. The node's page can't use a passkey (plain HTTP), so it opens that page, in a window on a computer and in the same tab on a phone, asks it to link, pay or send, and hears the answer. BitCorn pays its network fees, for members: the node trades its membership token for a ticket with the wallet's server, and the page passes only the ticket on. A payment may have left before anyone can see it on the chain, so the node writes each one down by its reference before it is asked for, and keeps it as "may have been sent" until the wallet or the chain settles it, whichever wallet is linked by then. `wallet/README.md` has the rules between the two, `wallet/SECURITY.md` what each side trusts.

**A payment from a contract wallet, for the one who is paid:** it is in their list like any other, "Received from" the payer's wallet address, with the same amount and fee, because the `Settled` event names that wallet and not who put the transaction on the network. Only on BaseScan does it look different: the transaction is from Coinbase's sender to the EntryPoint contract, and the payment is under its token transfers. One transaction can hold other people's operations too. A *send* (straight to an address, no fee) is no settlement: the one who is paid sees it in their balance only, as with any USDC transfer.

**Deployment status: live on Base mainnet** (chain 8453), with SettlementRouter v2 (blast-radius caps), deployed 2026-08-07. Its address ships with each release (`ROUTER_ADDRESS_BY_CHAIN`, `app/web/src/stablecoin/contract.ts`), and the page refuses to approve or send when the Worker names another. Every node gets the chain from `bitcorn-lightning-node/docker-compose.yml` (`BASE_CHAIN_ID`), and release builds of the web app need `VITE_BASE_CHAIN_ID` set. A local build of the web app, and an API run without `BASE_CHAIN_ID`, use Base Sepolia (testnet).

## Configuration

See `app/api/src/config/env.ts` — that file is authoritative for all env vars and defaults. `docs/LOOP_SETUP.md` documents Loop-specific vars. `CLAUDE.md` lists only the small handful that change behavior in ways not obvious from reading the code.

## Current Capabilities

The full per-version changelog lives in `git log`. Snapshot of capabilities currently shipped:

**Core treasury engine**
- Channel expansion engine with capital guardrails
- Loop Out (treasury-side, edge-case + external-inbound maintenance — see Liquidity Management above)
- Treasury metrics API, rebalance cost ledger (records all rebalance costs regardless of source, and the network fees of channel opens and closes), forwarding fee tracking
- Auto-cleans stale `requested`/`submitted` expansion executions after 1h

**Merchant/farmer lane model** — purpose stable from tags, state dynamic from balance.

**Role-aware liquidity advisors** — both treasury-side (push top-ups) and member-side (Loop In/Out recommendations).

**Member UI**
- `MemberShell` fetches role and renders role-aware sidebar (Cash Out for farmer, Refill Channel for merchant)
- Farmer dashboard: grain-bin gauge fills as earnings accumulate
- Merchant dashboard: outbound capacity remaining
- Withdrawal page: prominent Available Balance card, accurate fee display (net fee shown apart from the prepay, which is part of the withdrawal, not a fee), Max button with fee cushion

**Treasury UI**
- Dashboard: Node Balances → Fund Node → Bitcoin Price → Alerts → Treasury Revenue (forwarding fees / swap and channel costs / net revenue)
- Treasury Channels page with lane sections
- Treasury Peers page: connect by URI, onboarding guide, live peers table
- Treasury Settings page (max-width 720px): Routing Fee Policy + Capital Guardrails + Appearance
- Swap Operations page: Loop Out tab with visual channel picker (the treasury Loop In tab was removed; those routes answer 410)
- Network Topology graph (SVG hub-and-spoke, zoom/pan, role-colored)

**Charts & commodities**
- Bitcoin Price & Fair Value (Power Law): log scale, the fair-value line and one dashed line per buy-tier boundary (% of fair value), all computed from the model `GET /api/autobuy/model` serves; 2042 projection
- Price ticker strip: BTC (client-side Coinbase spot) + gold + corn + soybeans + wheat (~10-min-delayed front-month futures via Worker `/prices`, KV-cached 10 min)
- BTC Moving Averages (50/100/200-day)
- Corn-Bitcoin Price (Bushels/Bitcoin) — bushels per BTC, USDA monthly interpolated to daily
- Corn Moving Averages

**Stablecoin rail (live on Base mainnet)**
- USDC settlements between members, or between the treasury and a member, via non-custodial SettlementRouter: wallet-signed, SIWE-bound registration, event sync (see § Stablecoin Rail above)

**Other**
- Coinbase Onramp via Cloudflare Worker session token (see `docs/COINBASE_INTEGRATION.md`)
- Mobile-responsive navigation (hamburger under 768px)
- Contacts: CRUD address book with tag editor, sync-from-peers
- Network payments (invoice-based), forced treasury routing for member payments

## Future Direction

Channel-level ROI scoring, peer profitability ranking, yield-driven capital reallocation, fully autonomous LSP behavior.
