// SQLite read/write helpers for the BASE sync subsystem.
//
// Spec: bitcorn-research/specs/2026-05-20-stablecoin-settlement-rail-v1.md §7
//
// Every function accepts an optional `database` parameter that defaults
// to the singleton import from `../db`. Production callers omit the
// parameter; tests pass an in-memory database with the migrations
// applied. This keeps the production call sites clean while making the
// store fully unit-testable.

import type Database from "better-sqlite3";
import { db as defaultDb } from "../db";
import { ENV } from "../config/env";
import type {
    BaseContractStateCacheRow,
    BaseSyncCursorRow,
    BaseUsdcBalanceCacheRow,
    MemberBaseWalletRow,
    MissingSettlement,
    SettledEvent,
    SettledSource,
    SyncPlace,
} from "./types";

type Db = Database.Database;

// -----------------------------------------------------------------------
// member_base_wallet
// -----------------------------------------------------------------------

/**
 * The linked wallets. One linked on another network than this node is on now
 * (chain_id, migration 093) is not among them: nobody may be shown its address to
 * pay to, or buy for. One whose network isn't known is.
 */
export function listActiveBaseWallets(database: Db = defaultDb): MemberBaseWalletRow[] {
    const rows = database
        .prepare(
            `SELECT *
             FROM member_base_wallet
             WHERE is_active = 1
             ORDER BY registered_at ASC`,
        )
        .all() as Array<{
            id: number;
            member_pubkey: string;
            wallet_address: string;
            registered_at: number;
            is_active: number;
            chain_id?: number | null;
        }>;
    return rows.filter((r) => r.chain_id == null || r.chain_id === ENV.baseChainId).map((r) => ({
        id: r.id,
        memberPubkey: r.member_pubkey,
        walletAddress: r.wallet_address.toLowerCase(),
        registeredAt: r.registered_at,
        isActive: r.is_active === 1,
    }));
}

/**
 * Insert or reactivate a member's wallet. Used by the §8.1 registration
 * UI when a member declares their BASE address. Idempotent: if the same
 * (pubkey, address) is registered again, only the registered_at and
 * is_active flag are touched.
 */
export function upsertMemberBaseWallet(
    memberPubkey: string,
    walletAddress: string,
    registeredAt: number,
    database: Db = defaultDb,
): void {
    const lc = walletAddress.toLowerCase();
    database
        .prepare(
            `INSERT INTO member_base_wallet (member_pubkey, wallet_address, registered_at, is_active)
             VALUES (?, ?, ?, 1)
             ON CONFLICT(member_pubkey) DO UPDATE SET
                 wallet_address = excluded.wallet_address,
                 registered_at = excluded.registered_at,
                 is_active = 1`,
        )
        .run(memberPubkey, lc, registeredAt);
}

// -----------------------------------------------------------------------
// base_sync_cursor (singleton)
// -----------------------------------------------------------------------

export function getSyncCursor(database: Db = defaultDb): BaseSyncCursorRow {
    const row = database
        .prepare(
            `SELECT last_synced_block_number, last_attempt_at, last_success_at
             FROM base_sync_cursor WHERE id = 1`,
        )
        .get() as
        | {
              last_synced_block_number: number;
              last_attempt_at: number;
              last_success_at: number;
          }
        | undefined;
    // Migration 044 seeds the block at 0; migration 053 seeds both timestamps
    // from last_synced_at (also 0 on a fresh install). The row is only missing
    // if migrations haven't run. 0 is the never-synced sentinel that
    // classifyRailStaleness reads — see stablecoin/staleness.ts.
    return {
        lastSyncedBlockNumber: row?.last_synced_block_number ?? 0,
        lastAttemptAt: row?.last_attempt_at ?? 0,
        lastSuccessAt: row?.last_success_at ?? 0,
    };
}

