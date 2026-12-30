// The BASE sync loop.
//
// Spec: bitcorn-research/specs/2026-05-20-stablecoin-settlement-rail-v1.md §7
//
// Runs in the API container: about once a minute while somebody looks at what it
// keeps, else every 10 minutes (§ How often, below). Each tick:
//   - Reads /base/contract-info (block number + governance state).
//   - Resolves feeRecipient() via /base/contract-state, once an hour, and
//     upserts base_contract_state_cache.
//   - Polls /base/balance for every active wallet in member_base_wallet
//     and upserts base_usdc_balance_cache.
//   - Ingests SettlementRouter Settled events via the Worker's /base/events
//     (eth_getLogs) proxy into base_settlement_event — gated at
//     BASE_CONFIRMATION_DEPTH blocks below the tip for reorg safety,
//     idempotent via UNIQUE(tx_hash, log_index), chunked over large ranges,
//     with a cold-start backfill from the router deploy block.
//   - Advances base_sync_cursor to the last block whose Settled events are
//     committed, chunk by chunk, so a restart goes on from there. The freshness
//     timestamp refreshes only when a tick has read the whole range.
//   - Reads every block a second time once it is at least 30 minutes old, with a
//     place of its own (readAgain). The first reading is quick and can miss a
//     payment for good; the second is what a missing payment is judged by.
//
// Settled-event ingestion is LIVE. (It was deferred in the first v1 cut —
// PR #197 shipped eth_call reads only — but the Worker /base/events endpoint
// and this loop's ingestion have since landed; base_settlement_event is
// populated and served via GET /api/stablecoin/settlements.) Governance-event
// *history* (FeeBpsUpdated / Paused / Unpaused) is still NOT captured — only
// current governance state (fee bps, paused) is cached.
//
// Concurrency: the in-progress flag prevents overlapping ticks, and the loop
// starts the next one only when the last has ended.
//
// Failure isolation: a failure on one wallet's balance fetch does NOT
// abort the tick. The other wallets are still polled, the contract
// state is still written, and the cursor still advances. The failure is
// recorded in the tick result for logging.

import {
    fetchContractInfo,
    fetchFeeRecipient,
    fetchSettledEvents,
    fetchUsdcBalance,
    BaseWorkerError,
} from "./workerClient";
import {
    getContractState,
    getSyncCursor,
    getSyncPlace,
    keepPlaceFor,
    listActiveBaseWallets,
    recordSyncAttempt,
    recordSyncSuccess,
    storeSettledRange,
    upsertContractState,
    upsertUsdcBalance,
} from "./store";
import type { DecodedSettledFields, SettledEvent, SettledSource, SyncTickResult } from "./types";
import { ENV } from "../config/env";

// Max blocks per /base/events call — matches the Worker's MAX_BLOCK_RANGE
// constant (handlers/base.ts). Larger event-sync ranges chunk into multiple
// Worker round-trips. Spec §7.4.
const MAX_EVENT_RANGE = 10_000;

// How many blocks each reading asks for next. Anybody can put so many cheap events into a few
// blocks that a search over them fails every time. So after a failed search it is half of what
// that one asked for, down to one block, and after a good one double, up to the most. The run
// still ends at a failed search: an outage gets smaller questions, not more of them. One for
// each reading, or the first one's good searches would undo the second one's halving. In
// memory: after a restart it is the most again.
const blocksToAsk = { first: MAX_EVENT_RANGE, again: MAX_EVENT_RANGE };

function askForLess(reading: keyof typeof blocksToAsk, from: number, to: number): void {
    blocksToAsk[reading] = Math.max(1, Math.floor((to - from + 1) / 2));
}

function askForMore(reading: keyof typeof blocksToAsk): void {
    blocksToAsk[reading] = Math.min(MAX_EVENT_RANGE, blocksToAsk[reading] * 2);
}

// ─── How often ────────────────────────────────────────────────────────────
//
// Every request counts toward the Worker's daily limit, which all nodes share (100,000 on
// 2026-12-26). At a run a minute one node took 5,808 of them, with nobody looking.
//
// So the loop runs by itself only this often. Three of them are the half hour that the second
// reading waits (below), so a block's second turn comes as soon as with a run a minute; at 14
// it came up to 22 minutes later. And it is under the 15 minutes at which the data is called
// very stale (stablecoin/staleness.ts).
const ALONE_INTERVAL_MS = 10 * 60_000;
// And whoever asks for what it keeps gets a run first when the last one is older than this
// (currentForReader). The page asks every 15 s, so while it is open that is a run a minute,
// and a payment shows as fast as it ever did.
const READER_GOOD_MS = 55_000;
// The same while the Worker's last answer named another router: that one counts at the second
// run in a row (namedOnlyOnce), and a payment through the old one never shows in the list.
const READER_GOOD_OTHER_ROUTER_MS = 10_000;
// How long such an answer waits for the run. A run takes a second or two. One that takes
// longer goes on, and the answer is what is stored, with its true age.
const READER_WAITS_MS = 5_000;
// Until the first run after a start; after one that found no wallet to read for, which asks
// the Worker nothing; and after one that left something half done (SyncTickResult.soon).
const SOON_MS = 60_000;

