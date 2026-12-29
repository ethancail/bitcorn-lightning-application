// TypeScript types for the BASE sync subsystem.
//
// Spec: bitcorn-research/specs/2026-05-20-stablecoin-settlement-rail-v1.md §7
//
// Numeric values from on-chain (balances, fee amounts) are kept as
// `bigint` in memory and serialized to TEXT in SQLite. The Worker
// returns them as decimal strings via its ABI decoder; this module
// parses to bigint, stores as string, never as Number (USDC at 6
// decimals stays within int64 but defensively avoiding float precision
// loss is cheaper than a future debugging session).

export interface MemberBaseWalletRow {
    id: number;
    memberPubkey: string;
    walletAddress: string; // always lowercased on write
    registeredAt: number;
    isActive: boolean;
}

export interface BaseSyncCursorRow {
    lastSyncedBlockNumber: number;
    /** Last tick that RAN (migration 053). Diagnostic; drives no UI. */
    lastAttemptAt: number;
    /**
     * When the last tick that read the whole Settled stream BEGAN (migration
     * 053): it looked no further than the tip it read then. This is the
     * staleness signal. 0 = never — the seeded sentinel, rendered as
     * `never_synced` rather than as an absurd age.
     */
    lastSuccessAt: number;
}

/** The network and the router that settlements are read from. */
export interface SettledSource {
    chainId: number;
    routerAddress: string;
}

/** How far the two readings of the settlements have come, and whose place it is (migration 095). */
export interface SyncPlace {
    /** Null: a place from before migration 095 that no run has confirmed yet, or none at all. */
    chainId: number | null;
    routerAddress: string | null;
    /** The first reading: last_synced_block_number. */
    readTo: number;
    /** The second: every block up to here was read when it was at least 30 minutes old. 0: none yet. */
    completeTo: number;
}

/** One Settled event as it is stored. */
export interface SettledEvent {
    blockNumber: number;
    txHash: string;
    logIndex: number;
    senderAddress: string;
    recipientAddress: string;
    amountUnits: bigint;
    feeUnits: bigint;
    tradeRef: string;
    /** When the network made its block, Unix ms (migration 105). Null: the Worker didn't say. */
    blockMadeAt: number | null;
}

/** A stored settlement that the second reading didn't find. */
export interface MissingSettlement {
    txHash: string;
    blockNumber: number;
    /** When it first wasn't found, unix ms. */
    since: number;
}

export interface BaseUsdcBalanceCacheRow {
    walletAddress: string;
    balanceUnits: bigint;
    asOfBlockNumber: number;
    asOfAt: number;
}

export interface BaseContractStateCacheRow {
    settlementRouterAddress: string;
    currentFeeBps: number;
    isPaused: boolean;
    feeRecipientAddress: string;
    asOfBlockNumber: number;
    asOfAt: number;
}

// ─── Worker response shapes (mirror the Worker's handler outputs) ─────

export interface WorkerContractInfoResponse {
    chain_id: number | null;
    settlement_router_address: string | null;
    settlement_router_deploy_block: number | null;
    usdc_token_address: string | null;
    current_fee_bps: number | null;
    is_paused: boolean | null;
    as_of_block_number: number | null;
    rpc_status: "ok" | "unconfigured" | "upstream_error";
}

export interface WorkerContractStateResponse {
    contract: string;
    signature: string;
    result: string | number | boolean | unknown;
    as_of_block_number: number;
}

export interface WorkerBalanceResponse {
    address: string;
    token: string;
    token_symbol: string | null;
    balance_raw: string;
    decimals: number;
    balance_human: string;
    as_of_block_number: number;
}

// Shape returned by POST /base/events (Worker PR #199). The Worker decodes
// each log against the requested event's spec and returns a `decoded` object
// whose keys depend on the event. For Settled, the keys are the five fields
// below (snake_case to match the Worker's serialization).
export interface DecodedSettledFields {
    sender: string;
    recipient: string;
    trade_ref: string;
    amount: string; // bigint as decimal string
    fee: string; // bigint as decimal string
}

export interface DecodedLog {
    block_number: number;
    tx_hash: string;
    log_index: number;
    /** Unix seconds. Null: its provider doesn't say. Missing: a Worker from before it. */
    block_timestamp?: number | null;
    decoded: Record<string, string | number | boolean>;
}

export interface WorkerEventsResponse {
    event: string;
    contract: string;
    from_block: number;
    to_block: number;
    logs: DecodedLog[];
    decode_errors: Array<{ tx_hash: string; log_index: string; error: string }>;
    as_of_block_number: number;
}

// ─── Sync loop result type (for logging + the future /api/base/* admin endpoints) ─────

export interface SyncTickResult {
    started_at: number;
    finished_at: number;
    skipped_reason?:
        | "in_progress"
        | "no_wallets"
        | "worker_not_configured"
        /**
         * The Worker is configured, but for a DIFFERENT chain than this node's
         * BASE_CHAIN_ID. Deliberately a distinct state from
         * `worker_not_configured`: they need different operator actions (set the
         * Worker's vars vs. correct the chain they point at), and conflating them
         * would send an operator looking for a missing value that is present.
         */
        | "worker_chain_mismatch";
    wallets_attempted: number;
    wallets_succeeded: number;
    wallets_failed: number;
    contract_state_synced: boolean;
    cursor_advanced_to?: number;
    // ─── Step 5 (event sync) per PR #200 ───
    events_processed: number; // count of Settled rows newly written this tick
    events_already_indexed: number; // duplicates skipped by UNIQUE(tx_hash, log_index)
    decode_errors_count: number; // malformed logs surfaced by the Worker
    event_chunks_attempted: number; // number of /base/events calls in this tick, both readings
    /** The run's time was up before everything was read, and nothing failed: the loop starts the next one at once. */
    run_again?: boolean;
    /**
     * Something is half done, so the next run comes in a minute, also while nobody looks: the
     * Worker named another router for the first time, a stored settlement wasn't found and is
     * asked for again, or there is more to read. Never for a run that got nowhere.
     */
    soon?: boolean;
    /** Settlements the first reading had missed and the second one found. */
    found_by_second_reading: number;
    /** `refused`: the Worker answered 401 or 403. */
    errors: Array<{ context: string; error: string; refused?: true }>;
}