/**
 * Record that a tick RAN — nothing more. Diagnostic only; no user-facing
 * surface reads last_attempt_at. Deliberately does NOT touch last_success_at:
 * that separation is the whole point of migration 053. Before the split, the
 * single timestamp was refreshed on mere liveness, so a node whose event
 * ingestion had died still reported "fresh" to the staleness banner.
 */
export function recordSyncAttempt(at: number, database: Db = defaultDb): void {
    database
        .prepare(`UPDATE base_sync_cursor SET last_attempt_at = ? WHERE id = 1`)
        .run(at);
}

/**
 * Keep the place after each finished part of the Settled stream. Only the block
 * moves: the stream isn't current until the whole range is read, and
 * last_success_at is what decides whether a payment missing from the history may
 * be called unsent. So a block above 0 with last_success_at still 0 is a first
 * sync that is part finished.
 */
export function recordSyncProgress(blockNumber: number, database: Db = defaultDb): void {
    database
        .prepare(`UPDATE base_sync_cursor SET last_synced_block_number = ? WHERE id = 1`)
        .run(blockNumber);
}

/**
 * Record that the Settled stream was read whole by a run that BEGAN at `beganAt`,
 * with the high-water mark at `blockNumber`.
 *
 * The start, not the end: the run reads up to a tip it was given at its start, so
 * it knows nothing of what came later, and a first sync takes minutes. Stamped at
 * its end, the time vouched for payments the run never looked at, and one of them
 * could be called unsent and paid again. When the tick ended is last_attempt_at,
 * which is recordSyncAttempt's alone.
 *
 * Callers must only reach this when the event sync drained the whole range up
 * to (tip − confirmation depth), or was there already, with no chunk errors.
 * A run that got only part of the way is recordSyncProgress.
 * `last_synced_at` is written in lockstep as the deprecated alias (migration
 * 053) so raw-SQL and base-rail-ops.ts readers stay correct.
 */
export function recordSyncSuccess(
    blockNumber: number,
    beganAt: number,
    database: Db = defaultDb,
): void {
    database
        .prepare(
            `UPDATE base_sync_cursor
             SET last_synced_block_number = ?,
                 last_success_at = ?,
                 last_synced_at  = ?
             WHERE id = 1`,
        )
        .run(blockNumber, beganAt, beganAt);
}

/** Both readings' places, and whose they are. Apart from getSyncCursor, which older schemas can answer. */
export function getSyncPlace(database: Db = defaultDb): SyncPlace {
    const row = database
        .prepare(
            `SELECT last_synced_block_number AS readTo, complete_to_block AS completeTo,
                    chain_id AS chainId, router_address AS routerAddress
             FROM base_sync_cursor WHERE id = 1`,
        )
        .get() as SyncPlace | undefined;
    return row ?? { chainId: null, routerAddress: null, readTo: 0, completeTo: 0 };
}

/**
 * How far below a place the newest block may be, for the place to be this chain's all
 * the same: Base's provider can be behind, by minutes or an hour. 5½ hours at five blocks
 * a second; Base's two networks were 1.3 million blocks apart on 2026-12-26.
 */
const PROVIDER_BEHIND = 100_000;

/**
 * Make the place this network's and this router's. With another of either, both
 * readings start anew at the router's first block, and the sync counts as never
 * finished: how far another chain was read says nothing about this one. Returns
 * whether a place was given up. The rows stay, whatever chain they are from.
 *
 * A place from before migration 095 doesn't say its network. It is kept when it
 * can be this chain's: not far past the newest block, and not from before the router.
 * If it is another network's after all, the second reading closes the gap.
 */