// How long a run goes on starting new searches. A first sync is thousands of them, minutes
// to hours, and the balance, the fee and the pause are read at the start of a run: so it
// stops here, and the next run goes on at once from the same place.
const RUN_LIMIT_MS = 60_000;

// ─── The second reading ───────────────────────────────────────────────────
//
// How old a block is when it is read again. By then the provider's nodes have
// long caught up with each other and the block is final: on 2026-12-26 Base's
// newest final block was 19 minutes old.
const OLD_AFTER_MS = 30 * 60_000;
// A block this far below the tip is old whatever Base's pace: 5½ hours at five a
// second, and half an hour still at 55 a second. So a first sync, or a node that
// was off for days, reads nearly all of it once, not twice.
const SURELY_OLD_DEPTH = 100_000;
// How many chunks a tick reads again. Only a node with history from before
// migration 095 has that many: spread over hours, no tick gets long and the
// Worker isn't asked by every updated node at once.
const AGAIN_PER_TICK = 10;

// Where the first reading stood, and when, until that is 30 minutes ago; and the
// newest block that is therefore old. The Worker sends the time only of a block with a
// payment in it, and a number of blocks isn't a time: Base went from one in 2 s to five a second. By
// performance.now(), which a corrected clock doesn't move, and in memory: after a
// restart the wait begins again.
let ageing: { block: number; at: number } | null = null;
let oldTo = 0;

function noteWhereWeStand(readTo: number): void {
    const now = performance.now();
    if (ageing && now - ageing.at >= OLD_AFTER_MS) {
        oldTo = ageing.block;
        ageing = null;
    }
    ageing ??= { block: readTo, at: now };
}

function forgetWhereWeStood(): void {
    ageing = null;
    oldTo = 0;
}

// The router the last answer named, when that isn't the one the place belongs to. In
// memory: after a restart it takes two runs again.
let otherRouter: string | null = null;

/**
 * Whether the Worker names another router than the place's, and the run before didn't
 * name that one too. While a change of the Worker spreads, its servers name the old and
 * the new router in turn, and each move is a full first sync. Such a run changes nothing
 * for the new one. A run that got no answer names none, and doesn't count. Another
 * network isn't this: that is the node's own setting.
 */
function namedOnlyOnce(router: string): boolean {
    const place = getSyncPlace();
    const isOther =
        place.routerAddress != null &&
        place.routerAddress !== router &&
        (place.chainId == null || place.chainId === ENV.baseChainId);
    const namedBefore = otherRouter === router;
    otherRouter = isOther ? router : null;
    return isOther && !namedBefore;
}

/** What went wrong, for the run's result. */
function failure(context: string, err: unknown): SyncTickResult["errors"][number] {
    const refused = err instanceof BaseWorkerError && err.kind === "auth_error";
    return { context, error: err instanceof Error ? err.message : String(err), ...(refused && { refused }) };
}

/**
 * The Worker refused this node in this run: its membership has lapsed, or its token isn't
 * good. All but contract-info need the same token, so nothing more is asked: a refused
 * request counts toward the Worker's daily limit like any other.
 */
const isRefused = (errors: SyncTickResult["errors"]): boolean => errors.some((e) => e.refused);

// How long a fee recipient that was read is good for. It changes about never, no check
// before a payment needs it, and one line on the treasury's fee panel shows it.
const FEE_RECIPIENT_GOOD_MS = 60 * 60_000;
// By performance.now(), and in memory: after a restart it is read again.
let feeRecipientReadAt: number | null = null;

/**
 * This router's fee recipient: the stored one while it is good, and also when it can't be
 * read again. The fee and the pause are stored in the same row, and the check before a
 * payment does need those.
 */
async function currentFeeRecipient(router: string, errors: SyncTickResult["errors"]): Promise<string> {
    const state = getContractState();
    const stored = state?.settlementRouterAddress === router.toLowerCase() ? state.feeRecipientAddress : null;
    const isGood = feeRecipientReadAt != null && performance.now() - feeRecipientReadAt < FEE_RECIPIENT_GOOD_MS;
    if (stored != null && isGood) return stored;
    try {
        const read = await fetchFeeRecipient(router);
        feeRecipientReadAt = performance.now();
        return read;
    } catch (err) {
        if (stored == null) throw err;
        errors.push(failure("fee_recipient", err));
        return stored;
    }
}

// Module-scoped concurrency guard. Single-instance per process.
let tickInProgress = false;

interface Loop {
    getNodeRole: () => string | null;
    intervalMs: number;
    /** The run going on now. Times by performance.now(). */
    run: { began: number; done: Promise<void> } | null;
    /** When the last run that asked the Worker began. */
    lastBegan: number | null;
    timer?: NodeJS.Timeout;
}
let loop: Loop | null = null;

