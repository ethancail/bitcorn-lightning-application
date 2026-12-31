// TypeScript types for the stablecoin rail's HTTP surface.
//
// Spec: bitcorn-research/specs/2026-05-20-stablecoin-settlement-rail-v1.md §8
// Spec amendment: bitcorn-research/specs/2026-05-26-stablecoin-rail-frontend-ux.md
//
// The HTTP types are conservative — strings everywhere bigint would
// overflow JSON (USDC amounts, fees, raw balances), explicit nullability
// for fields that come from cache rows that may not exist yet. The
// frontend (Phase 2 PR) parses bigints back from these strings.

export interface SiweChallengeNonceRow {
    id: number;
    memberPubkey: string;
    walletAddress: string;
    nonce: string;
    issuedAt: number;
    expiresAt: number;
}

// ─── /api/stablecoin/screen ──────────────────────────────────────────────

export interface ScreenRequest {
    recipient_address: string;
    /** The member's own wallet, the one sending. */
    sender_address: string;
    /** USDC base units; kept on the hit row only. */
    amount_units: string;
}

export interface ScreenResponse {
    /** `unavailable`: no list, or none read in the last 7 days. */
    result: "clear" | "listed" | "unavailable";
    /** Whose address is listed, when `result` is `listed`. */
    listed: "recipient" | "own_wallet" | null;
}

// ─── /api/stablecoin/wallet/challenge ────────────────────────────────────

export interface ChallengeRequest {
    wallet_address: string;
}

export interface ChallengeResponse {
    /** Full EIP-4361 SIWE message to be signed by the member's wallet. */
    message: string;
    /** Same nonce surfaced separately for client-side display. */
    nonce: string;
    /** Unix ms; the signature must be submitted before this. */
    expires_at: number;
}

// ─── POST /api/stablecoin/wallet ─────────────────────────────────────────

export interface WalletRegisterRequest {
    /** The signed SIWE message (verbatim what the wallet signed). */
    message: string;
    /** Hex-encoded ECDSA signature returned by the wallet. */
    signature: string;
    /** "bitcorn" when the page got the signature from the BitCorn wallet. */
    kind?: WalletKind;
    /** With that kind: the wallet the member was told this one replaces, or null when they were told of none. */
    replaces?: string | null;
}

/** Which wallet is linked: `other` is MetaMask, and every wallet from before migration 093. */
export type WalletKind = "bitcorn" | "other";

export interface WalletRegisterResponse {
    wallet_address: string;
    registered_at: number;
}

// ─── GET /api/stablecoin/wallet ──────────────────────────────────────────

export interface WalletStatusResponse {
    wallet_address: string | null;
    registered_at: number | null;
    /** Since registered_at, by this node's clock at the time of the answer: a browser's may differ. Below 0 when the node's was set back. */
    registered_seconds_ago: number | null;
    is_active: boolean;
    /** All three only when this node offers the BitCorn wallet (BITCORN_WALLET_URL). `wallet_kind: "bitcorn"` alone: it did, and the last wallet this member linked is one. */
    bitcorn_wallet_url?: string;
    wallet_kind?: WalletKind | null;
    /** Not Base's main network: the money here isn't real, and real money sent to this address may be lost. */
    test_network?: boolean;
}

// ─── The BitCorn wallet: tickets, and payments asked of it ───────────────

export interface PaymentRequest {
    /** Random, new for every payment, and the same when asking again for that one. */
    trade_ref: string;
    recipient_address: string;
    amount_units: string;
    /** The member's own words. They stay on this node. Left out: whatever this node has stays. Null or empty: none. */
    note?: string | null;
}

/**
 * `linked_wallet` and `payment` are for the wallet this node has linked; the caller can't name one.
 * `attempt`: a name for this one request to the wallet, so that its "no" can't close a later one (PaymentEnded).
 */
export type TicketRequest = { for: "new_wallet" | "linked_wallet" } | { for: "payment"; payment: PaymentRequest; attempt?: string };

export type TicketResponse =
    | { ticket: string }
    /**
     * BitCorn won't pay for this one, and why: no active membership; too many this hour; nobody could be asked; something is
     * set up wrong on BitCorn's side; or the payment was asked of a wallet that isn't linked any more. Only the first is about
     * the member.
     */
    | { ticket: null; why: "not_a_member" | "limit" | "unreachable" | "not_set_up" | "other_wallet" };

/** POST /api/stablecoin/payments/ended. A "no" is one request's, and counts only while that is the last one there was. */
export type PaymentEnded = { trade_ref: string } & ({ state: "not_sent"; attempt: string } | { state: "dismissed" } | { state: "sent"; tx_hash: string });