export function keepPlaceFor(
    source: SettledSource,
    chain: { tip: number; deployBlock: number | null },
    database: Db = defaultDb,
): boolean {
    const router = source.routerAddress.toLowerCase();
    const place = getSyncPlace(database);
    if (place.chainId === source.chainId && place.routerAddress === router) return false;
    const canBeOurs =
        place.chainId == null &&
        (place.routerAddress == null || place.routerAddress === router) &&
        place.readTo <= chain.tip + PROVIDER_BEHIND &&
        place.readTo >= (chain.deployBlock ?? 0) - 1;
    database
        .prepare(
            canBeOurs
                ? `UPDATE base_sync_cursor SET chain_id = ?, router_address = ? WHERE id = 1`
                : `UPDATE base_sync_cursor
                   SET chain_id = ?, router_address = ?, last_synced_block_number = 0,
                       complete_to_block = 0, last_success_at = 0, last_synced_at = 0
                   WHERE id = 1`,
        )
        .run(source.chainId, router);
    return !canBeOurs && place.readTo > 0;
}

// -----------------------------------------------------------------------
// base_usdc_balance_cache
// -----------------------------------------------------------------------

export function upsertUsdcBalance(
    walletAddress: string,
    balanceUnits: bigint,
    asOfBlockNumber: number,
    asOfAt: number,
    database: Db = defaultDb,
): void {
    database
        .prepare(
            `INSERT INTO base_usdc_balance_cache (wallet_address, balance_units, as_of_block_number, as_of_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(wallet_address) DO UPDATE SET
                 balance_units = excluded.balance_units,
                 as_of_block_number = excluded.as_of_block_number,
                 as_of_at = excluded.as_of_at`,
        )
        .run(walletAddress.toLowerCase(), balanceUnits.toString(), asOfBlockNumber, asOfAt);
}

export function getUsdcBalance(
    walletAddress: string,
    database: Db = defaultDb,
): BaseUsdcBalanceCacheRow | null {
    const row = database
        .prepare(
            `SELECT wallet_address, balance_units, as_of_block_number, as_of_at
             FROM base_usdc_balance_cache
             WHERE wallet_address = ?`,
        )
        .get(walletAddress.toLowerCase()) as
        | {
              wallet_address: string;
              balance_units: string;
              as_of_block_number: number;
              as_of_at: number;
          }
        | undefined;
    if (!row) return null;
    return {
        walletAddress: row.wallet_address,
        balanceUnits: BigInt(row.balance_units),
        asOfBlockNumber: row.as_of_block_number,
        asOfAt: row.as_of_at,
    };
}

// -----------------------------------------------------------------------
// base_contract_state_cache (singleton)
// -----------------------------------------------------------------------

export function upsertContractState(
    state: {
        settlementRouterAddress: string;
        currentFeeBps: number;
        isPaused: boolean;
        feeRecipientAddress: string;
        asOfBlockNumber: number;
        asOfAt: number;
    },
    database: Db = defaultDb,
): void {
    database
        .prepare(
            `INSERT INTO base_contract_state_cache
                 (id, settlement_router_address, current_fee_bps, is_paused,
                  fee_recipient_address, as_of_block_number, as_of_at)
             VALUES (1, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
                 settlement_router_address = excluded.settlement_router_address,
                 current_fee_bps = excluded.current_fee_bps,
                 is_paused = excluded.is_paused,
                 fee_recipient_address = excluded.fee_recipient_address,
                 as_of_block_number = excluded.as_of_block_number,
                 as_of_at = excluded.as_of_at`,
        )
        .run(
            state.settlementRouterAddress.toLowerCase(),
            state.currentFeeBps,
            state.isPaused ? 1 : 0,
            state.feeRecipientAddress.toLowerCase(),
            state.asOfBlockNumber,
            state.asOfAt,
        );
}

// -----------------------------------------------------------------------
// base_settlement_event
// -----------------------------------------------------------------------

/**
 * Insert a Settled event row, deduplicated by the table's UNIQUE(tx_hash,
 * log_index) constraint. Returns true if a new row was written, false if
 * the (tx_hash, log_index) pair was already present. Addresses are lowercased
 * on write.
 *
 * Only for a payment that isn't stored yet: the sync goes through
 * storeSettledRange, which knows one that the chain has moved.
 */