/**
 * Execute one sync tick. Safe to call directly (for tests) or via the
 * scheduler. Returns a structured result for logging and (in the future)
 * surfacing through an admin /api/base/sync-status endpoint.
 *
 * @param getNodeRole Reads this node's `node_role` — see the wallet guard
 *   below for why the treasury needs it, and why it is a FUNCTION rather than
 *   a value. Injected rather than imported so this module keeps depending only
 *   on ./workerClient, ./store, ./types and ../config/env; the shape matches
 *   `startKeypairSyncCheck(() => getNodeInfo()?.pubkey ?? null)`
 *   (index.ts:4813), which solves the same problem for the same reason.
 */
export async function runOneTick(
    getNodeRole: () => string | null,
): Promise<SyncTickResult> {
    const started_at = Date.now();
    const stopAt = performance.now() + RUN_LIMIT_MS;
    const errors: SyncTickResult["errors"] = [];

    // Zero defaults for event-sync counters; used by all early-return paths.
    const zeroEventCounts = {
        events_processed: 0,
        events_already_indexed: 0,
        decode_errors_count: 0,
        event_chunks_attempted: 0,
        found_by_second_reading: 0,
    };

    if (tickInProgress) {
        return {
            started_at,
            finished_at: Date.now(),
            skipped_reason: "in_progress",
            wallets_attempted: 0,
            wallets_succeeded: 0,
            wallets_failed: 0,
            contract_state_synced: false,
            ...zeroEventCounts,
            errors: [],
        };
    }
    tickInProgress = true;

    try {
        // No-op when no wallets are registered. Avoids hitting the Worker
        // (and incurring its rate-limit budget) on member nodes that have
        // never registered a BASE address.
        //
        // ─── …EXCEPT ON THE TREASURY. Added 2026-08-10. ──────────────────
        //
        // WHY: the treasury syncs as the fleet's INDEXER, not as a rail
        // participant. Those two reasons coincided while the rail was
        // member-only — you synced because you had a wallet to watch — and
        // diverged the moment treasury fee revenue became a thing. The Worker's
        // /base/events returns EVERY Settled log on the router (topic0 filter
        // only, handlers/base.ts) and this loop persists every one of them with
        // no wallet filter, so the treasury's base_settlement_event is the
        // fleet-wide record. Wallet-scoping happens at READ time
        // (handleSettlements), never at ingest.
        //
        // Without this branch the treasury ingests nothing, forever: it has
        // never registered a BASE wallet, so the guard fired on every tick
        // since the rail went live (2026-08-07) — cursor never_synced,
        // base_settlement_event empty, and every rail surface on the treasury
        // reading as an honest-looking but false zero.
        //
        // COST, measured rather than estimated: 2 Worker requests per tick
        // (contract-info and events), and the fee recipient once an hour. That is
        // BELOW what a single member node with one wallet already spends (3),
        // so letting one treasury through does not move the budget this guard
        // exists to protect. Cold start is bounded too: the cursor anchors on
        // the router deploy block, not 0 (syncSettledEvents), and the chunk
        // loop drains within a single tick.
        //
        // ⚠ REJECTED ALTERNATIVE — DO NOT RE-PROPOSE. "Proceed if the node has
        // wallets OR a router is configured", so the condition describes work
        // available instead of naming a role. It is circular: the router
        // address comes FROM the Worker, so evaluating it needs either a Worker
        // call (spending exactly the budget this guard protects) or
        // base_contract_state_cache — which only a SUCCESSFUL SYNC populates.
        // A fresh member node's cache is empty, so the guard fires, so the
        // cache never populates, so the guard fires forever.
        //
        // ⚠ WHY getNodeRole IS A FUNCTION AND NOT A VALUE. node_role is not
        // known at boot. Migration 010 defaults the column to 'external', and
        // the value is written into lnd_node_info by the LND sync
        // (lightning/persist.ts) — from a fire-and-forget async IIFE
        // (index.ts:284) that nothing awaits, racing startBaseSyncLoop
        // (index.ts:4826). A treasury node whose LND is slow or unreachable at
        // boot therefore genuinely reads as 'external' for a while. Capturing
        // the role once would freeze that: the treasury would skip forever and
        // look exactly like the bug this change fixes. Reading per tick makes
        // it SELF-HEALING — an early tick skips, a later tick proceeds — which
        // is pinned by the role-changes-between-ticks test in sync.test.ts.
        //
        // The general shape, because it keeps recurring: a value that looks
        // static is often produced by an independent async writer, and code
        // that snapshots it inherits whatever was true at snapshot time. Don't
        // capture the value — capture the way to ask. (Same shape as the
        // registered_at clock-skew fix in walletStatusView.ts, where a
        // server-minted timestamp was compared against the browser's clock.)
        const wallets = listActiveBaseWallets();
        const isTreasury = getNodeRole() === "treasury";
        if (wallets.length === 0 && !isTreasury) {
            return {
                started_at,
                finished_at: Date.now(),
                skipped_reason: "no_wallets",
                wallets_attempted: 0,
                wallets_succeeded: 0,
                wallets_failed: 0,
                contract_state_synced: false,
                ...zeroEventCounts,
                errors: [],
            };
        }

        // ─── Step 1+2: contract info + fee recipient → contract state cache ───
        // Also captures the chain tip + router deploy block needed by Step 5.
        let contractStateSynced = false;
        let waiting = false;
        let chainTip: number | null = null;
        let routerDeployBlock: number | null = null;
        try {
            const info = await fetchContractInfo();
            if (info.rpc_status === "unconfigured") {
                return {
                    started_at,
                    finished_at: Date.now(),
                    skipped_reason: "worker_not_configured",
                    wallets_attempted: 0,
                    wallets_succeeded: 0,
                    wallets_failed: 0,
                    contract_state_synced: false,
                    ...zeroEventCounts,
                    errors: [],
                };
            }
            // ─── Chain agreement: refuse to cache another chain's router ──────
            //
            // WHY THIS EXISTS, and why it is worth more than the four lines it
            // costs. Three chain-id sources have to agree: the web bundle's
            // build-time VITE_BASE_CHAIN_ID, this API's BASE_CHAIN_ID, and the
            // Worker's BASE_CHAIN_ID. Nothing used to compare the third.
            //
            // The dangerous combination is API-on-mainnet + Worker-on-testnet. It
            // is not hypothetical: it is what you get by updating a node before
            // flipping the Worker. In that state SIWE registration SUCCEEDS (the
            // bundle and this API agree), so the member reaches the send path —
            // where the router address comes from the Worker (testnet) while the
            // USDC address comes from a client-side map keyed on the bundle's
            // chain (mainnet, real Circle USDC). The member is then asked to
            // approve REAL USDC to an address that has no code on this chain.
            // `approve()` succeeds — ERC-20 does not check the spender has code —
            // leaving a live allowance against an address nobody controls.
            //
            // Refusing here restores fail-closed: no router is cached, so
            // submitGuard blocks the send path, the cursor stays at 0 →
            // never_synced → StaleBanner renders nothing, and the page stays
            // clean rather than alarming. Same downstream shape as
            // `worker_not_configured` above, deliberately.
            //
            // NOTE: this needed no new plumbing. WorkerContractInfoResponse
            // already carried `chain_id` (base/types.ts) — the Worker has always
            // sent it and this file has always discarded it. Only the comparison
            // was missing.
            //
            // A client-side check (chain_id on ContractStateResponse) is the
            // complementary defence and is deliberately NOT done here — it is the
            // separate arc docker-publish.yml's own comment earmarks.
            if (info.chain_id != null && info.chain_id !== ENV.baseChainId) {
                return {
                    started_at,
                    finished_at: Date.now(),
                    skipped_reason: "worker_chain_mismatch",
                    wallets_attempted: 0,
                    wallets_succeeded: 0,
                    wallets_failed: 0,
                    contract_state_synced: false,
                    ...zeroEventCounts,
                    errors: [
                        {
                            context: "contract_info",
                            error:
                                `Worker chain_id=${info.chain_id} does not match this node's ` +
                                `BASE_CHAIN_ID=${ENV.baseChainId}; refusing to cache another ` +
                                `chain's router address.`,
                        },
                    ],
                };
            }
            // The place kept belongs to one network and one router. Before anything
            // of the new one is cached.
            waiting =
                info.settlement_router_address != null && namedOnlyOnce(info.settlement_router_address.toLowerCase());
            if (!waiting && info.settlement_router_address && info.as_of_block_number != null) {
                const anew = keepPlaceFor(
                    { chainId: ENV.baseChainId, routerAddress: info.settlement_router_address },
                    { tip: info.as_of_block_number, deployBlock: info.settlement_router_deploy_block },
                );
                if (anew) {
                    forgetWhereWeStood();
                    console.warn(
                        `[base/sync] reading the settlements of chain ${ENV.baseChainId}, router ` +
                            `${info.settlement_router_address}, from the start: the place kept was another one's`,
                    );
                }
            }
            if (waiting) {
                // The old one is read on, as far as the Worker still answers for it
                // (readSettled). Without the deploy block: that is the new one's.
                chainTip = info.as_of_block_number;
                errors.push({
                    context: "contract_info",
                    error:
                        `the Worker names another router, ${info.settlement_router_address}; ` +
                        `nothing changes until a second run in a row names it`,
                });
            } else if (
                info.settlement_router_address &&
                info.current_fee_bps != null &&
                info.is_paused != null &&
                info.as_of_block_number != null
            ) {
                const feeRecipient = await currentFeeRecipient(info.settlement_router_address, errors);
                upsertContractState({
                    settlementRouterAddress: info.settlement_router_address,
                    currentFeeBps: info.current_fee_bps,
                    isPaused: info.is_paused,
                    feeRecipientAddress: feeRecipient,
                    asOfBlockNumber: info.as_of_block_number,
                    asOfAt: Date.now(),
                });
                contractStateSynced = true;
                chainTip = info.as_of_block_number;
                // Option B (PR #200 T-gate decision): Worker is single source
                // of truth for the deploy block. Cached locally only in-tick.
                routerDeployBlock = info.settlement_router_deploy_block;
            } else {
                errors.push({
                    context: "contract_info",
                    error: `RPC degraded (rpc_status=${info.rpc_status}); skipping contract state upsert`,
                });
            }
        } catch (err) {
            errors.push(failure("contract_info", err));
        }

        // ─── Step 3: per-wallet balance fetch + upsert ───
        let walletsSucceeded = 0;
        let walletsFailed = 0;
        for (const wallet of wallets) {
            if (isRefused(errors)) break;
            try {
                const balance = await fetchUsdcBalance(wallet.walletAddress);
                upsertUsdcBalance(
                    wallet.walletAddress,
                    BigInt(balance.balance_raw),
                    balance.as_of_block_number,
                    Date.now(),
                );
                walletsSucceeded += 1;
                // Update chain tip with the freshest block seen across calls;
                // balance reads happen after contract_info so they're typically
                // newer by a block or two.
                if (chainTip == null || balance.as_of_block_number > chainTip) {
                    chainTip = balance.as_of_block_number;
                }
            } catch (err) {
                walletsFailed += 1;
                errors.push(failure(`balance:${wallet.walletAddress}`, err));
            }
        }

        // ─── Step 5: Settled event sync (spec §7.2 step 3) ───
        // Cursor semantic v2: last_synced_block_number reflects the last block
        // whose Settled events are committed to base_settlement_event. Stricter
        // than v1 (which advanced cursor on any observed block); matches §7.4's
        // reorg-safe replay guarantee.
        const eventResult = await syncSettledEvents(chainTip, routerDeployBlock, stopAt, errors);

        // ─── Step 6: cursor maintenance (migration 053 semantics) ───
        //
        // last_attempt_at records liveness and is written unconditionally here —
        // we got past every early-return guard, so the loop is alive.
        //
        // last_success_at is written ONLY when the Settled stream is provably
        // current: Step 5 read every chunk up to (tip − confirmation depth), or
        // the cursor was already there. Moving forward is not enough: a run whose
        // later chunk failed keeps its place, but the newest part is missing.
        //
        // WHY THIS IS STRICTER THAN IT USED TO BE: the previous condition was
        // `chainTip != null`, i.e. "some chain read worked." That refreshed the
        // freshness timestamp even when event ingestion was failing every tick,
        // because a successful /base/balance read alone was enough to set
        // chainTip. The staleness banner therefore reported "fresh" while the
        // member's settlement history was frozen — the failure looked healthier
        // than a misconfiguration. Freshness now means "the settlement stream is
        // current", which is what the banner actually claims.
        //
        // It is the time this tick BEGAN, before the tip was read: the tick has
        // looked no further than that tip, however long it took.
        recordSyncAttempt(Date.now());
        const cursorAdvancedTo = eventResult.cursorAdvancedTo ?? undefined;
        if (eventResult.upToDate) {
            // Also when there was nothing to fetch. The block is there already:
            // Step 5 keeps the place of every chunk as it lands.
            recordSyncSuccess(getSyncCursor().lastSyncedBlockNumber, started_at);
        }
        // Short of the whole range, last_success_at stays as it is, so staleness
        // grows and the banner tells the truth about the stream being stuck.

        // ─── Step 7: the second reading ───
        // After the first one is recorded: what goes wrong here says nothing about
        // how current the list is.
        noteWhereWeStand(getSyncPlace().readTo);
        const again = await readAgain(chainTip, routerDeployBlock, errors);

        return {
            started_at,
            finished_at: Date.now(),
            wallets_attempted: wallets.length,
            wallets_succeeded: walletsSucceeded,
            wallets_failed: walletsFailed,
            contract_state_synced: contractStateSynced,
            cursor_advanced_to: cursorAdvancedTo,
            events_processed: eventResult.processed + again.found,
            events_already_indexed: eventResult.alreadyIndexed,
            decode_errors_count: eventResult.decodeErrorsCount,
            event_chunks_attempted: eventResult.chunksAttempted + again.chunksAttempted,
            found_by_second_reading: again.found,
            run_again: eventResult.cutShort,
            soon: waiting || again.goesOn || (eventResult.cursorAdvancedTo != null && !eventResult.upToDate),
            errors,
        };
    } finally {
        tickInProgress = false;
    }
}