export interface AskedPayment {
    trade_ref: string;
    /** The wallet it was asked of: not always the one linked now. */
    wallet_address: string;
    recipient_address: string;
    amount_units_raw: string;
    note: string | null;
    /** Unix ms: the first time it was asked for. */
    asked_at: number;
    /** `maybe`: nobody has said how it ended. Never "not paid". */
    state: "maybe" | "sent";
    tx_hash: string | null;
}

/** The member's own name for an address (payeeNames.ts). `place`: their account elsewhere, not somebody they pay. */
export interface SavedName {
    /** Small letters. */
    address: string;
    name: string;
    place: boolean;
}
export type SavedNameRequest = Omit<SavedName, "place"> & { place?: boolean };
export interface SavedNamesResponse {
    names: SavedName[];
}

/** A payment that went, from a wallet of this member's that isn't the linked one any more. The linked one's own are in GET /settlements. */
export interface WentPayment extends Omit<AskedPayment, "asked_at" | "state"> {
    /** null: it was never written down here. */
    asked_at: number | null;
    /** On the network by then: when its block was made, or, where this node doesn't know that, when the indexer read it, which is later. Null while it hasn't read it. */
    seen_at: number | null;
    by: WalletKind;
    /** The indexer has read it from the network. False: somebody told this node so, and any device on the member's network can. */
    indexed: boolean;
}

export interface AskedPaymentsResponse {
    payments: AskedPayment[];
    /** For four weeks, so that the same bill isn't paid again with the wallet linked now. */
    went: WentPayment[];
}

// ─── GET /api/stablecoin/balance ─────────────────────────────────────────

export interface BalanceResponse {
    wallet_address: string;
    balance_units_raw: string; // bigint serialized
    decimals: number;
    balance_human: string;
    as_of_block_number: number;
    as_of_at: number;
    staleness_seconds: number;
    /**
     * Classified by classifyRailStaleness (the rail's 3/15-min thresholds), so
     * it carries the RAIL label type — matching what the web client already
     * declared for this field (web client.ts BalanceResponse). It was typed as
     * the generic base/staleness.ts StalenessLabel here only because the two
     * unions happened to be identical before `never_synced` existed; the
     * mismatch was latent, not intentional.
     *
     * `never_synced` is unreachable in practice for a BALANCE: the cache row is
     * only ever written on a successful read, so as_of_at is always > 0. The
     * union is widened to match the classifier's real return type rather than to
     * describe a reachable state.
     */
    staleness_label: RailStalenessLabel;
}

// ─── GET /api/stablecoin/contract-state ──────────────────────────────────

export interface ContractStateResponse {
    settlement_router_address: string;
    current_fee_bps: number;
    is_paused: boolean;
    fee_recipient_address: string;
    as_of_block_number: number;
    as_of_at: number;
}

// ─── GET /api/stablecoin/sync-cursor ─────────────────────────────────────

export type RailStalenessLabel = "never_synced" | "fresh" | "stale" | "very_stale";

export interface SyncCursorResponse {
    /**
     * The last block read, kept chunk by chunk. Above 0 while staleness_label is
     * `never_synced`: a first sync that is part finished, so the settlements
     * served so far are only a part of the history.
     */
    last_synced_block_number: number;
    /**
     * Alias of `last_success_at`, kept for wire compatibility with an older web
     * bundle. Migration 053 split attempt from success; this field carries the
     * SUCCESS timestamp, which is what it always claimed to mean.
     */
    last_synced_at: number;
    /** When the last tick that read the whole Settled stream began (migration 053). */
    last_success_at: number;
    /**
     * Last tick that RAN. Diagnostic — deliberately NOT what the staleness
     * banner reads, because liveness is not freshness. Surfaced so an operator
     * can distinguish "the loop is dead" from "the loop is alive but the stream
     * is stuck" without shelling into the container.
     */
    last_attempt_at: number;
    /** 0 when never synced — there is no meaningful age to report. */
    staleness_seconds: number;
    /**
     * Every settlement made on `chain_id` through `settlement_router_address`, up to
     * and including `block_number`, is in this node's list: each of those blocks was
     * read when it was at least 30 minutes old. Null: nothing is promised yet.
     *
     * The one to go by before saying that a payment never went. The blocks after it,
     * up to last_synced_block_number, were read once, seconds after they were made,
     * and a payment in them can be missing. A payment through another router isn't
     * covered at any block.
     *
     * `made_at`: when the network made that block, in Unix ms. Only where the BitCorn
     * wallet is on, and only when this node knows (bitcornWallet.ts, madeAt).
     */
    complete_to: { chain_id: number; settlement_router_address: string; block_number: number; made_at?: number } | null;
    /**
     * The §7 rail-specific label using 3-minute / 15-minute thresholds, plus the
     * distinct `never_synced` state for a cursor that has no successful sync on
     * record. Distinct from base/staleness.ts's general 5min/30min thresholds —
     * the rail-frontend amendment locked tighter thresholds for the banner.
     */
    staleness_label: RailStalenessLabel;
}