export function upsertSettlementEvent(
    event: {
        blockNumber: number;
        txHash: string;
        logIndex: number;
        senderAddress: string;
        recipientAddress: string;
        amountUnits: bigint;
        feeUnits: bigint;
        tradeRef: string;
        settledAt: number;
        discoveredAt: number;
        /** When the network made its block, Unix ms. Null or left out: not known. */
        blockMadeAt?: number | null;
    },
    database: Db = defaultDb,
): boolean {
    const result = database
        .prepare(
            `INSERT OR IGNORE INTO base_settlement_event
                 (block_number, tx_hash, log_index, sender_address, recipient_address,
                  amount_units, fee_units, trade_ref, settled_at, discovered_at, block_made_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
            event.blockNumber,
            event.txHash.toLowerCase(),
            event.logIndex,
            event.senderAddress.toLowerCase(),
            event.recipientAddress.toLowerCase(),
            event.amountUnits.toString(),
            event.feeUnits.toString(),
            event.tradeRef.toLowerCase(),
            event.settledAt,
            event.discoveredAt,
            event.blockMadeAt ?? null,
        );
    return result.changes === 1;
}

/**
 * How long the second reading goes on asking for a stored settlement that the
 * answer leaves out, before it moves on without it. The answer may be the one at
 * fault: another Base node of the provider's may still have it.
 */
const ASK_AGAIN_FOR_MS = 10 * 60_000;

/**
 * Store what one search for the blocks `from` to `to` answered, and move the
 * places, all of it or nothing.
 *
 * `first`: the first reading's place moves to `to`. `old`: every one of these
 * blocks was at least 30 minutes old, so this can be their second reading: its
 * place moves too, unless a stored settlement is missing from the answer. Such a
 * row is marked and stays. It holds the place for ASK_AGAIN_FOR_MS, so the caller
 * asks again; then the place moves on without it.
 */
export function storeSettledRange(
    range: { from: number; to: number },
    events: SettledEvent[],
    source: SettledSource,
    reading: { first: boolean; old: boolean },
    at: number,
    database: Db = defaultDb,
): { added: number; complete: boolean; missing: MissingSettlement[] } {
    return database.transaction(() => {
        const added = storeSettledEvents(events, source, at, database);
        if (reading.first) recordSyncProgress(range.to, database);
        if (!reading.old) return { added, complete: false, missing: [] };

        const missing = markMissing(range, events, source, at, database);
        const complete = missing.every((m) => at - m.since >= ASK_AGAIN_FOR_MS);
        if (complete) {
            database.prepare(`UPDATE base_sync_cursor SET complete_to_block = ? WHERE id = 1`).run(range.to);
        }
        return { added, complete, missing };
    })();
}

/** A stored settlement, as far as it takes to tell whether an answer names it. */
interface StoredSettlement {
    id: number;
    block_number: number;
    log_index: number;
    sender_address: string;
    recipient_address: string;
    amount_units: string;
    trade_ref: string;
    chain_id: number | null;
    router_address: string | null;
}

/**
 * Whether a stored row is provably the payment `e`, which `source` answered for the
 * same transaction. A transaction runs once, so with the same router and the same
 * contents it is, wherever it stood. (Not the fee: that goes by the block.) A row from
 * before migration 095 doesn't say its router, and one transaction can pay the same
 * through two: it is `e` only at the very same place on the chain.
 */
function isSamePayment(row: StoredSettlement, e: SettledEvent, source: SettledSource): boolean {
    const sameContents =
        row.sender_address === e.senderAddress.toLowerCase() &&
        row.recipient_address === e.recipientAddress.toLowerCase() &&
        row.amount_units === e.amountUnits.toString() &&
        row.trade_ref === e.tradeRef.toLowerCase();
    if (!sameContents) return false;
    if (row.chain_id == null) return row.block_number === e.blockNumber && row.log_index === e.logIndex;
    return row.chain_id === source.chainId && row.router_address === source.routerAddress.toLowerCase();
}

/**
 * One row per payment, however often it is read and wherever it lands: when the chain
 * drops a block and the transaction comes back in another one, its log index changes
 * too, and UNIQUE(tx_hash, log_index) would take it for a second payment. So a row that
 * is provably the same payment (isSamePayment) gets the new place, and keeps when it was
 * first seen (settled_at, discovered_at). The time of its block (block_made_at) goes with
 * the place: the new block's, or none.
 *
 * In doubt the row stays as it is and the payment gets one of its own: counting one
 * twice can be put right, a row overwritten by another payment can't. That makes two of
 * one payment when a row from before migration 095 had moved, or when it came back in
 * another transaction. Whoever lists or adds up leaves the old one out
 * (ONE_ROW_PER_PAYMENT). Returns how many were new.
 */
function storeSettledEvents(events: SettledEvent[], source: SettledSource, at: number, database: Db): number {
    const byTx = new Map<string, Map<number, SettledEvent>>();
    for (const e of events) {
        const tx = e.txHash.toLowerCase();
        if (!byTx.has(tx)) byTx.set(tx, new Map());
        byTx.get(tx)!.set(e.logIndex, e);
    }
    const storedOf = database.prepare(
        `SELECT id, block_number, log_index, sender_address, recipient_address, amount_units, trade_ref, chain_id, router_address
         FROM base_settlement_event WHERE tx_hash = ? ORDER BY log_index`,
    );
    const setLogIndex = database.prepare(`UPDATE base_settlement_event SET log_index = ? WHERE id = ?`);
    const correct = database.prepare(
        `UPDATE base_settlement_event
         SET block_made_at = COALESCE(@madeAt, CASE WHEN block_number = @block THEN block_made_at END),
             block_number = @block, log_index = @logIndex, fee_units = @fee, chain_id = @chain, router_address = @router, missing_since = NULL
         WHERE id = @id`,
    );
    const own = database.prepare(`UPDATE base_settlement_event SET chain_id = ?, router_address = ? WHERE tx_hash = ? AND log_index = ?`);
    const router = source.routerAddress.toLowerCase();

    let added = 0;
    for (const [tx, answer] of byTx) {
        const stored = storedOf.all(tx) as StoredSettlement[];
        const rowOf = new Map<SettledEvent, StoredSettlement>();
        const unmatched = new Set(stored);
        // Those that didn't move first, so that of two equal payments each keeps its row.
        for (const moved of [false, true]) {
            for (const e of answer.values()) {
                if (rowOf.has(e)) continue;
                const row = [...unmatched].find((r) => (r.log_index !== e.logIndex) === moved && isSamePayment(r, e, source));
                if (!row) continue;
                rowOf.set(e, row);
                unmatched.delete(row);
            }
        }
        // The table holds a log index once for a transaction. A row that stands at one the
        // answer has for another payment makes room, below 0, where the chain has none.
        for (const row of stored) {
            const e = answer.get(row.log_index);
            if (e && rowOf.get(e) !== row) setLogIndex.run(-1 - row.id, row.id);
        }
        for (const e of answer.values()) {
            const row = rowOf.get(e);
            if (row) {
                correct.run({ madeAt: e.blockMadeAt, block: e.blockNumber, logIndex: e.logIndex, fee: e.feeUnits.toString(), chain: source.chainId, router, id: row.id });
                continue;
            }
            // settled_at has always been this moment, not the payment's: that is block_made_at.
            // INSERT OR IGNORE also passes over a row the table's CHECKs refuse: never silently.
            if (!upsertSettlementEvent({ ...e, settledAt: at, discoveredAt: at }, database)) {
                throw new Error(`settlement ${tx} (log ${e.logIndex}) could not be stored`);
            }
            own.run(source.chainId, router, tx, e.logIndex);
            added += 1;
        }
    }
    return added;
}

/**
 * The stored settlements of these blocks that the answer left out, marked with
 * when that was first so. A row from another network or router isn't asked for; one
 * from before migration 095 (NULL) is. Never removes one: that an answer lacks a
 * payment is no proof that it never happened, and the row may be the only trace.
 */
function markMissing(
    range: { from: number; to: number },
    events: SettledEvent[],
    source: SettledSource,
    at: number,
    database: Db,
): MissingSettlement[] {
    const answered = new Set(events.map((e) => `${e.txHash.toLowerCase()} ${e.logIndex}`));
    const rows = database
        .prepare(
            `SELECT id, tx_hash, log_index, block_number, missing_since FROM base_settlement_event
             WHERE block_number BETWEEN ? AND ?
               AND (chain_id IS NULL OR (chain_id = ? AND router_address = ?))`,
        )
        .all(range.from, range.to, source.chainId, source.routerAddress.toLowerCase()) as Array<{
            id: number; tx_hash: string; log_index: number; block_number: number; missing_since: number | null;
        }>;
    const mark = database.prepare(`UPDATE base_settlement_event SET missing_since = ? WHERE id = ?`);
    return rows
        .filter((row) => !answered.has(`${row.tx_hash} ${row.log_index}`))
        .map((row) => {
            if (row.missing_since == null) mark.run(at, row.id);
            return { txHash: row.tx_hash, blockNumber: row.block_number, since: row.missing_since ?? at };
        });
}

/**
 * How far from the old block a payment can come back: 83 minutes at five blocks a
 * second. BitCorn's goes within two minutes, MetaMask's while it is still waiting.
 */
const COMES_BACK_WITHIN_BLOCKS = 25_000;

/**
 * For a query on `base_settlement_event e`: leaves out the old row of a payment that
 * came back, so that one payment is listed and counted once. Only here: both rows stay
 * stored, and the row that takes its place is always one that the chain has shown since.
 *
 * 1. The same transaction in another block. It is in one block only, so a row from
 *    before migration 095 that this node has read again elsewhere is the old one.
 * 2. Another transaction with the same words. That is one payment only if the second
 *    reading didn't find the old one (missing_since) and the reference says so: before
 *    v1.18.55 two payments with one note had one reference, and without a note it was
 *    all zeros. So: a reference that no other found payment has, not zeros, read later
 *    than the old one and near it. In doubt both stay.
 */
export const ONE_ROW_PER_PAYMENT = (() => {
    const alike = `k.sender_address = e.sender_address AND k.recipient_address = e.recipient_address
                   AND k.amount_units = e.amount_units AND k.trade_ref = e.trade_ref`;
    return `NOT (e.chain_id IS NULL AND EXISTS (
                SELECT 1 FROM base_settlement_event k
                WHERE k.tx_hash = e.tx_hash AND k.block_number <> e.block_number AND k.chain_id IS NOT NULL AND ${alike}))
            AND NOT (e.missing_since IS NOT NULL AND e.trade_ref <> '0x${"0".repeat(64)}' AND EXISTS (
                SELECT 1 FROM base_settlement_event k
                WHERE k.id > e.id AND k.missing_since IS NULL AND ${alike}
                  AND k.chain_id = COALESCE(e.chain_id, k.chain_id) AND k.router_address = COALESCE(e.router_address, k.router_address)
                  AND ABS(k.block_number - e.block_number) <= ${COMES_BACK_WITHIN_BLOCKS}
                  AND 1 = (SELECT COUNT(*) FROM base_settlement_event o WHERE o.trade_ref = e.trade_ref AND o.missing_since IS NULL)))`;
})();

/** Count of rows in base_settlement_event. Used by tests + future admin endpoints. */
export function countSettlementEvents(database: Db = defaultDb): number {
    const row = database
        .prepare(`SELECT COUNT(*) as n FROM base_settlement_event`)
        .get() as { n: number };
    return row.n;
}

export function getContractState(database: Db = defaultDb): BaseContractStateCacheRow | null {
    const row = database
        .prepare(
            `SELECT settlement_router_address, current_fee_bps, is_paused,
                    fee_recipient_address, as_of_block_number, as_of_at
             FROM base_contract_state_cache WHERE id = 1`,
        )
        .get() as
        | {
              settlement_router_address: string;
              current_fee_bps: number;
              is_paused: number;
              fee_recipient_address: string;
              as_of_block_number: number;
              as_of_at: number;
          }
        | undefined;
    if (!row) return null;
    return {
        settlementRouterAddress: row.settlement_router_address,
        currentFeeBps: row.current_fee_bps,
        isPaused: row.is_paused === 1,
        feeRecipientAddress: row.fee_recipient_address,
        asOfBlockNumber: row.as_of_block_number,
        asOfAt: row.as_of_at,
    };
}

// -----------------------------------------------------------------------
// base_settlement_event — fee aggregation (treasury fee-revenue read)
// -----------------------------------------------------------------------

/** One aggregation bucket, exact in USDC base units. */
export interface SettlementFeeTotals {
    feeUnits: bigint;
    grossUnits: bigint;
    settlementCount: number;
    /** The oldest block counted; null when nothing was. */
    firstBlock: number | null;
    /** How many of them have no block time (migration 105). */
    untimedCount: number;
}

/**
 * Sum fees and gross across settlements, optionally only those since `sinceMs`: a
 * time, never a number of blocks, because Base's pace changes. It goes by when the
 * payment's block was made, and where that isn't known by when this node read the
 * payment, which is never earlier: such a one can count for too long, never too short.
 * One payment counts once (ONE_ROW_PER_PAYMENT).
 *
 * ⚠ THE SUMMING IS DELIBERATELY IN JS, NOT SQL. Do NOT "optimize" this into
 * `SELECT SUM(fee_units) …`. `fee_units` and `amount_units` are TEXT columns
 * (migration 046, so a uint256 can't overflow an int64 and so the stored form
 * matches the TS bigint representation). SQLite's SUM() over TEXT coerces each
 * value to REAL — an IEEE-754 double — which is exact only up to 2^53. A single
 * settlement can't reach that, but a running total can, and the failure is
 * silent: no error, no warning, just a number that quietly stops being right
 * once it gets big enough. Reading strings and folding them with BigInt is
 * exact at any magnitude.
 *
 * Returns bigints; formatting happens exactly once, at the handler edge.
 */
export function sumSettlementFees(
    sinceMs?: number,
    database: Db = defaultDb,
): SettlementFeeTotals {
    const rows = (
        sinceMs == null
            ? database
                  .prepare(`SELECT block_number, block_made_at, fee_units, amount_units FROM base_settlement_event e WHERE ${ONE_ROW_PER_PAYMENT}`)
                  .all()
            : database
                  .prepare(
                      `SELECT block_number, block_made_at, fee_units, amount_units FROM base_settlement_event e
                       WHERE COALESCE(block_made_at, discovered_at) >= ? AND ${ONE_ROW_PER_PAYMENT}`,
                  )
                  .all(sinceMs)
    ) as Array<{ block_number: number; block_made_at: number | null; fee_units: string; amount_units: string }>;

    let feeUnits = 0n;
    let grossUnits = 0n;
    let firstBlock: number | null = null;
    let untimedCount = 0;
    for (const r of rows) {
        if (firstBlock == null || r.block_number < firstBlock) firstBlock = r.block_number;
        if (r.block_made_at == null) untimedCount += 1;
        feeUnits += BigInt(r.fee_units);
        grossUnits += BigInt(r.amount_units);
    }
    return { feeUnits, grossUnits, settlementCount: rows.length, firstBlock, untimedCount };
}