// -----------------------------------------------------------------------
// Step 5 internals
// -----------------------------------------------------------------------

interface EventSyncResult {
    cursorAdvancedTo: number | null;
    /**
     * True only when the Settled stream is PROVABLY current: every chunk up to
     * (tip − confirmation depth) committed this tick, or the cursor was already
     * at/past that point so there was nothing to fetch.
     *
     * False on every error path — no chain tip, cold-start with no deploy block,
     * or a chunk that threw — and for a run that was cut short. Drives last_success_at (migration 053), so a false
     * here is what lets the staleness banner correctly report a stuck stream.
     */
    upToDate: boolean;
    /** Nothing failed, but the run's time was up: the next one goes on at once. */
    cutShort: boolean;
    processed: number;
    alreadyIndexed: number;
    decodeErrorsCount: number;
    chunksAttempted: number;
}

/** A block's time as the Worker gives it, in seconds, as Unix ms. What can't be one (milliseconds, say) is null: not known. */
function madeAtMs(seconds: unknown): number | null {
    return Number.isInteger(seconds) && (seconds as number) > 1e9 && (seconds as number) < 1e10 ? (seconds as number) * 1000 : null;
}

/**
 * One /base/events call. Throws when the Worker searched another router than the
 * one the place belongs to: it can be moved between two ticks, or between two
 * calls of one, and its rows would then be stored, and the blocks counted as read,
 * for the wrong one.
 */