// ─── GET /api/stablecoin/settlements ─────────────────────────────────────

export interface SettlementRow {
    block_number: number;
    tx_hash: string;
    log_index: number;
    sender_address: string;
    recipient_address: string;
    amount_units_raw: string; // bigint serialized — GROSS, pulled from the sender
    fee_units_raw: string; // bigint serialized
    /**
     * What the RECIPIENT was actually credited: `amount - fee`, in base
     * units. The Settled event emits gross and fee only, so this is
     * derived — see toSettlementRow(). The contract computes the same
     * quantity as `netToRecipient` (SettlementRouter.sol:267) and
     * transfers exactly it, so this is an exact integer identity, not an
     * estimate.
     *
     * Deliberately has NO `net_human` sibling. The two-decimal
     * `*_human` fields are truncated (formatUsdcUnits), and a truncated
     * net does not reconcile against a truncated gross and fee: at 25bps
     * on 45001.00 USDC the three render as 45001.00 / 112.50 / 44888.49,
     * where the displayed subtraction gives 44888.50. Emitting a 2dp net
     * would invite consumers to reproduce that contradiction. Consumers
     * that display net should format from these base units at the
     * precision their surface needs.
     */
    net_units_raw: string; // bigint serialized
    amount_human: string;
    fee_human: string;
    trade_ref: string;
    /** When this node read the payment, in both, Unix ms: that can be days later. Never the payment's own time. */
    settled_at: number;
    discovered_at: number;
    /** When the network made the payment's block, Unix ms. Null: this node doesn't know. */
    block_made_at: number | null;
    /** Since when the network no longer has this payment, Unix ms (`base_settlement_event.missing_since`). Null: it has it. */
    missing_since: number | null;
    /** "sent" or "received" relative to the member's registered wallet. */
    direction: "sent" | "received";
    /** The member's own note on a payment they sent, when this node has one (migration 093) and offers the BitCorn wallet. */
    note?: string;
}

export interface SettlementsResponse {
    settlements: SettlementRow[];
    /** Page cursor — next page would query `?before_block=<this>`. Null if no more. */
    next_before_block: number | null;
}

// ─── GET /api/admin/rail/fee-revenue (treasury-only) ─────────────────────

/** One aggregation bucket. See stablecoin/feeRevenue.ts for what it means. */
export interface RailFeeTotals {
    /** Exact sum in USDC base units, decimal string. This is the contract. */
    fee_units_raw: string;
    /** Truncated to 2dp by formatUsdcUnits — display only, never arithmetic. */
    fee_human: string;
    gross_units_raw: string;
    gross_human: string;
    settlement_count: number;
}

export interface RailFeeWindowTotals extends RailFeeTotals {
    /** Where the window starts, in ms: 24 hours before the last successful sync began.
     *  It counts what this node indexed since then. */
    from_at: number;
    /** How many of these settlements have no block time here. Those count by when this node read them. */
    untimed_count: number;
    /** The oldest block counted (to_block when nothing was) and the last synced
     *  one. Information only: the window goes by time. */
    from_block: number;
    to_block: number;
}

export interface RailFeeRevenueResponse {
    all_time: RailFeeTotals;
    last_24h: RailFeeWindowTotals;
    /** Deliberately in the same payload as the numbers: a figure is only a
     *  fact when the cursor is fresh. */
    freshness: {
        last_synced_block_number: number;
        /** 0 is the never-synced sentinel, not a timestamp. */
        last_success_at: number;
        staleness_seconds: number;
        staleness_label: RailStalenessLabel;
    };
    /** Fees were DELIVERED, not merely accrued — the Settled event is emitted
     *  after the fee transfer and SafeERC20 reverts on failure. Sweeps are not
     *  tracked, so this is cumulative delivery, not a balance. */
    basis: "delivered";
    /** CURRENT fee recipient. Does NOT describe historical attribution. */
    fee_recipient_address: string | null;
    currency: "USDC";
    decimals: number;
}

export interface OnrampSessionRequest {
    asset: "USDC" | "ETH";
}

export interface OnrampSessionResponse {
    /** Coinbase's page. Single use, and it expires after 5 minutes. */
    url: string;
    /** Where Coinbase delivers: the linked wallet, from the node's database. */
    wallet_address: string;
    asset: "USDC" | "ETH";
}
