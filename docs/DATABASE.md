# Database

SQLite (single file under `/data/db` in the container). Migrations run on API startup from `app/api/src/db/migrations/`, in filename order. Applied migrations are recorded in `migrations`.

Every write transaction waits until the disk has it (`synchronous = FULL`, `app/api/src/db/index.ts`), so a power cut can't undo a payment that was written down before it was sent. Each one costs a flush, 10 to 30 ms on a slow disk, also when it changes nothing: `INSERT OR IGNORE` into a table with `AUTOINCREMENT` still writes. A loop of writes goes into one transaction.

## Migrations Overview

| Migration | Purpose |
|-----------|---------|
| `001_lnd_node_info.sql` | Node identity and sync state (single row + history) |
| `002_channels.sql` | Channel list from LND (capacity, balances, active) |
| `003_peers.sql` | Peer list from LND |
| `004_add_block_drift.sql` | Block drift on node info |
| `005_add_treasury_flag.sql` | `has_treasury_channel` on node info |
| `006_add_membership_status.sql` | `membership_status` on node info |
| `007_payments_outbound.sql` | Outbound payment attempts (pay endpoint) |
| `008_payments_inbound.sql` | Confirmed inbound invoices (sync from LND) |
| `009_payments_forwarded.sql` | Forwarding history for routing revenue |
| `010_add_node_role.sql` | `node_role` (treasury / member / external) on node info |
| `011_treasury_fee_policy.sql` | Single-row routing fee policy and last-applied time |
| `012_treasury_expansions.sql` | Expansion recommendations log and execution audit |
| `013_treasury_capital_policy.sql` | Single-row capital guardrail policy |
| `014_rebalance_costs.sql` | Rebalance cost ledger (circular, loop_out, loop_in, manual) |
| `015_treasury_rebalance_executions.sql` | Audit log for rebalance runs |
| `016_channel_fee_log.sql` | Per-channel fee adjustment history (target/applied rates, classification snapshot). Written only by a route that is gone, so nothing writes or reads it now |
| `017_rotation_executions.sql` | Channel rotation audit log (capacity, ROI, reason, outcome) |
| `018_add_loss_cap.sql` | Adds `max_daily_loss_sats` column to `treasury_capital_policy` |
| `019_coinbase_onramp_sessions.sql` | Coinbase Onramp sessions table (code-audit-2 S7: the stored URL carried the session token and nothing read it). Dropped by `106` |
| `020_contacts.sql` | Contacts address book (pubkey UNIQUE, tags as comma-string) |
| `021_member_keysend_status.sql` | Tracks peers that reject keysend (24h skip window) |
| `022_network_payments.sql` | Invoice-based payment records (direction, status, USD, counterparty, memo) |
| `023_rebalance_clusters.sql` | Cluster definitions + channel membership (rebalance engine v1) |
| `024_rebalance_execution.sql` | Cluster engine execution tables: fee policy, events, runs, candidates, outcomes, pair history |
| `025_rebalance_topology_inventory.sql` | Topology monitor recommendations + treasury inventory snapshots |
| `026_member_liquidity_actions.sql` | Treasury-side member liquidity: recommendations, estimates, outcomes, config |
| `027_member_liquidity_advisor.sql` | Member-side advisor: channel classifications + advisor config |
| `028_advisor_min_channel_capacity.sql` | Adds `min_channel_capacity_sat` to advisor config (undersized-channel detection); no longer read |
| `029_swap_subsystem.sql` | Loop-based swap subsystem: `swap_requests`, `swap_executions`, `swap_events`, `liquidity_actions` |
| `030_swap_withdrawal_config.sql` | Adds `max_daily_withdrawal_sat`, `min_withdrawal_sat` to advisor config |
| `031_swap_egress_peers.sql` | Approved external peers for swap egress routing (operator-managed allowlist) |
| `032_channel_role.sql` | Adds `channel_role` to `member_liquidity_advisor_config` (merchant/farmer/unknown) |
| `033_valuation_manual_inputs.sql` | Local audit cache for the 8 manually-entered valuation metrics. Orphaned since powerlaw-dca removed the manual inputs (R8): nothing reads or writes it; left in place, not dropped |
| `034_coinbase_autobuy.sql` | Coinbase Auto-Buy: credentials (encrypted), config, runs (state machine), sweeps |
| `035_valuation_manual_calendar.sql` | Per-day calendar variant of manual valuation inputs (date-keyed upserts). Orphaned with `033` since powerlaw-dca |
| `036_member_subscription.sql` | On-chain monthly subscription: `subscription_policy`, `subscription`, `subscription_payment`, `subscription_pending_attribution` |
| `037_subscription_first_run_ack.sql` | Adds `first_run_acknowledged_at` to `subscription_policy` — Path B first-run gate |
| `038_subscription_scope_cleanup.sql` | One-shot cleanup of Stage 2 over-broad backfill — deletes `subscription` (+ sentinel `subscription_payment`) rows for `external_peer` / `unclassified` peers per spec §3.0 |
| `039_subscription_local_token.sql` | Singleton-row local cache for the node's entitlement JWT — Stage 4 token-refresh scheduler upserts here every ~12h |
| `040_subscription_local_token_payment_scope.sql` | Renames token scope `prepay` → `payment`; adds cached treasury-public-key columns (Stage 5a delta #2) |
| `041_lnd_channels_first_seen_at.sql` | Adds `first_seen_at` to `lnd_channels` — distinguishes subscription `not_yet_allocated` vs `missing` (§5.2) |
| `042_subscription_grace_days_fresh.sql` | Adds `grace_days_fresh` to `subscription_policy` — pre-payment grace window for signed-up-but-never-paid members |
| `043_member_base_wallet.sql` | Stablecoin rail: declared BASE wallet per member (`UNIQUE(member_pubkey)`, SIWE-verified binding) |
| `044_base_sync_cursor.sql` | Stablecoin rail: singleton high-water mark for the BASE sync loop (spec §7) |
| `045_base_usdc_balance_cache.sql` | Stablecoin rail: per-wallet USDC balance snapshots, upserted each sync tick |
| `046_base_settlement_event.sql` | Stablecoin rail: indexed `Settled` event log — one row per `(tx_hash, log_index)` |
| `047_base_contract_state_cache.sql` | Stablecoin rail: singleton SettlementRouter governance-state cache (feeBps, paused, feeRecipient) |
| `048_siwe_challenge_nonce.sql` | Stablecoin rail: single-use server-issued nonces for the SIWE wallet-registration challenge |
| `049_currency_adaptive_autobuy.sql` | Auto-Buy Phase 1: per-node USD/USDC spend-currency preference |
| `050_autobuy_alerts.sql` | Auto-Buy Phase 2: failure alerts with dedup, dismissal, and 30-day history |
| `051_member_profile.sql` | Member public Lightning alias (opt-in) + operator blocklist |
| `052_subscription_autopay.sql` | Subscription auto-pay: member-node-local renewal (opt-in config + alerts). A send-failure alert's `consecutive_count` and `updated_at` set the wait before the next try: an hour (`AUTOPAY_FAILURE_BACKOFF_MS`), and from the third failure a day (`AUTOPAY_DAILY_RETRY_MS`). It ends early once the wallet has enough. Its `context_json` holds the figures (while our own check finds the wallet short, brought up to date each minute without counting as a try), `nothing_sent` and `refused_by` (`check` / `lnd`). `AUTOPAY_FEE_ESTIMATE_FAILED` is no send failure: it says that a renewal has waited long for a network fee rate, and holds nothing |
| `053_base_sync_cursor_attempt_success.sql` | Stablecoin rail: splits "the BASE sync tick ran" from "the tick succeeded" on `base_sync_cursor`, so a dead event feed no longer reads as fresh |
| `095_base_sync_second_reading.sql` | Stablecoin rail: the BASE sync reads every block a second time once it is 30 minutes old. `base_sync_cursor.complete_to_block` is that reading's place; `chain_id` and `router_address` say whose place both are, and both start anew when either changes. `base_settlement_event` gets `chain_id` / `router_address` (NULL: stored before this) and `missing_since`: the second reading didn't find the row where it was stored. Such a row is never removed. A `log_index` below 0: the row's own one now belongs to another payment of its transaction (`base/store.ts`) |
| `096_subscription_price_change.sql` | A payment at the old price counts for 48 hours after a raise: `subscription_price_change` — every membership price that has been in force and from when (the first row, `old_price_sats` NULL, is the price found when the migration ran), written by two triggers on `subscription_policy`, so a migration, a change by hand and an older version of the app are all recorded. And on `subscription_pending_attribution`: `price_sats` (the price when it was set aside; NULL before this migration), `resolved_at` and `resolution` (`counted` / `left`). **An older version on this database** works as before: it ignores the record, measures every payment against today's price, and never counts a set-aside row again. The triggers go on recording under it |
| `054_autobuy_missed_interval_claim.sql` | Auto-Buy catch-up clamp: claim linkage for passed-over intervals (a separate nullable fact; `autobuy_runs.status` stays truthful) |
| `055_member_profile_bitcorn_name.sql` | Member Bitcorn-level name: `member_profile.bitcorn_name` (nullable; NOT the LND alias; stored on this node, and sent to the treasury on each token refresh under its own signature since 058/059) |
| `056_member_profile_bitcorn_name_set_at.sql` | `member_profile.bitcorn_name_set_at` (unix seconds) — companion to 055 |
| `057_peer_public_alias.sql` | Treasury's public-alias store: one row per roster pubkey (lowercased) holding the last gossip-lookup OUTCOME (`alias` / `none_announced` / `not_in_graph`) apart from the last attempt, so a failed lookup keeps the last good value. Written only by the treasury's refresh; never a contacts name |
| `058_member_private_name.sql` | Treasury's store of members' Bitcorn-level names (`member_private_name`): one row per verified pubkey (lowercased) — `name` (normalized, validated, not blocked), `signed_at` (the challenge timestamp that signed it), `received_at`. Written by the `/api/subscription/token` handler only from a STRICTLY NEWER `signed_at` (the ordering is in the upsert's `WHERE`); an absent name never clears a row. Treasury-written only |
| `059_member_name_status.sql` | Member-side record of the treasury's last `name_status` for the name this node sent (`member_name_status`: `name_sent`, `status` ∈ accepted/rejected/none). `name_sent` is load-bearing: Settings shows the rejected message only while it equals the current `bitcorn_name`. Member-written only |

| `060_swap_requests_quoted_swap_fee.sql` | loop-fee-ceilings: `swap_requests.quoted_swap_fee_sat` — the quote's swap fee, bound to loopd's `max_swap_fee` at execute |
| `061_swap_requests_quoted_prepay.sql` | loop-fee-ceilings: `swap_requests.quoted_prepay_sat` (Loop Out) — bound to `max_prepay_amt` |
| `062_swap_requests_quoted_miner_fee.sql` | loop-fee-ceilings: `swap_requests.quoted_miner_fee_sat` — Loop Out sweep fee / Loop In HTLC fee; Top Up's rule uses it at execute |
| `063_network_payments_max_fee.sql` | Drive-mode P1: `network_payments.max_fee_sats` — the fee limit sent with a member payment (10 sats + 1%, rounded up); NULL on receives, treasury sends and older rows |
| `064_lnd_channels_local_reserve.sql` | Drive-mode P1: `lnd_channels.local_reserve_sat` — lnd's local channel reserve; room to send = local − it |
| `065_lnd_channels_remote_reserve.sql` | Drive-mode P1: `lnd_channels.remote_reserve_sat` — the peer's reserve; room to receive = remote − it |
| `066_lnd_channels_commit_fee.sql` | Drive-mode P1: `lnd_channels.commit_fee_sat` — reported only (lnd's balances are already net of it) |
| `067_lnd_channels_commitment_type.sql` | Drive-mode P1: `lnd_channels.commitment_type` (ln-service's name, e.g. `anchor`) — Top Up counts anchor channels from it |
| `068_lnd_channels_pending_outgoing.sql` | Drive-mode P1: `lnd_channels.pending_outgoing_sat` — in-flight outgoing HTLCs, reported, not subtracted |
| `069_lnd_channels_pending_incoming.sql` | Drive-mode P1: `lnd_channels.pending_incoming_sat` — in-flight incoming HTLCs, reported, not subtracted |
| `070_lnd_channels_is_initiator.sql` | Drive-mode P1, R23(i): `lnd_channels.is_initiator` — 1 when this node opened (funded) the channel, 0 when the peer did, NULL until synced. A funder's room to send subtracts lnd's fee headroom (`capacity.ts`) |
| `073_subscription_send_marker.sql` | Pay-from-node D2 (073, not 071: membership-gating takes 071 and 072): `subscription_send_marker` — one row per subscription payment, written and committed before broadcast by the manual route and auto-pay alike. Active while `cleared_at` is NULL: auto-pay refuses, a manual repeat needs `repeat_acknowledged`. `cleared_reason`: on credit, `credited_txid` (status `last_payment_txid` = `txid`) or `credited_paid_through` (`paid_through` past `paid_through_at_write`); on proof that nothing was sent (Ethan, 2026-12-28), `refused_by_lnd` (one of LND's exact refusals from before it signs or sends: too few coins, its reserve, or a rate under the network's minimum) or `not_called` (LND's files were missing). A send with any other outcome keeps its row active. Rows from 1.18.35 to 1.18.54 are released the same way, from LND's answer in the active shortage alert (`subscription/oldRefusedMarkers.ts`). Member-local; empty on the treasury (`subscription/sendMarker.ts`, `provesNothingSent` in `subscription/payFromNode.ts`) |

| `074_member_transfer_settings.sql` | Drive-mode P3: `member_transfer_settings` (single row, `id = 1`, NOT seeded — a missing row or NULL column means the code default, `transfers/transferSettings.ts`) |
| `075_member_transfer_settings_strategy.sql` | Drive-mode P3: `strategy` — `save` / `open`; NULL = `save`. A row may still hold `manual` (dropped by R59(4), no migration), which reads as `save` |
| `076_member_transfer_settings_fee_limit_pct.sql` | Drive-mode P3: `fee_limit_pct_bps` — **UNREAD since R59(1)**: the percent limit was removed from the code and the API, and the column stays in the table, with no migration. A value stored here has no effect (`transfers/noFeePercent.test.ts`) |
| `077_member_transfer_settings_fee_limit_usd.sql` | Drive-mode P3: `fee_limit_usd_cents` — the ONE per-transfer fee limit (R48); NULL = the role's default, $3 farmer / $5 merchant (R59(3)) |
| `078_member_transfer_settings_daily_fee_budget.sql` | Drive-mode P3: `daily_fee_budget_usd_cents` |
| `079_member_transfer_settings_max_moved_per_day.sql` | Drive-mode P3: `max_moved_per_day_usd_cents` |
| `080_fee_estimate_samples.sql` | Drive-mode P3: `fee_estimate_samples` (`id`, `sampled_at`) — lnd's 6-block estimate, read-only, at most every 10 minutes off the sync tick, kept 8 days, for "calm" (`transfers/feeSamples.ts`) |
| `081_fee_estimate_samples_rate.sql` | Drive-mode P3: `fee_estimate_samples.sat_per_vbyte` |
| `082_swap_requests_actual_fee_usd.sql` | Drive-mode P3: `swap_requests.actual_fee_usd_cents` — the completed fee in cents, written by the poller only with a fresh rate; NULL → sats |
| `083_subscription_deposit_address_pin.sql` | Treasury-price-trust (D4): `subscription_deposit_address_pin` — APPEND-ONLY; the member's current pin is its newest row. Written on the first VERIFIED status (`first_sight`, or `marker_seed` = the newest send marker's address); a stated address that differs refuses manual and auto pay until the host command `node dist/cli/acknowledge-deposit-address.js <address>` appends an `acknowledged` row (never an HTTP route). Member-local; empty on the treasury (`subscription/depositAddressPin.ts`) |
| `097_subscription_last_status.sql` | `subscription_last_status`: on a member's node, one row, the newest membership status that passed the signature check: tier, paid-through date, price, address, last counted payment, and when. Read only while BitCorn gives no answer (`subscription/offlineMembership.ts`). An older version ignores it; going forward again, a row older than a week shows no address |
| `098_treasury_api_url.sql` | `subscription_local_token.treasury_api_url`: on a member's node, the last address the Worker named from which the treasury gave a signed answer. Used when the Worker gives no answer, and after a start (`subscription/tokenRefresh.ts`). NULL until the first such answer |
| `100_autobuy_sweeps_written_down.sql` | `autobuy_sweeps.idem` and `.to_address`: a withdrawal is a row with status `sending` before it leaves, with the UUID Coinbase needs to recognise a repeat and the address it goes to. NULL on older rows |
| `101_autobuy_config_address_wallet.sql` | `autobuy_config.withdraw_address_pubkey`: the node whose wallet made `withdraw_address`. NULL until known; a node from before learns it at its first tick, from its wallet's own address list |
| `102_autobuy_runs_account_key.sql` | `autobuy_runs.account_key_since`: the `connected_at` of the newer key whose account was found to hold this buy. NULL when never asked |
| `103_autobuy_failed_withdrawal_notices.sql` | Data only: every `failed` sweep that no open or dismissed `AUTOBUY_SWEEP_FAILED` notice names gets one of its own, and open ones get their sweep's date and exchange |
| `105_base_settlement_block_time.sql` | Stablecoin rail: `base_settlement_event.block_made_at`, when the network made the payment's block, Unix ms, from the Worker's `/base/events`. NULL: not known, as for every row stored before it; the second reading (095) fills it in for a row it reads again. `settled_at` and `discovered_at` both stay when this node read the payment. An older version on this database ignores it |
| `107_capital_policy_no_zero_protection.sql` | Data only: in `treasury_capital_policy`, a stored `peer_cooldown_minutes` or `min_onchain_reserve_sats` of 0, which switches that protection off, becomes the standard value (720, 300000). Any other value stays |
| `099_rebalance_cost_chain_txid.sql` | `treasury_rebalance_costs.chain_txid`: the opening or closing transaction of a `channel_open` or `channel_close` row (`tokens` is the channel's capacity) while its fee is an estimate, NULL once the real fee is in (`utils/loss-cap.ts`, `settleChannelFees`). Older rows are untouched, and an older version counts the new ones like any other cost |
| `106_drop_coinbase_onramp_sessions.sql` | Drops `coinbase_onramp_sessions` (019): old purchase links nobody read, their session tokens long expired |
| `110_subscription_deposits_seen.sql` | `subscription_deposits_seen`: on the treasury, one row, the block up to which every membership payment is counted or set aside. The scan reads LND's transactions from there for payments its wallet has already spent (`subscription/spentDeposits.ts`). Empty until the first scan with this version, which only sets the mark. An older version ignores it |
| `108_subscription_payment_in_chain.sql` | `subscription_payment_in_chain`: on the treasury, the membership payments counted so lately that the scan still looks for them in the chain, once per new block until they have 6 confirmations: `block_height` (where each was last seen), `looked_at_height`, and `misses`, the looks in a row that didn't find it (`subscription/paymentInChain.ts`). Payments counted before this version have no row. An older version ignores it |
| `112_autobuy_withdrawal_checks.sql` | `autobuy_sweeps.check_failing_since`: when the exchange first gave no answer about a withdrawal under way, epoch seconds, NULL while it answers. `autobuy_config.withdrawals_wait`: 1 from an address refusal until the address is confirmed again or Auto-Buy is turned on; set for a node paused as `address_not_whitelisted` at the update. Also ends the outage of every `AUTOBUY_AUTH_FAILURE` notice dismissed before it, so that the next refused key is told |
| `113_execution_cost_id.sql` | `cost_id` on `treasury_expansion_executions` and `treasury_rotation_executions`: the row in `treasury_rebalance_costs` charged for that opening or close before it was sent. An attempt the app didn't see the end of is settled after an hour by asking LND, and one that never happened takes its charge with it. NULL when nothing was charged, and on every older row. An older version ignores it |
| `114_loop_out_cost_label.sql` | `treasury_rebalance_costs.swap_label`: the label a treasury Loop Out's swap carries at loopd, written with its charge before Loop is asked. With a label and no `swap_id` the swap isn't confirmed; the poller finds it at loopd by the label. Cleared when the charge is settled, NULL on every other and older row. An older version ignores it |
| `115_channel_fee_policy_due.sql` | `lnd_channels.fee_policy_due`: 1 while the treasury's saved routing fee still has to be set on the channel (a new row, or every row when the fee is saved), 0 once LND has it. Rows from before the update start at 0, so the update changes no fee. Nothing reads it on a member's node. An older version ignores it |
| `084_autobuy_config_provider.sql` | Kraken auto-buy P2: `autobuy_config.provider` — `'coinbase'` or `'kraken'`, NOT NULL DEFAULT `'coinbase'` (existing rows read `'coinbase'`) |
| `085_autobuy_runs_provider.sql` | Kraken auto-buy P2: `autobuy_runs.provider`, same shape. The API reports each run's `hold_ends_at` from it (`autoBuy/hold.ts`) |
| `086_autobuy_sweeps_provider.sql` | Kraken auto-buy P2: `autobuy_sweeps.provider`, same shape |
| `087_kraken_credentials.sql` | Kraken auto-buy P2: `kraken_credentials` singleton — `api_key` (plain), `encrypted_secret` + `nonce` (AES-256-GCM, HKDF label `kraken-autobuy`), and the account's `withdraw_method_id` / `withdraw_address_id` |
| `088_autobuy_balance_snapshot.sql` | Kraken auto-buy P2: `autobuy_balance_snapshot` — one row per provider (upserted, no history): USD/USDC/BTC buying power and `read_at` |
| `089_kraken_nonce.sql` | Kraken auto-buy P3: `kraken_nonce` singleton — the last nonce issued for the Kraken key (decimal TEXT), saved before each signed request so a restart or a backwards clock never reissues one (`autoBuy/krakenNonce.ts`) |
| `090_autobuy_runs_power_law.sql` | powerlaw-dca (R10, R14): five nullable REAL columns on `autobuy_runs` recording each run's decision — `decision_price_usd`, `model_a`, `model_b`, `fair_value_usd`, `ratio`. The tier goes in the existing `multiplier`; `z_score` and `zone` stay and are written NULL from this release. Five statements in one file: the runner's per-file transaction (F03) makes that crash-safe, and none of the names pre-exists |
| `091_sanctions_screening.sql` | Stablecoin rail (§8.5): `sanctions_list` singleton — the last good copy of the `0x` addresses in OFAC's SDN file, its `publish_date`, `checked_at` (the last good read, a 304 included, which the 7-day limit counts from) and the file's `etag` / `last_modified` for the next conditional read; and `sanctions_hit` — one row per listed address a check found: time, address, `role` (`recipient` / `own_wallet`), `context` (`send` / `link`), `amount_units` (NULL when linking) and the list's publish date. Local to this node; passes are not recorded (`stablecoin/sanctions.ts`) |
| `092_rebalance_cost_swap.sql` | `treasury_rebalance_costs.swap_id` (loopd's swap hash, NULL once settled) and `prepay_sat`: a Loop Out that failed at no cost gives its charge back (`utils/loss-cap.ts`) |
| `093_bitcorn_wallet.sql` | Stablecoin rail, BitCorn wallet: `member_base_wallet.kind` (`bitcorn` / `other`, so a second browser knows which wallet to ask) and `.chain_id` (the network it was linked on; NULL when linked before, or while the BitCorn wallet was off), and `stablecoin_payment` — one row per payment asked of a wallet, by its random `trade_ref`: network, wallet, recipient, amount, the member's own `note` (it is nowhere else), `asked_at` (the first time), the last `attempt`, and `state` (`maybe` until the wallet or the chain says how it ended). Written only where the BitCorn wallet is on |
| `094_stablecoin_names.sql` | `stablecoin_name`: the member's own names for addresses they pay or move money to, one name per address and network. Not `contacts`, which are Lightning nodes by public key. `name_key` keeps two names that look alike out of the list. Written only where the BitCorn wallet is on |

The set is whatever `ls app/api/src/db/migrations/` prints. The runner tolerates a gap in the numbers: it applies any unapplied filename in sorted order (`migrate.ts`). Before you add a file, list the numbers other branches already use, then take the next free one above the highest:

```bash
git fetch origin
for b in $(git for-each-ref --format='%(refname)' refs/heads refs/remotes/origin); do git ls-tree --name-only "$b" app/api/src/db/migrations/; done | grep '\.sql$' | sort -u | tail -5
```

**Each file is all or nothing (code-audit-2 F03).** `db/migrate.ts` runs each file and its `migrations` row in one transaction (`db.transaction(…).immediate()`): any error rolls back every statement in the file, so a boot killed or failing part-way leaves no partial schema, and the next boot re-runs the whole file. `db/migrate.transaction.test.ts` (T1–T9) drives it, including a real SIGKILL inside a `040`-shaped file.

- **Never put `BEGIN` / `COMMIT` / `SAVEPOINT`, `PRAGMA`, `VACUUM`, `ATTACH` or `DETACH` in a migration.** SQLite refuses a `BEGIN` or `VACUUM` inside the runner's transaction, and `PRAGMA foreign_keys` there silently does nothing. The one exception is `072`, which has its own `BEGIN`/`COMMIT` and is listed in `SELF_TRANSACTING` in `migrate.ts`, so it runs unwrapped. T7 fails if that set and the files holding transaction control differ, or if any file holds the others.
- **The "duplicate column" / "already exists" swallow stays:** on such an error the whole file is rolled back and then marked applied, so **every** statement in it is skipped, not only the failing one. On a fresh install it fires on `004` only, harmlessly (`001` already creates both `block_drift` columns). A multi-statement file whose first statement hits it because the column really pre-exists still loses the rest (`db/migrate.memberProfileName.test.ts` (d)); `055`/`056` were split for that reason, before F03, and one-statement-per-file remains a safe habit for `ADD COLUMN`, but it is no longer needed for crash safety.
- ⚠ **`072`'s header comment (`:25-28`) is stale:** it says "the runner does not wrap a file in one". Since F03 the runner wraps every file except `072`, which it leaves unwrapped precisely because of that `BEGIN`. The file is not edited (Ethan's ruling, 2026-11-24); its behaviour is unchanged.

## Key Tables

**Identity & sync**
- `lnd_node_info` / `lnd_node_info_history` — current + historical node state (pubkey, alias, block height, synced, treasury channel flag, membership, role)
- `lnd_peers` / `lnd_channels` — snapshot of LND peers and channels (used by liquidity/expansion logic). Since drive-mode P1 each channel row also carries its reserves, commitment fee and type, and in-flight HTLC totals (064–069), written by `persist-channels.ts`

**Payments**
- `payments_inbound` — confirmed inbound invoices
- `payments_outbound` — outbound attempts (pay endpoint + network pay; used for rate limiting)
- `payments_forwarded` — forwarding history for routing revenue
- `network_payments` — invoice-based payment records (direction, status, USD conversion, counterparty, memo; `max_fee_sats` since 063; `fee_msats`, the exact fee of a send, since 111, null on older rows: totals add up `fee_sats`). The USD amount is stored only when the cached rate is fresh

**Treasury policy & audit**
- `treasury_fee_policy` — routing fee settings + last applied
- `treasury_expansion_executions` — per-attempt audit of treasury channel opens (requested/submitted/succeeded/failed). One still `requested` after an hour is settled by the sync loop, which asks LND first: `succeeded` when LND has the channel, `failed` when it has none, unchanged while LND doesn't answer. A failed one's charge (`cost_id`, since 113) leaves the loss record; a succeeded one's gets its transaction
- `treasury_rotation_executions` — per-attempt audit of treasury channel closes (requested/submitted/failed). One with a charge (`cost_id`, since 113), still `requested` after an hour and from before the app's last start, is settled by the sync loop: `failed`, without its charge, when LND has the channel open and working; `submitted`, charge kept, when it is no longer open; unchanged otherwise
- `treasury_expansion_recommendations` — kept, no longer written: its only writer, the uncalled `GET /api/treasury/expansion/recommendations`, was removed (code-audit-2 F04); existing rows stay
- `treasury_capital_policy` — capital guardrail limits (reserve, deploy ratio, per-peer, daily caps)
- `treasury_rebalance_costs` — rebalance cost ledger (type, tokens, fee_paid_sats, related_channel; swap_id and prepay_sat while a Loop Out is unsettled; chain_txid while the network fee of a channel open or close is an estimate)
- `treasury_rebalance_executions` — per-run audit (type, tokens, channels, max_fee, status, payment_hash, fee_paid_sats, error)

**Contacts**
- `contacts` — address book with tags
- `peer_public_alias` — treasury-only: what each roster member's node announces as its public alias (outcome + last attempt). The roster shows it in its own column, and it never feeds `contacts`; elsewhere it names a peer that has no label and set no name (`src/utils/peer-name.ts`)
- `member_keysend_status` — tracked peers that reject keysend (24h skip window). No reader or writer since 2026-10-13; kept by decision (`decisions/2026-10-13-dormant-money-paths-dispositions-d1-d4.md`, D2/D3)

**Cluster rebalance engine v1 (removed 2026-05; tables retained)**

The cluster rebalance engine was removed in 2026-05 (see `decisions/2026-05-28-dormant-subsystems-disposition.md` in the bitcorn-research repo). Migrations 023–025 were first retained because the `memberLiquidity` treasury-push code still `SELECT`ed from `rebalance_clusters` and `rebalance_cluster_channels`. That code was deleted 2026-10-13 (`docs/ARCHITECTURE.md` § Treasury Push), so these tables now have no reader or writer; they are kept by decision (`decisions/2026-10-13-dormant-money-paths-dispositions-d1-d4.md`, D2).

- `rebalance_clusters` — cluster definitions. No reader or writer; kept by decision (`decisions/2026-10-13-dormant-money-paths-dispositions-d1-d4.md`)
- `rebalance_cluster_channels` — channel → cluster membership. No reader or writer; kept by decision (`decisions/2026-10-13-dormant-money-paths-dispositions-d1-d4.md`)
- `rebalance_fee_policy` — per-cluster fee bands and current state (orphaned)
- `rebalance_fee_events` — fee steering history (orphaned)
- `rebalance_runs` — per-execution run log (orphaned)
- `rebalance_candidates` — enumerated candidates per run (orphaned)
- `rebalance_outcomes` — execution outcomes (orphaned)
- `rebalance_pair_history` — success rate per (from, to) pair (orphaned)
- `rebalance_topology_recommendations` — topology monitor recommendations (orphaned)
- `treasury_inventory_snapshots` — periodic inventory snapshots (orphaned)

**Member liquidity (treasury-side) — code removed 2026-10-13; tables kept**

The treasury push that used these tables was deleted by ruling D2 of `decisions/2026-10-13-dormant-money-paths-dispositions-d1-d4.md`. Each table below has no reader or writer and is kept by decision; no migration drops them.

- `member_liquidity_recommendations` — pending/resolved top-up recommendations. No reader or writer; kept by decision
- `member_liquidity_estimates` — keysend push fee/route estimates (60s TTL). No reader or writer; kept by decision
- `member_liquidity_outcomes` — execution outcomes. No reader or writer; kept by decision
- `member_liquidity_config` — per-cluster thresholds. No reader or writer; kept by decision

**Member advisor (member-side)**
- `member_channel_classifications` — per-run classification history
- `member_liquidity_advisor_config` — advisor settings including `channel_role`

**Subscription (member, on-chain)**
- `subscription_policy` — single-row policy: price (sats), period (days), tier grace windows, underpay tolerance
- `subscription` — one row per member: deposit address, BIP32 path, `paid_through`, last payment, `current_tier`. The app never deletes a row and has no tombstone (no "departed" mark): only migration `038`'s one-time cleanup removed any. So somebody who stopped paying stays in the admin roster, in a list of their own; a member now is a row with `current_tier = 'current'`, which is what the roster's total and the revenue view's `member_count` count (`src/subscription/adminMembersHandler.ts`, `revenueHandler.ts`)
- `subscription_deposits_seen` — one row: the block up to which the scan has dealt with every membership payment
- `subscription_payment_in_chain` — counted payments with fewer than 6 confirmations, looked for once per new block; two misses in a row raise `SUBSCRIPTION_PAYMENT_GONE`. Nothing in the ledger or `paid_through` changes
- `subscription_payment` — append-only ledger; `kind ∈ {onchain, admin_override}`; UNIQUE (txid, vout) where txid is non-null
- `subscription_price_change` — every price that has been in force, oldest first (096). Written by triggers only. A confirmed payment is measured against the price in force when its block was made, then today's, then any price in force in the 48 hours before the block, if that one stood for an hour or more (`src/subscription/paymentMath.ts`, `pricesForPayment`). Of these, in that order, the first the payment meets in full decides its days; only when it meets none in full, the first it meets at the underpay tolerance (95%). If the newest row isn't today's price, the record isn't trusted and only today's price counts
- `subscription_pending_attribution` — confirmed payments below every price that counts for them. Each stands in the alert `SUBSCRIPTION_PAYMENT_SET_ASIDE` until the operator counts it or leaves it (`resolution`); the row is never deleted. The scan never looks at one again

⚠ **Changing the price.** There is no screen for it: `UPDATE subscription_policy SET price_sats = … WHERE id = 1`, or a migration. Read the number twice: a price counts from the next scan, 15 seconds later, so 5 instead of 50000 would give a payment made then hundreds of years. Corrected within the hour, the wrong price never counts for a payment after the correction.

All timestamps are stored as milliseconds unless noted in a migration.

A member's node writes each opening of its own connection to the treasury to `treasury_expansion_executions` too, before it starts (`src/lightning/memberOpening.ts`).

## Querying the DB on Umbrel

`sqlite3` is on neither the Umbrel host nor the API image. Read through the API container's own
`better-sqlite3`, opened read-only. From the Umbrel host, with the app running, put your query on the last line:

```bash
sudo docker exec bitcorn-lightning-node_api_1 node -e '
const db = require("better-sqlite3")("/data/db/bitcorn.sqlite", { readonly: true, fileMustExist: true });
for (const row of db.prepare(process.argv[1]).all()) console.log(row);
' "SELECT id, applied_at FROM migrations ORDER BY id DESC LIMIT 5"
```

Keep `readonly: true`: this is the live database, and with it SQLite refuses every write. Never open the file
read-write by hand. On "No such container", read the name off `sudo docker ps`.

On the host the file is under `/home/umbrel/umbrel/app-data/bitcorn-lightning-node/data/db/`, owned by root:
without `sudo`, `ls` shows an empty directory.

## The treasury's safe copies

Every hour, and soon after somebody new gets a deposit address, on the treasury only, the API makes a copy of the live database in `/data/db-copy` (on Umbrel `…/bitcorn-lightning-node/data/db-copy`), beside `db`, where an app update leaves it alone. Uninstalling deletes it. To use one: [RESTORE_TREASURY.md](RESTORE_TREASURY.md). `db/safeCopy.ts` decides, `db/safeCopyChild.ts` copies.

- ⚠ **What it protects against: damage and mistakes, not losing the machine or its disk.** The copies are on the same disk as the database. Umbrel's own backup carries them to another disk only if somebody sets it up (Settings > Backups, a USB drive or a network share); without that, nothing does.
- **How:** SQLite's backup, in a separate low-priority process, 2 MB at a time with each step flushed. Never copy the live file yourself: a file copy of a busy database can be damaged.
- **What counts as good:** SQLite's integrity check says `ok`, and there are no fewer rows in `subscription` and `subscription_payment` than in any copy that can be read, nor than the last good one held (the app never deletes either). That is kept in `counts.json` beside the copies, so it is known when no copy can be read. The newest two good ones are kept, in the order of the number in their names. An old one is deleted only after a newer good one is in place.
- **A copy that can't be read** is renamed `unreadable-bitcorn-…` and counts for nothing; it is deleted once two newer good ones are there. If no copy can be read and `counts.json` is missing, no new copy is kept until somebody has looked.
- **When, besides hourly:** once a minute the API counts the members and payments in its own records (0.1 ms). More members than in the last copy: a copy, at the next look. Fewer, or records that can't be read: the same, and that copy is refused, which is what tells the operator. Never two tries within 10 minutes, so many joining can't make a loop. After a start: a copy, if the last one is over 10 minutes old, because a power cut may have damaged the file. Damage outside these two tables while the app runs is found by the next hourly copy.
- **If the number of members or payments fell rightly** (somebody deleted a row by hand), every new copy is refused. Move the folder aside, `db-copy` to `db-copy-old`: the treasury starts a new one within 10 minutes. Delete the old one a week later.
- **Room:** a copy starts only if 2 GB would stay free after it, and is stopped if the disk falls to 1 GB. The copies already made are never deleted to make room.
- **When it stops working:** the treasury alert `SAFE_COPY_OLD`; when a copy is refused, `SAFE_COPY_REFUSED` at once ([API.md](API.md)). Also `[safe-copy]` lines in the API log.
- ⚠ **Private.** Folder and files are readable by their owner only, no route serves them, and the log names only the file. A copy holds members' node IDs, names, notes, deposit and wallet addresses and payment history; the treasury's access token, which works for up to 24 hours; the exchange key names; and the exchange secrets, encrypted. Their key is in `/data/secrets`, which is not in the copy. Never put the two together.

Other files in the folder, such as a copy made by hand, are not counted and not deleted.

## Seed Scripts

Seed scripts in `seeds/` are run manually by the treasury operator after migrations create the tables. `seeds/001_initial_clusters.sql` provisions initial cluster configuration from live `lnd_channels` + `contacts` data.