async function readSettled(
    from: number,
    to: number,
    routerAddress: string,
    reading: keyof typeof blocksToAsk,
): Promise<{ events: SettledEvent[]; undecoded: number }> {
    const response = await fetchSettledEvents(from, to).catch((err) => {
        // Only here: an answer that can't be used says nothing about the number of blocks.
        askForLess(reading, from, to);
        throw err;
    });
    if (response.contract?.toLowerCase() !== routerAddress) {
        throw new Error(`the Worker answered for router ${response.contract}, not ${routerAddress}`);
    }
    const events = response.logs.map((log): SettledEvent => {
        // The Worker returns the decoded payload under `log.decoded`;
        // for Settled events it carries the five DecodedSettledFields.
        const d = log.decoded as unknown as DecodedSettledFields;
        return {
            blockNumber: log.block_number,
            txHash: log.tx_hash,
            logIndex: log.log_index,
            senderAddress: d.sender,
            recipientAddress: d.recipient,
            amountUnits: BigInt(d.amount),
            feeUnits: BigInt(d.fee),
            tradeRef: d.trade_ref,
            blockMadeAt: madeAtMs(log.block_timestamp),
        };
    });
    return { events, undecoded: response.decode_errors.length };
}

/** The network and router the place belongs to, or null while no tick has settled it. */
function placeSource(): SettledSource | null {
    const { chainId, routerAddress } = getSyncPlace();
    return chainId === ENV.baseChainId && routerAddress != null ? { chainId, routerAddress } : null;
}

