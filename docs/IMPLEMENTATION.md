# Implementation Notes

Where things live. For architecture and data flow, see `ARCHITECTURE.md`.

## API — Key Files

| File | Purpose |
|------|---------|
| `src/index.ts` | All HTTP routes (raw `http.createServer`, if/else chain — NOT Express) |
| `src/lightning/sync.ts` | Main sync orchestrator (15s loop). `membership_status`'s "active" follows the hub rule (`getHubChannel`) over the channels just persisted, not the first treasury channel lnd lists (drive-mode P3) |
| `src/lightning/persist-channels.ts` | Channel + peer sync to SQLite (upsert current, DELETE stale); stores reserves, commit fee, commitment type, in-flight HTLC totals |
| `src/lightning/hubChannel.ts` | The hub channel, one definition for every site: largest active channel to the treasury, lowest short channel ID (numeric) between equals; `getHubChannelForDisplay()` falls back to the largest inactive for stats only |
| `src/lightning/memberOpening.ts` | A member's opening of their connection: written down before it starts, one at a time, answered within 55 s, its end recorded whenever it comes |
| `src/lightning/capacity.ts` | One capacity computation: room to send / room to receive from lnd's reserves; for a channel this node opened, room to send also subtracts lnd's fee headroom (derived from lnd v0.20.1-beta, never above what lnd sends); in-flight HTLCs reported, not subtracted |
| `src/lightning/payFeeLimit.ts` | Member payment fee limit (10 sats + 1%, exact in msat; members only) |
| `src/price/btcUsdCache.ts` | In-memory BTC/USD cache: 60 s background refresh, 2 s timeout, fresh/stale/none states |
| `src/lightning/lnd.ts` | LND client, TLS + macaroon setup |
| `src/lightning/pay.ts` | Pay invoice — pins `outgoing_channel` to the hub channel (`hubChannel.ts`) and, for members, sends `max_fee_mtokens` (`payFeeLimit.ts`) |
| `src/lightning/loop.ts` | loopd gRPC client (standalone loopd sidecar, port 11010) |
| `src/lightning/rebalance-loop.ts` | One treasury Loop Out over a named channel (`POST /api/treasury/rebalance/loop-out`), and its checks |
| `src/lightning/network-payments.ts` | Network payment business logic (create invoice, pay, history with `fee_state`, settlement sync); the pay pre-check against room to send; the read-only route query that explains a fee refusal; the already-paid / in-flight refusal; `reconcilePendingSends`, which settles pending sends against LND's `getPayment` on the sync tick; `reconcilePendingReceives`, which settles or expires pending receives against LND's `getInvoice` on the same tick |
| `src/autoBuy/scheduler.ts` | Auto-Buy's 15-minute tick: whose wallet the withdrawal address is (`checkWallet`), the due buy, whose account each buy is in (`stepCheckAccount`), the fills, a withdrawal the app stopped in (`stepFinishWithdrawal`), the weekly withdrawal, and its end |
| `src/autoBuy/exchange.ts`, `coinbaseProvider.ts`, `krakenProvider.ts` | One door to both exchanges, and what differs between them: account and order lookups, repeat protection, status words |
| `src/autoBuy/alerts.ts` | Pure: when an Auto-Buy notice is new, repeated or over; `ONE_EACH_TYPES` are never merged and end only with the member |
| `src/swaps/effectiveLimits.ts` | Pure: the stricter of env limits and loopd's terms, per direction (used by the advisor and `swapLimits.ts`) |
| `src/swaps/swapLimits.ts` | `GET /api/swaps/limits`: effective limits, daily remaining, Withdraw's `available_now_sats` and `always_stays` (what a withdrawal never takes, with its parts), Top Up's on-chain rule (`loopInOnchainRule`) |
| `src/swaps/swapReceipt.ts` | Pure: a completed swap's fee receipt (`receipt` on `GET /api/swaps/:id`) from the poller's stored loopd costs; no migration |
| `src/swaps/treasuryLoopOutGuards.ts` | The limits on every treasury Loop Out, the button's and the API route's (loss cap, floor, 50%, one running swap per channel, daily amount), and the lock that starts one at a time. Shown by both quotes, enforced in `initiateSwap` and `executeLoopOut` |
| `src/swaps/loopCallError.ts` | `LoopCallError`: thrown only at swapService's loop-provider calls (the Loop Out quotes, LoopOut, LoopIn); `message` is the raw daemon text. The member handlers answer it 502 `loop_failed` with `LOOP_FAILED_SENTENCE`, or `LOOP_UNCONFIRMED_SENTENCE` when loopd gave no answer (`loopdRefused()` tells them apart); the admin routes see the raw text, as before |
| `src/swaps/unconfirmed.ts` | Swaps that may have started without the API hearing of it: loopd's label per request, asking loopd for it, correcting the record, and counting them toward the daily limit |
| `src/swaps/loopOutUnavailable.ts` | Pure: the member Loop Out routes' `loop_unavailable` sentence, `loopAlertFor`'s `loop_out` copy built from a `lightning/loop.ts` daemon check |
| `src/swaps/memberFailureReason.ts` | Pure: the one known set of `failure_reason` values; on a member node a loop-out row's value, and its daemon-text event fields, pass if known, else `loop_failed`; `swap_initiated.server_message` is omitted |
| `src/swaps/swapOptions.ts` | Drive-mode P3: `GET /api/swaps/options` — Withdraw's / Top Up's option cards, exactly one recommended; R25's quote-based Withdraw maximum. Read-only (raw loopd quotes, cached ~60 s; no row, no probe) |
| `src/transfers/transferSettings.ts` | Drive-mode P3: the member's strategy and rails (migrations 074–079); NULL = the code default (`TRANSFER_DEFAULTS`); R16(2) floors and the US-Central day boundary as constants; validation |
| `src/transfers/transferSettingsRoutes.ts` | Drive-mode P3: `GET` / `PATCH /api/transfers/settings` (PATCH exempt from action-confirmation, R40(4)) |
| `src/transfers/minimumConnection.ts` | Drive-mode P3: the one minimum-connection formula, `ceil((F + S_min + K + Q + H + C) / (1 − 2r))`, both roles and strategies (R40(2)) |
| `src/transfers/memberMinimums.ts` | Drive-mode P3: the formula's live inputs for the settings page (role, hub channel, rate, Loop's minimum, the member's fee limit) |
| `src/transfers/feeSamples.ts` | Drive-mode P3: the read-only 6-block fee sampler (≤ every 10 min off the sync tick, 8 days kept) and `calmReading` (calm = estimate ≤ the 7-day median; `unknown` until 7 days of samples) |
| `src/api/onTheWay.ts` | The member's bitcoin that is in no confirmed balance and no open connection, each sat counted once from LND's own records; the member's Total |
| `src/api/nodeBalances.ts` | `GET /api/node/balances`' Lightning side: active-only `lightning_sats` plus `lightning_inactive_sats` (drive-mode P3) |
| `src/subscription/offlineMembership.ts` | A member's node while BitCorn gives no answer: keeps the last checked status, and decides whether its address and price may show |
| `src/swaps/running.ts` | Which swaps are still running, and the refusal of a member's second one in the same direction |
| `src/api/member-costs.ts` | `GET /api/member/costs`: payment and swap fees over the last 30 days, read-only |
| `src/subscription/confirmationTime.ts` | recredit-check: a deposit output's confirmation time (confirming block's header nTime) via tip → windowed `getChainTransactions` → header by hash (`getBlock` fallback), cached by hash; the detector credits from it, never the wall clock |
| `src/subscription/creditWaitAlert.ts` | recredit-check: the detector's uncredited-output snapshot and the pure `SUBSCRIPTION_PAYMENT_UNCREDITED` producer `getTreasuryAlerts()` calls |
| `src/subscription/creditPayment.ts` | The one writer of an on-chain credit (ledger row, `paid_through`, tier), in one locked transaction: the scan and `count-payment` run in two processes |
| `src/subscription/paymentInChain.ts` | Looks once per new block whether a payment counted lately is still in the chain, and the treasury alert when it is gone |
| `src/subscription/setAside.ts`, `src/cli/count-payment.ts` | Payments set aside below the price: the treasury alert, and the operator's command that counts one or leaves it |
| `src/cli/put-back-member.ts` | After a restore: the operator's command that gives a member who joined after the copy their address back, so that the scan counts what they paid; it writes no date |
| `src/subscription/firstLook.ts` | Whether the treasury may tell a member about its payments yet: 503 until the detector has scanned once with LND synced, so a restart on older records charges nobody twice |
| `src/db/safeCopy.ts` / `safeCopyChild.ts` | Treasury only: the checked copy of the database in `/data/db-copy`, hourly and soon after a new member, newest two good ones kept, and its `SAFE_COPY_OLD` and `SAFE_COPY_REFUSED` alerts; the child process copies and checks |
| `src/subscription/signUpLimit.ts` | The treasury's hourly limit on nodes it has never seen, in total and per internet connection, at `POST /api/subscription/token`; members, nodes with a channel and Contacts are never held up |
| `src/subscription/pendingPayment.ts` | Drive-mode R45: `GET /api/subscription/pay-from-node/pending` — the newest active pay-from-node send marker (migration 073) or null; reads this node's database only, never fetches the treasury, never clears a marker |
| `src/fees/paymentFeeRate.ts` | This node's fee source (`GET /api/fee-estimates`) and the one rate a membership payment is quoted at and sent at: that source's six-block option, never under LND's own minimum, or no rate at all, and then nothing is sent |
| `src/subscription/oldRefusedMarkers.ts` | Releases a "payment sent" marker that 1.18.35 to 1.18.54 kept although LND had refused the send, from LND's exact answer in the active auto-pay alert; each auto-pay tick |
| `src/api/treasury.ts` | Aggregate treasury metrics |
| `src/api/treasury-liquidity-health.ts` | Per-channel liquidity assessment |
| `src/api/treasury-channel-metrics.ts` | Per-channel profitability and payback |
| `src/api/treasury-expansion.ts` | Channel expansion execution audit (`treasury_expansion_executions`); settles an open left unfinished for an hour by asking LND, its fee in the loss record too. `treasury-rotation.ts` does the same for a close |
| `src/api/closedChannels.ts` | The real network fee of each closed channel, from LND's own records (Channels page, treasury) |
| `src/utils/capital-guardrails.ts` | Pre-expansion policy enforcement |
| `src/config/env.ts` | All environment variables with defaults — authoritative |
| `src/memberAdvisor/channelClassifier.ts` | Member-side: classifies treasury channel state (5 states × 3 urgencies) |
| `src/memberAdvisor/loopAvailability.ts` | Member-side: checks Loop daemon availability and terms |
| `src/memberAdvisor/recommendationEngine.ts` | Member-side: role-aware recommendations (merchant/farmer/unknown). The "recommended minimum" is the one formula's live size (`advisorMinimum.ts`), not 032's stored 2,000,000 / 1,000,000 columns, which are no longer read (drive-mode P3) |
| `src/memberAdvisor/loopAlert.ts` | Member-side, pure: the Loop-unavailable alert per direction (`loopAlert` on `/api/liquidity/status`), four cases, rendered API-side so the unavailability reason stays internal |
| `src/memberAdvisor/liquidityAdvisorRoutes.ts` | Member-side: route handlers for `/api/liquidity/*` |
| `src/memberAdvisor/advisorScheduler.ts` | Member-side: 15-min scheduler (skips treasury nodes) |
| `src/api/coinbase-onramp.ts` | Coinbase Onramp for both routes: asks the Worker for a session token (bitcoin to the node's own address, or USDC / ETH on Base to the linked wallet), builds the page's URL, and maps every failure once (`onrampFailureFor`). Holds the bitcoin route's handler |
| `src/stablecoin/handlers.ts` | Stablecoin rail: member-facing `/api/stablecoin/*` route handlers (spec §8) |
| `src/stablecoin/siwe.ts` | SIWE (EIP-4361) message build + verification for wallet registration (EOA + ERC-1271 smart wallet) |
| `src/stablecoin/nonceStore.ts` | SQLite helpers for `siwe_challenge_nonce` (single-use challenge nonces) |
| `src/stablecoin/bitcornWallet.ts` | The BitCorn wallet's side of the node: whether it is on, the ticket for its page, the payments asked of it and the member's notes |
| `src/stablecoin/payeeNames.ts`, `names.ts` | The member's own names for addresses, where the BitCorn wallet is on. `names.ts` is a copy of `wallet/src/names.ts` |
| `src/stablecoin/staleness.ts` | Rail-specific staleness thresholds for the UI banner |
| `src/stablecoin/sanctions.ts` | OFAC's sanctions list: the 6-hourly read, the last good copy, and the check behind `/api/stablecoin/screen` and the wallet challenge |
| `src/base/sync.ts` | BASE sync loop (every 10 minutes, once a minute while somebody looks): `Settled`-event ingestion via Worker, each block read twice (`docs/API.md` § How far the settlement history has been read), balance + governance-state caching (spec §7) |
| `src/base/store.ts` | SQLite helpers for the BASE sync subsystem (cursor, events, caches) |
| `src/base/workerClient.ts` | Typed client for the Worker's `/base/*` endpoints |
| `src/base/staleness.ts` | Pure staleness-signal derivation from sync-loop timestamps |
| `cloudflare-worker/src/index.ts` | Cloudflare Worker thin router (Onramp, prices, valuation, treasury-info, `/base/*` — full endpoint list in its header comment) |
| `cloudflare-worker/src/handlers/base.ts` | Worker BASE proxy: public `/base/contract-info` + allowlisted full-scope reads |
| `cloudflare-worker/src/lib/baseRpc.ts` | Forwards allowlisted JSON-RPC calls to the upstream BASE RPC (secret URL) |

### Routing

`src/index.ts` uses `http.createServer` with an if/else chain. More specific paths (`/api/contacts/sync-peers`) must come **before** general ones (`/api/contacts`). CORS must include every HTTP method used — forgetting PATCH/DELETE causes preflight failures.

## Frontend

**Stack:** React 18 + TypeScript + Vite, react-router-dom v6.

**Design system** lives entirely in `app/web/src/styles.css`, dark and light themes. Key CSS custom properties: `--bg`, `--text`, `--amber`, `--green`, `--red`, `--mono`, `--sans`. What each colour may mean (red for errors only, blue for information, amber a mark and never a word) is in `docs/UI_CONVENTIONS.md` § Colors.

Key classes:
- Panels: `.panel`, `.panel-header`, `.panel-title`, `.panel-body`
- Stats: `.stat-card`, `.stat-value`, `.stat-label`, `.stat-sub`, `.dashboard-grid`
- Tables: `.data-table`, `.td-mono`, `.td-num`
- Badges: `.badge-green/.red/.amber/.blue/.muted`
- Buttons: `.btn`, `.btn-primary/.outline/.ghost`
- Forms: `.form-input`
- States: `.loading-shimmer`, `.empty-state`, `.alert.critical/.warning/.info/.healthy`
- Flow: `.fade-in`; a new treasury's first page: `.first-start*`
- Mobile (inside `@media max-width: 767px`): `.hamburger-btn`, `.sidebar-overlay`, `.sidebar-close-btn`, `.sidebar-mobile-header`, `.sidebar.open`

### Dual-Role Routing (`App.tsx`)

`useAppStatus()` fetches `/api/node` → branches on `node_role`:
- `"treasury"` → `AppShell` (treasury dashboard); but while the node says that no fee was ever saved (0 and 0, never applied), the setup page (`TreasurySetup`), at any address. A failed read is not "never saved": it gives `AppShell`, and the next visit asks again. Nothing is remembered in the browser
- any other role (`"member"`, `"external"`, `"unsynced"`, errors) → `MemberShell`

All non-treasury nodes get the same `MemberShell`. `MemberDashboard` handles the no-channel state contextually via a `ConnectToHub` form — no routing-level gate based on membership status.

### Web — Key Files

| File | Purpose |
|------|---------|
| `app/web/src/App.tsx` | Root router, both shells (AppShell + MemberShell), mobile hamburger state, all page stubs |
| `app/web/src/api/client.ts` | `apiFetch<T>` helper, namespaced `api.*` object, all types |
| `app/web/src/api/rate.ts` | `rateNote()`: the BTC/USD rate's state as one line of text ("Price as of …" when stale; one sentence when there is no rate) |
| `app/web/src/config/api.ts` | `API_BASE` constant |
| `app/web/src/styles.css` | Full design system |
| `app/web/src/components/BitcoinPriceGraph.tsx` | BTC/USD price graph. The big number is the node's own price (`rate`, from `useNodeRate.ts`, the page's one reading), or a dash without one; only the line is Coinbase's history, read by the browser (recharts AreaChart). On the treasury's dashboard it sits immediately beneath the headline numbers (CHART), on My Dashboard beside the member's bitcoin, as high as the boxes there. It measures its plot and fits the time labels to the width (X5); elsewhere the plot is `--d-chart-h` (480px) tall, `--d-chart-h-ph` (240px) on a phone (X5a, K4) |
| `app/web/src/onramp/onrampSession.ts` | `useOnrampSession()`: the two clicks of a Coinbase purchase — one request at a time with a 45 s limit, the 4.5-minute expiry checked against the clock, and where focus goes. `OnrampSteps.tsx` renders the shared parts, `onrampError.ts` words the failures |
| `app/web/src/components/AlertRow.tsx` | X3: a treasury alert as one compact row — icon, the server's heading (SH1), the detail in a closed `<details>`, an optional action. Used by the treasury dashboard |
| `app/web/src/components/pendingPayment.ts` | Drive-mode R45: `pendingPaymentView()` — whether "payment sent, waiting for confirmation" shows (hidden once a **verified** status shows the credit: the marker's txid, or a later `paid_through`; never on an unverified one) — and `pendingPaymentCopy()`, its words (sats only; "may have sent" with no txid) |
| `app/web/src/components/usePendingPayment.ts` | Drive-mode R45: polls the pending route while enabled (the Settings panel every 15 s while applicable; the dashboard banner every 60 s while a tier banner shows); fail-silent, keeps the last answer |
| `app/web/src/components/subscriptionBannerSlot.ts` | J9/J9a: the member dashboard's slot for the subscription banner — `top` for `routing_lapsed`/`close_due`, `info` otherwise |
| `app/web/src/components/loopFailureCopy.ts` | `loopFailureSentence()`: the member-facing sentence for a swap's `failure_reason` per direction — loopd's codes, Bitcorn's own, and a generic one; each money claim cited against loopd v0.33.0's source in the header. Withdraw and Top Up show it; the value the API sent stays in Technical details (on a member node, a loop-out row's is a known value or `loop_failed`, which reads "Bitcorn couldn't confirm this withdrawal.", also as the tracking panel's heading) |
| `app/web/src/components/PowerLawChart.tsx` | Bitcoin Power Law chart (log Y, the served model's trend and tier lines, 2042 projection) |
| `app/web/src/components/btcPriceOn.ts` | A day's Bitcoin price for the three Bitcoin charts: the bundled history, then Coinbase's last year, then the live price for today only; otherwise null, drawn as a gap |
| `app/web/src/components/MovingAveragesChart.tsx` | BTC 50/100/200-day MAs (1M/1Y/5Y/10Y); exports `computeMA` |
| `app/web/src/components/CornBitcoinChart.tsx` | Bushels-per-BTC ratio; exports `interpolateCornPrices` |
| `app/web/src/components/CornMovingAveragesChart.tsx` | Corn 50/100/200-day MAs; reuses `computeMA` + `interpolateCornPrices` |
| `app/web/src/components/CommodityPricesPanel.tsx` | Price ticker strip (BTC + gold + corn + soy + wheat) |
| `app/web/src/data/power-law-data.json` | ~10,000 daily entries, 2015-01-01 to 2042-05-31; bundled by Vite. Prices end 2026-02-20, and their source was never recorded: name one, with its terms, before refreshing them |
| `app/web/src/pages/TreasurySetup.tsx` | A new treasury's one setup page: the node, the fee in percent, the biggest channel. Saves the limits first, in one write, and the fee last; after an error it reads what the node has and says which half was saved |
| `app/web/src/components/biggestChannel.ts` | What "the biggest channel" changes: `max_peer_capacity_sats` and `max_daily_deploy_sats`, only as far as needed; and what the wallet must hold for it |
| `app/web/src/components/percent.ts` | A share in ppm shown and typed in percent, without rounding: the setup page's fee, Settings' share of bitcoin in channels |
| `app/web/src/pages/AutomaticTransfers.tsx` | Drive-mode P3, redesigned (R48, R50, R51, R59): member route `/automatic-transfers` (nav after Withdraw / Top Up). One question, two answers as radio cards ("Wait for low fees" / "Move sooner", merchant "Top up sooner"), committed only by the one Save, which shows only when the form differs from the server. The minimum connection size appears as one sentence, only where it blocks. Limits are collapsed behind "Change limits" (one dollar fee limit, the daily budget, the daily max, each with a hint), with "How this works" as a toggle. Amounts are tap-for-sats. No "Turn on": "Automatic transfers aren't switched on yet." Fetches for itself (no shell read) |
| `app/web/src/components/RadioCards.tsx` | Drive-mode's radio-card group (native radios in label cards), shaped like member-first-run-ui's proposed `Choice` so the page can move onto it |
| `app/web/src/components/TapAmount.tsx` | The interim tap-for-sats amount (the amount component spec §1 items 3–8), used on Automatic transfers only until member-first-run-ui ships the component; its formats are re-exported from `amount/amountDescriptor.ts` |
| `app/web/src/components/Choice.tsx` | member-first-run-ui's one option-card control: native radios in label cards, named by `label` or `labelledBy`, string values (fee pickers map lowercase keys to rates; Economy is `undefined`), an optional `cost` line that never splits. Used by the Settings theme chips, the channel role panel (whose "Save role" commits the draft, so choosing never writes), ConnectToHub's and TreasuryOpenChannelPanel's fee speed, and the close-channel fee rate |
| `app/web/src/components/amount/Amount.tsx` | The amount component: dollars with the sats always directly under them, smaller ("hero" `--t-3xl` over `--t-lg`, 31.5px over 17.5px, or "inline"); with no rate, sats alone. `NoRateNote.tsx` is the page's one "price isn't available" line, placed once per page, never per amount. Copy and formats in `amountDescriptor.ts`, drive-mode-owned. Built, not yet adopted on any page |
| `app/web/src/components/OptionCards.tsx` | Drive-mode P3: Withdraw's / Top Up's option cards from `GET /api/swaps/options`; a card only pre-fills the amount (the quote and confirmation are unchanged); over the fee limit, "Allow it this once" (UI only); with no price, one neutral sentence that the limit can't be checked (R59(2)) |
| `app/web/src/pages/Dashboard.tsx` | Treasury dashboard: headline (24-hour net, total capital, capital deployed), the price chart, alert rows, then Treasury Revenue, Balances + Fund Node, subscription and rail-fee tiles |
| `app/web/src/pages/MemberDashboard.tsx` | My Dashboard (look A, 2026-12-30). It reads everything once (`components/home/usePolled.ts`) and lays out the boxes of `components/home/`: all bitcoin with Buy Bitcoin, the price chart, where the bitcoin is and the costs; Your dollars, Auto-Buy and Grain today (`MoreBoxes.tsx`, `autoBuyView.ts`; what became of the last buy: `src/autoBuy/lastBuy.ts`); the connection last (`ConnectionBox.tsx`). On the first days the card `GettingStarted.tsx` stands in the total's place, by `firstSteps.ts`. See § Dashboards |
| `app/web/src/pages/WithdrawBitcoin.tsx` | Member Loop Out withdrawal — routes `/withdraw`, `/cashout` (farmer). `/refill` (merchant) routes to `RefillChannel.tsx`, the member Loop In page, which reaches `swaps/loopProvider.ts` through `swapService.ts`. |
| `app/web/src/pages/SwapOperations.tsx` | Treasury Loop Out tab, visual channel picker. (Treasury Loop In tab removed — those routes answer 410.) |
| `app/web/src/pages/Peers.tsx` | Treasury: connect by URI, onboarding guide, live peers table |
| `app/web/src/pages/Payments.tsx` | Invoice-based payments (Request Payment + Pay Invoice) with QR |
| `app/web/src/pages/Charts.tsx` | PowerLawChart + PriceTickerStrip + MovingAverages + CornBitcoin + CornMAs |
| `app/web/src/pages/Contacts.tsx` | CRUD address book with tag editor and sync-from-peers. Accepts `?pubkey=` to open the add form with the Node ID prefilled — the landing point for the admin roster's unidentified marker |
| `app/web/src/pages/Stablecoin.tsx` | Stablecoin page, `/stablecoin` in both shells (design A, MetaMask only; Ethan 2026-12-22): the balance with Send, Add USDC and Get paid, each opening in place; numbered steps for a new member; payments; the wallet on one line; fee and contract details folded away. `Stablecoin` (member) is gated on the subscription status, and a lapsed member keeps the menu entry; `TreasuryStablecoin` never reads it and is never gated. Spec §9.1 kept it off the treasury; superseded 2026-12-21 |
| `app/web/src/stablecoin/RailScope.tsx` | Scoped WagmiProvider wrapper — keeps wagmi off the rest of the UI |
| `app/web/src/stablecoin/wagmi.ts` | Wagmi v2 config: Coinbase Smart Wallet / MetaMask / WalletConnect; default chain from `VITE_BASE_CHAIN_ID` |
| `app/web/src/stablecoin/contract.ts` | SettlementRouter + USDC bindings (the router's limits included); amount parsing and formatting; BaseScan URL helpers. Our router's address per chain ships with the release; the one read at runtime must match it (`submitGuard.ts`) |
| `app/web/src/stablecoin/client.ts` | Rail HTTP client extensions (`/api/stablecoin/*`) |
| `app/web/src/stablecoin/pendingStore.ts` | Pending-settlement localStorage adapter (frontend-only Pending state) |
| `app/web/src/stablecoin/submitGuard.ts` | The send form's pre-flight guard, for both wallets: entitlement, the connected account is the linked wallet, the payment contract is the release's own, inputs (an address whose capitals don't fit is refused, and so is the linked wallet's own, `address.ts`) |
| `app/web/src/stablecoin/settleFlow.ts` | The send path as a runner over injected wallet/RPC calls: one run at a time; the sanctions check, BitCorn's fee, funds and the contract's limits (read from Base) before any wallet prompt; the fee once more just before the payment: another rate than the page showed, or one that can't be read, sends nothing, because they would get another amount than was typed; no settle whose estimate reverts; Cancel and a time limit on each wallet prompt; a late settle hash still recorded; an earlier try that may have gone, by either wallet, is looked for twice, and an unclear wallet error is never reported as unsent. A wallet with 0 ETH pays only by the one request, only with MetaMask (which takes its fee in USDC), with 0.25 USDC spare, and only after the page showed that fee |
| `app/web/src/stablecoin/useSettle.ts` | The send wired to the member's wallet: supplies settleFlow's calls and says what is happening. With `components/ApproveInWallet.tsx`, MetaMask's way of approving. It keeps the record of tries (`unclearTries.ts`) and asks about both wallets before the payment |
| `app/web/src/stablecoin/unclearTries.ts` | Payments that may have gone, one entry per wallet request: the same payment isn't sent again until the node's last look at Base must have found the first. The same bill to the same address is the same payment, whatever the note, until the member says that it is another one; two amounts that BitCorn's fee can make of one bill count as the same (`sameBill`), so a try from before the fee went on top holds the bill too. The member's word that it didn't go starts that wait for a request the wallet never answered, and is the way out when the node stays behind. A second try with the same note keeps the first one's reference; one with another note has its own, since that may be another invoice. A row in the list, a retry's hash or the member's answer settles the tries with that reference and no others. The page says nothing was sent only of the try at hand. How far the node has read goes by the time of its last block, read from Base by the page (two reads, only when a payment may already have gone), never by a count of blocks. The list can lack a payment for good (the first reading of a block can miss one, and the second comes half an hour later), so not being in it isn't enough: the paying wallet must also have no code, and have sent nothing since it was asked but what this page itself sent: its approvals and other payments, known by their nonces (one read before every payment, for 3 s at most; two more at the check, and one for each of the page's own when the count moved). A read that fails is tried again for a few seconds, since Base's public address is many servers and some lack the newest block; then the page says that it can't check, which is neither proof nor a question. Without proof, or with another wallet linked now, only the member's word lets it go again, or ends it. Its waits have room for `BASE_CONFIRMATION_DEPTH` 64 and the 60 s sync; change them together |
| `app/web/src/stablecoin/useUnclearTries.ts` | That record for a component, read again when this tab or another changes it |
| `app/web/src/stablecoin/twoWallets.ts` | One bill and two wallets: a payment by another wallet of the member's that may have gone, or went in the last four weeks, holds the same bill on either form, with one question for all of them; so does a list of them that was never read. The amounts for one bill can differ by BitCorn's fee (another rate, or a MetaMask payment from before the fee went on top), so up to 1% and a cent apart counts as the same. `paidBefore`: the same bill paid by this very wallet in the last three days, from any browser, which warns and doesn't hold |
| `app/web/src/stablecoin/browserStore.ts` | localStorage for `pendingStore.ts` and `unclearTries.ts`, in memory when the browser has no room or refuses |
| `app/web/src/stablecoin/components/EarlierTry.tsx` | The warning about such a payment, from when it can be sent again, and the questions before the member's word counts (it went, it didn't, it is another payment). It names the try that is asked about, and says what an answer does, which is less when another try holds the payment too. On MetaMask's form and on the BitCorn wallet's |
| `app/web/src/stablecoin/useBitcornWallet.ts` | The BitCorn wallet wired to the page, null where it is off: the one client for its window, what was last asked of it, and the payments that may have been sent |
| `app/web/src/stablecoin/walletTrips.ts` | What may be said after the wallet's answer or its silence: a payment is unsent only when every request ever made for it is over, by the wallet's own no or a window closed before anything left, and the wallet, or the node's list once that is whole for long enough, answers for all of them; and what may still be said of that once another tab has asked again |
| `app/web/src/stablecoin/askedHere.ts` | The payments this browser asked the BitCorn wallet for, in all its tabs: how often, the last time, through which router, and which of those requests are over or answered for by the node's list. The one check behind "Nothing was sent" |
| `app/web/src/stablecoin/moves.ts` | Money moved out of the BitCorn wallet or brought in from MetaMask, by its request's id, in this browser: what went, and what nobody has settled. Only the wallet's answer for that very request ends a doubt |
| `app/web/src/stablecoin/moneyNow.ts`, `useMoney.ts` | The balance on the BitCorn wallet's page: the network's or the node's, whichever is newer, less what has left and isn't in it yet |
| `app/web/src/stablecoin/amountTyped.ts` | `AMOUNT_TYPED`, the one constant that says whether the amount a member types is what they pay or what the other person gets, with both sums. One for both wallets, and for the treasury |
| `app/web/src/stablecoin/useBlockTimes.ts` | When payments happened: each block's own time, from the node (`block_made_at`), and where it has none from the network, read once and kept. Never worked out from a block's number: Base's blocks changed pace in 2026 |
| `app/web/src/stablecoin/useBitcornSettle.ts` | The send form's other way to pay (`Sender` in `useSettle.ts`): the checks when the check screen opens, then the wallet, straight from the tap |
| `app/web/src/stablecoin/tradeRef.ts` | `settle()`'s reference: new for every payment. With a note, and where the BitCorn wallet is off, its first half is the start of the note's keccak256; where that wallet is on, all of it is random. And whether the node's list of settled payments would have one by now (`complete_to`): how this page knows that a payment didn't go when the BitCorn wallet can't answer for every request. It never searches the network for one itself |
| `app/web/src/stablecoin/components/TakeOff.tsx` | "Remove from list" for a payment or a move nobody can settle, which says that it may still have gone, and the link to the wallet on BaseScan |
| `app/web/src/bitcorn-wallet/` | A copy of the wallet's own client (`wallet/client`, `wallet/src`), held to it byte for byte by `copy.test.ts`. Never edit it here |
| `app/web/src/stablecoin/usePayments.ts` | Settled payments from the node, plus the ones on their way from this browser (reconciled, and checked every 30 s for a revert). For the warnings about paying twice it reads back three days, however many payments that is, ten pages of 200 at most (`readOn` in `payments.ts`) |
| `app/web/src/stablecoin/payments.ts` | What the page works out from them: people this wallet has paid (only payments it sent), what is on its way, a new member's next step |
| `app/web/src/stablecoin/useConnectLinked.ts`, `metaMask.ts` | Connecting the linked wallet in this browser without a new signature; which connector is MetaMask |
| `app/web/src/stablecoin/settleBatch.ts` | "Approve and pay" as one wallet request (EIP-5792): the exact calls, whether the wallet can do it, which wallet errors allow the two-step flow, and the settle's real hash |
| `app/web/src/stablecoin/walletPrompt.ts` | Waiting on a wallet prompt (Cancel, 15 s hint, 2-minute limit) and wallet errors in plain words (4001, -32002) |
| `app/web/src/stablecoin/sanctionsCopy.ts` | The three sanctions refusals, word for word as approved; `components/SupportText.tsx` links their "Contact support" |
| `app/web/src/config/support.ts` | `SUPPORT_EMAIL`, the one support destination |
| `app/web/src/stablecoin/walletChain.ts` | The wallet's real network and the switch before the link's challenge and the send's first write |
| `app/web/src/stablecoin/revertClassifier.ts` | Maps `settle()` revert reasons to readable errors on the receipt-poll path |
| `app/web/src/stablecoin/components/` | Rail UI: linking a wallet (`LinkWalletStep.tsx` is MetaMask's; `BitcornWalletStep.tsx` puts the BitCorn wallet first where it is on), the numbered start (`GettingStarted.tsx`), Send with its check screen (`SettlementForm.tsx`), what the BitCorn wallet was asked and what became of it (`WalletTripPanel.tsx`), USDC straight out of it (`SendOut.tsx`), `PaymentsList.tsx`, `GetPaid.tsx`, Add USDC through Coinbase (`BuyOnBase.tsx`), the question both ask first when the linked wallet isn't connected in this browser (`WhoseWallet.tsx`), Manage and the fee details (`WalletLines.tsx`), stale/offline notices |
| `app/web/src/stablecoin/components/WalletHome.tsx` | The whole page for a member with the BitCorn wallet, or with none where it is offered: three buttons, payments, Manage. `MoneyForm.tsx` pays or moves money out; `NameIt.tsx`, `SavedNames.tsx` and `useNames.ts` are the names. A member linked with MetaMask keeps `pages/Stablecoin.tsx` and `SettlementForm.tsx` |

### Patterns

**API client:** All calls go through `api.*` methods in `client.ts`. Add new endpoints as `api.methodName: () => apiFetch<ReturnType>("/api/path")`. Types live in the same file.

**Contact name resolution:** `resolveContactName(pubkey, contacts)` in `client.ts` maps pubkeys to names with fallback to truncated pubkey. Pages that show one name per peer pass it `getContacts("named")`: the operator's own label, then the name the member set, then their public alias (`src/utils/peer-name.ts`, which the alerts and payment errors use too). Contacts itself reads `getContacts()`, the rows as saved. Used across ChannelsPage, ChannelRoiTable, PeerScoresPanel, RotationPanel, DynamicFeesPanel, and payment history. Reuses `truncPubkey` under the hood — do not duplicate the truncation logic.

**Formatting helpers need null guards:** `fmtSats`, `truncPubkey`, `resolveContactName` receive data from API responses and SQLite — all may be undefined/null. Always handle falsy inputs gracefully.

**3-column stat grids:** `dashboard-grid` defaults to `1fr 1fr`. Override inline with `style={{ gridTemplateColumns: "1fr 1fr 1fr" }}` when 3 cards are needed.

**`ConnectToHub`** (`components/firstRun/ConnectToHub.tsx` markup, `useConnectToHub.ts` behaviour, `connectToHubDescriptor.ts` literals; rendered by `MemberDashboard.tsx`): the connection is optional (R-140), so without one My Dashboard shows two quiet lines, and the form opens on "More about Lightning" or on `/dashboard?focus=connection`, the way there from other pages. Only when `treasury_channel` is null and no pending treasury channel opening. Polls `/api/channels/pending` every 15s — if a pending open to the treasury exists, shows "Channel Opening Submitted" instead of the form. Capacity presets (1M/5M/10M), formatted text input with commas + sats label, 100k minimum. Three peering states: green "Connected to hub" (direct LND peer check), amber "Hub address available — will auto-connect", or manual input.

### Layout Constraints

**Scroll:** `.app-shell` in `styles.css` uses `height: 100vh` (then `100dvh`), not `min-height`. This is intentional — it constrains the CSS grid to the viewport so that `overflow-y: auto` on `.main-content` and `.sidebar` triggers correctly. Changing to `min-height` breaks scrolling. The grid is two rows, `56px minmax(0, 1fr)` (`shellGrid.test.ts`); `minmax(0, …)` stops the sidebar's content height from pushing the shell past short windows.

**Top bar (4B/J10, by grid overlap):** the translucent `.topbar` keeps row 1; `.sidebar` and `.main-content` span both rows (`grid-row: 1 / -1`), so content scrolls *beneath* the bar. Their padding adds `--topbar-h` (56px, must equal row 1), and `.main-content`'s `scroll-padding-top` keeps focus moves and `scrollIntoView` below the bar. Translucency (`--chrome-bg`, `--chrome-blur`) is the bar's and the desktop sidebar's only, with solid fallbacks for `prefers-reduced-transparency` and for browsers without `backdrop-filter` (`shellChrome.test.ts`). `.main-content` uses `padding-bottom: 64px`; page content caps at `--d-maxw`, centred.

**Density:** sizes that vary with density read `--d-*` tokens from the DENSITY block near the end of `styles.css` (round 1's variant b; `densityTokens.test.ts`). A token lands with the PR that first reads it.

**Dashboards:** the treasury's (PR 6) is one `.dash` flex column, in this order: notice slots, `.dash-header`, the `.headline` numbers (H2 — the user's own money, first and largest), `<BitcoinPriceGraph />` immediately beneath (CHART), then `.dash-grid` (`--d-cols` columns, one on a phone). A headline number is a nowrap `.hl-num` with its unit as an atomic inline after it, so it never splits and "sats" drops below instead; on a phone the numbers stack, and nothing shrinks to fit (X1). The header class is `.dash-header`, not the app-wide `.page-header`. The treasury's alerts are `AlertRow`s below the chart (SH7).

My Dashboard (look A; styles.css, MY DASHBOARD) is the title, the notices, and two grids of the same twelve columns: `.home` (all bitcoin, the chart, where it is) and `.home-rest` (what is used beside it, the connection). On a phone, flex `order` puts `.dash-notices-info` (name prompt, `worker_lapsed`, a newer app) between the two, while `.dash-notices-top` (an old reading, `routing_lapsed`, `close_due`, cert expiry) stays above (J9/J9a). What to know before changing it:

- **The first days.** `firstSteps.ts` says of each step done, under way, next, or not known; what couldn't be read is never done. The card shows while the membership was never paid, or the node was never read, and goes after it was seen once with everything done (localStorage `bitcorn_getting_started`: `open`, `over`). Lightning is no step (R-140). While it shows, `MemberSubscriptionBanner` leaves the membership to it (`tierElsewhere`), so two boxes never say two things.
- **Four states for every box** (`usePolled.ts`): still reading, couldn't read, read, and old, which shows its age.
- **One statement for one fault:** while the node's Lightning app is silent, the connection box doesn't also say that the connection is down or that Loop is unavailable.
- **Amounts by role** (SH9, R27(1)): everybody sees what is in the connection (the local balance) and `room_to_receive_sats`; a merchant also `room_to_send_sats`, but not while the connection is down. Without a connection there is no such line, never a 0.
- **The chart keeps one key** in both layouts, so a change of layout never draws it anew.

`Dashboard.headline.test.tsx` and the `MemberDashboard.*.test.tsx` files hold the figures; no test holds the order or the layout. The page ends with one quiet line (`nodeLine.ts`, from `node_health` in `/api/member/stats`): Lightning's version, up to date with the network or not, last read; an old reading is only dated.

**Mobile (< 768px):** Sidebar hidden, hamburger in topbar slides sidebar in from the left (200ms ease) over a dark backdrop. Close via: X button, backdrop click, or any nav link. Both shells manage a `menuOpen` boolean, passed as `open`/`onClose` to their sidebar and `onMenuToggle` to `Topbar`. Both sidebars render one shared `Sidebar` component (items, the links after Buy Bitcoin, Settings' badge); member-only hooks stay in `MemberShell`. While a sidebar badge shows (Auto-Buy alerts, the subscription), the hamburger carries a mark in the higher severity's colour, and its accessible name says which (`menuMarkFor`). The phone drawer is solid, not translucent. `.dashboard-grid` collapses to single column, `.data-table` gets `min-width: 600px` (horizontal scroll), `.main-content` padding reduced. Desktop (768px+) is unchanged — CSS-only via `@media`.

### Fund Node Panel

Every "Fund Node" and "Buy Bitcoin" button (both dashboards, the sidebar, Top Up, the Membership panel) is `src/onramp/BuyBitcoin.tsx`; the Stablecoin page's Add USDC is `BuyOnBase.tsx`. Both run `src/onramp/onrampSession.ts`: the first click fetches, the second is a real link to Coinbase. See `docs/COINBASE_INTEGRATION.md` § UI Integration.

### Pending Channel Detection

Member dashboard polls `/api/channels/pending` every 15s. Detects pending opens to the treasury so "Channel Opening Submitted" state survives page reloads.

## Role-Based Access Control

Role is derived from identity + treasury channel state — **not** bearer tokens.

- **Public**: health, node info, channels, pending channels, member stats, channel open, contacts, sync-peers, exchange rate, network invoice/decode/payments/sync-settlements, liquidity status/history/config, coinbase onramp session, commodity prices (no role check on the node; the Worker behind it requires the node's subscription token, any scope), peers
- **Member** (active treasury channel): `POST /api/pay`, `POST /api/network/pay`
- **Treasury only**: all `/api/treasury/*` endpoints (metrics, fee policy, liquidity health, expansion, capital policy, rebalance Loop Out, peers)

See `docs/API.md` for the complete endpoint list and request/response shapes.

## Types and Config

- **LND types:** `app/api/src/types/ln-service.d.ts`
- **Node type:** `app/api/src/types/node.ts` (`NodeInfo`, `NodeRole`)
- **Frontend dependencies:** `react`, `react-dom`, `react-router-dom`, `recharts`, `date-fns`, `qrcode`