/** The first block the second reading hasn't had. Null when it can't start: no deploy block. */
function nextToReadAgain(routerDeployBlock: number | null): number | null {
    const { completeTo } = getSyncPlace();
    return completeTo > 0 ? completeTo + 1 : routerDeployBlock;
}

/**
 * Pull Settled events from the Worker over [fromBlock, toBlock] (in chunks of
 * MAX_EVENT_RANGE at most, see blocksToAsk) and store them (store.ts storeSettledRange: one row per
 * payment, however often it is read). A chunk that is old already counts as its
 * second reading too, when that is where the second reading stands.
 *
 * Cold-start handling: when the cursor is still at its seeded (0,0) value,
 * the fromBlock anchors on `routerDeployBlock` per the Option B decision
 * locked at session start. Without a deploy block from /base/contract-info,
 * cold-start can't run — surfaces an error and returns no progress.
 *
 * Failure isolation: a failed chunk stops further processing but does NOT
 * roll back previously-committed chunks. The cursor moves with every committed
 * chunk, so the next tick, or the next start of the API, resumes from there.
 *
 * decode_errors handling: per the T-gate decision, malformed logs (surfaced
 * by the Worker in `response.decode_errors`) are SKIPPED — no row written —
 * but the cursor still advances for that chunk (the malformed logs were at
 * confirmation depth and won't change on re-query). The count is surfaced
 * in `decodeErrorsCount` for operator visibility; non-zero counts warrant
 * manual review per spec §7.5.
 */
async function syncSettledEvents(
    chainTip: number | null,
    routerDeployBlock: number | null,
    /** By performance.now(): no new chunk after this, but always one, so that every run moves on. */
    stopAt: number,
    errors: SyncTickResult["errors"],
): Promise<EventSyncResult> {
    const out: EventSyncResult = {
        cursorAdvancedTo: null,
        upToDate: false,
        cutShort: false,
        processed: 0,
        alreadyIndexed: 0,
        decodeErrorsCount: 0,
        chunksAttempted: 0,
    };

    if (isRefused(errors)) return out;
    if (chainTip == null) {
        errors.push({
            context: "event_sync",
            error: "no chain tip available (contract_info + all balance fetches failed)",
        });
        return out;
    }

    const confDepth = ENV.baseConfirmationDepth;
    const toBlock = chainTip - confDepth;
    if (toBlock < 0) {
        // Brand-new chain — won't happen on Sepolia/mainnet in practice.
        return out;
    }

    const source = placeSource();
    if (source == null) {
        errors.push({
            context: "event_sync",
            error: "cold-start: contract_info hasn't named this network's router yet; cannot anchor cursor",
        });
        return out;
    }

    // Resolve fromBlock: cold-start anchors on deploy block, otherwise resume
    // from one past the last committed cursor.
    const cursor = getSyncCursor();
    let fromBlock: number;
    if (cursor.lastSyncedBlockNumber === 0) {
        if (routerDeployBlock == null) {
            errors.push({
                context: "event_sync",
                error: "cold-start: contract_info did not return settlement_router_deploy_block; cannot anchor cursor",
            });
            return out;
        }
        fromBlock = routerDeployBlock;
    } else {
        fromBlock = cursor.lastSyncedBlockNumber + 1;
    }

    if (fromBlock > toBlock) {
        // Steady state: chain hasn't advanced past (cursor + confirmation
        // depth) since last tick. Normal and frequent — and a genuine success:
        // there is nothing to fetch precisely because our view is current.
        out.upToDate = true;
        return out;
    }

    // Chunk into windows of MAX_EVENT_RANGE at most. The Worker enforces the same
    // cap (handlers/base.ts MAX_BLOCK_RANGE = 10_000); chunking client-side
    // means cold-start backfills work without operator intervention.
    let chunkFrom = fromBlock;
    let lastCommittedTo: number | null = null;
    let errored = false;
    while (chunkFrom <= toBlock) {
        if (out.chunksAttempted > 0 && performance.now() >= stopAt) {
            out.cutShort = true;
            break;
        }
        const chunkTo = Math.min(chunkFrom + blocksToAsk.first - 1, toBlock);
        out.chunksAttempted += 1;
        try {
            const { events, undecoded } = await readSettled(chunkFrom, chunkTo, source.routerAddress, "first");
            // Kept now, not at the end of the run: a first sync is thousands of
            // chunks, and a restart in the middle goes on from here.
            const old =
                chunkTo <= oldBlock(chainTip) && chunkFrom === nextToReadAgain(routerDeployBlock) && undecoded === 0;
            const { added } = storeSettledRange(
                { from: chunkFrom, to: chunkTo }, events, source, { first: true, old }, Date.now(),
            );
            out.processed += added;
            out.alreadyIndexed += events.length - added;
            out.decodeErrorsCount += undecoded;
            lastCommittedTo = chunkTo;
            chunkFrom = chunkTo + 1;
            askForMore("first");
        } catch (err) {
            errors.push(failure(`event_sync:${chunkFrom}-${chunkTo}`, err));
            // Stop processing further chunks; cursor reflects last successful
            // chunk only. Next tick retries from chunkFrom.
            errored = true;
            break;
        }
    }

    if (lastCommittedTo != null) {
        out.cursorAdvancedTo = lastCommittedTo;
    }
    // Provably current only if we drained the whole range without a chunk
    // failing or the time running out. A partial drain still advances the cursor (progress is real and
    // kept) but does NOT count as current — the tail is missing, so the
    // staleness banner should keep climbing until it lands.
    out.upToDate = !errored && chunkFrom > toBlock;
    return out;
}

/** The newest block that is at least 30 minutes old for certain. */
function oldBlock(chainTip: number): number {
    return Math.max(oldTo, chainTip - SURELY_OLD_DEPTH);
}

/**
 * The second reading (migration 095): every block once more, when it is at least 30
 * minutes old. It finds what the first one can miss for good: a search answered by
 * a Base node that was behind, and a payment the chain took out of one block and put
 * into another. Its place, complete_to_block, is what `complete_to` in GET
 * /api/stablecoin/sync-cursor promises, so it moves only over what was answered whole:
 * not past a settlement the Worker couldn't decode, and past a stored one that the
 * answer lacks only after ten minutes of asking (storeSettledRange).
 *
 * A stored settlement whose block was dropped, and that never came back, is found
 * here and nowhere else. Its row stays, marked with missing_since, and the log names it.
 */
async function readAgain(
    chainTip: number | null,
    routerDeployBlock: number | null,
    errors: SyncTickResult["errors"],
): Promise<{ found: number; chunksAttempted: number; goesOn: boolean }> {
    /** `goesOn`: there is more than one run takes, or a stored settlement is asked for again. */
    const out = { found: 0, chunksAttempted: 0, goesOn: false };
    const source = placeSource();
    let from = nextToReadAgain(routerDeployBlock);
    if (chainTip == null || source == null || from == null || isRefused(errors)) return out;

    // Not past the newest block this run was told about, less the usual depth: a provider
    // that has fallen back leaves out what it doesn't have, however old the block is.
    const to = Math.min(oldBlock(chainTip), getSyncPlace().readTo, chainTip - ENV.baseConfirmationDepth);
    // Every turn moves on or returns: a place that can't move costs one call a tick.
    while (from <= to && out.chunksAttempted < AGAIN_PER_TICK) {
        const chunkTo = Math.min(from + blocksToAsk.again - 1, to);
        const context = `event_second_reading:${from}-${chunkTo}`;
        out.chunksAttempted += 1;
        try {
            const { events, undecoded } = await readSettled(from, chunkTo, source.routerAddress, "again");
            if (undecoded > 0) throw new Error(`${undecoded} settlement(s) couldn't be decoded; asking again`);
            const { added, complete, missing } = storeSettledRange(
                { from, to: chunkTo }, events, source, { first: false, old: true }, Date.now(),
            );
            out.found += added;
            if (missing.length > 0) {
                // One line however many: an empty answer can lack a whole busy stretch.
                errors.push({
                    context,
                    error:
                        `${missing.length} stored settlement(s) aren't on the chain there, such as ${missing[0].txHash} ` +
                        `(block ${missing[0].blockNumber}); ` +
                        (complete ? "the rows stay, marked missing_since" : "asking again"),
                });
            }
            if (!complete) return { ...out, goesOn: true };
            from = chunkTo + 1;
            askForMore("again");
        } catch (err) {
            errors.push(failure(context, err));
            return out;
        }
    }
    return { ...out, goesOn: from <= to };
}

/** Start a run, unless one is going on. When it ends, see to the next one. */
function startRun(l: Loop): NonNullable<Loop["run"]> {
    if (l.run) return l.run;
    clearTimeout(l.timer);
    const began = performance.now();
    const done = runOneTick(l.getNodeRole)
        .then((result) => {
            logResult(result);
            return result;
        })
        .catch((err) => {
            // Defensive — runOneTick already catches per-step errors and
            // returns them in the result. This is reached only on a bug
            // in runOneTick itself.
            console.error("[base/sync] unexpected tick error:", err instanceof Error ? err.message : String(err));
            return null;
        })
        .then((result) => {
            l.run = null;
            const askedNothing = result?.skipped_reason === "no_wallets";
            if (!askedNothing) l.lastBegan = began;
            if (loop !== l) return; // stopped
            if (result?.run_again) startRun(l);
            else l.timer = setTimeout(() => startRun(l), askedNothing || result?.soon ? SOON_MS : l.intervalMs);
        });
    l.run = { began, done };
    return l.run;
}

function logResult(result: SyncTickResult): void {
    if (result.skipped_reason) {
        // Quiet log — these are expected steady states.
        return;
    }
    console.log(
        `[base/sync] tick complete — wallets ${result.wallets_succeeded}/${result.wallets_attempted}, ` +
            `contract_state=${result.contract_state_synced}, ` +
            `cursor=${result.cursor_advanced_to ?? "unchanged"}, ` +
            `errors=${result.errors.length}`,
    );
    if (result.found_by_second_reading > 0) {
        console.warn(`[base/sync] the second reading found ${result.found_by_second_reading} settlement(s) the first had missed`);
    }
    for (const e of result.errors) {
        console.warn(`[base/sync]   ${e.context}: ${e.error}`);
    }
}

/**
 * Before anything this loop keeps is given to somebody who asks for it: a run first, when the
 * last one isn't recent, and a short wait for it. Every route that serves these figures goes
 * through here (index.ts), so the slow pace shows nowhere. However many ask, and however
 * often, that is about a run a minute, and a few more while another router comes into force.
 */
export async function currentForReader(): Promise<void> {
    if (!loop) return;
    const now = performance.now();
    const goodFor = otherRouter != null ? READER_GOOD_OTHER_ROUTER_MS : READER_GOOD_MS;
    if (loop.lastBegan != null && now - loop.lastBegan < goodFor) return;
    const run = startRun(loop);
    const wait = run.began + READER_WAITS_MS - now;
    if (wait <= 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([run.done, new Promise<void>((resolve) => { timer = setTimeout(resolve, wait); })]);
    clearTimeout(timer);
}

/**
 * Start the sync loop. Idempotent — calling twice is a no-op.
 *
 * @param getNodeRole REQUIRED. Reads this node's `node_role` fresh on every
 *   tick — see runOneTick's wallet guard for why it must not be captured as a
 *   value. Deliberately has no default: a default would make this module import
 *   the api/ layer, and the injection point is what keeps the guard testable
 *   without an lnd_node_info table.
 * @param intervalMs How long after a run the next one starts when nobody asks.
 * @param runImmediately If true, runs one tick on startup before the first
 *   interval delay. Matches the LND sync loop's "kick on boot" pattern.
 */
export function startBaseSyncLoop(opts: {
    getNodeRole: () => string | null;
    intervalMs?: number;
    runImmediately?: boolean;
}): void {
    if (loop != null) {
        console.warn("[base/sync] startBaseSyncLoop called twice; ignoring second call");
        return;
    }
    const intervalMs = opts.intervalMs ?? ALONE_INTERVAL_MS;
    const runImmediately = opts.runImmediately ?? true;

    console.log(`[base/sync] starting loop (interval=${intervalMs}ms, run_immediately=${runImmediately})`);

    const l: Loop = { getNodeRole: opts.getNodeRole, intervalMs, run: null, lastBegan: null };
    loop = l;
    if (runImmediately) startRun(l);
    else l.timer = setTimeout(() => startRun(l), SOON_MS);
}

/** Stop the sync loop. Used by tests and clean shutdown handlers. */
export function stopBaseSyncLoop(): void {
    clearTimeout(loop?.timer);
    loop = null;
}

/** Test helper: what a new process starts with. Production code never calls this. */
export function __resetTickFlagForTests(): void {
    tickInProgress = false;
    otherRouter = null;
    feeRecipientReadAt = null;
    blocksToAsk.first = blocksToAsk.again = MAX_EVENT_RANGE;
    forgetWhereWeStood();
}
