// Stablecoin rail HTTP client extensions.
//
// Spec: bitcorn-research/specs/2026-05-20-stablecoin-settlement-rail-v1.md §8
// Spec amendment: bitcorn-research/specs/2026-05-26-stablecoin-rail-frontend-ux.md
//
// Reuses ../api/client.ts's apiFetch wrapper. No JWT/Bearer auth — the
// /api/stablecoin/* endpoints follow the same local-network trust model as
// the subscription endpoints (member identity derived server-side from the
// local LND pubkey via getNodeInfo()).
//
// Types mirror app/api/src/stablecoin/types.ts byte-for-byte — bigint amounts
// are wire-serialized as strings to survive JSON; the frontend parses them
// back via BigInt() at display time when arithmetic is needed.

import { apiFetch } from "../api/client";
import type { OnrampSession } from "../onramp/onrampSession";

export type RailStalenessLabel = "never_synced" | "fresh" | "stale" | "very_stale";

export interface ChallengeRequest {
  wallet_address: string;
}

export interface ChallengeResponse {
  message: string;
  nonce: string;
  expires_at: number;
}

export interface ScreenRequest {
  recipient_address: string;
  sender_address: string;
  amount_units: string;
}

export interface ScreenResponse {
  /** `unavailable`: the node has no list, or none read in the last 7 days. */
  result: "clear" | "listed" | "unavailable";
  listed: "recipient" | "own_wallet" | null;
}

export interface WalletRegisterRequest {
  message: string;
  signature: string;
  kind?: "bitcorn";
  /** With that kind: the wallet the member was asked about replacing, or null. */
  replaces?: string | null;
}

export interface WalletRegisterResponse {
  wallet_address: string;
  registered_at: number;
}

export interface WalletStatusResponse {
  wallet_address: string | null;
  registered_at: number | null;
  /** Since then, by the node's clock, which may not be this computer's. Below 0 when the node's was set back. */
  registered_seconds_ago: number | null;
  is_active: boolean;
  /** All three only on a node that offers the BitCorn wallet (docs/API.md). `wallet_kind: "bitcorn"` alone: it did, and the last wallet this member linked is one. */
  bitcorn_wallet_url?: string;
  /** Which wallet is linked; `other` is MetaMask. */
  wallet_kind?: "bitcorn" | "other" | null;
  /** Not Base's main network: no real money belongs at this address. */
  test_network?: boolean;
}

/** A payment as it is asked of a wallet, by the random reference it goes out with. */
export interface PaymentRequest {
  trade_ref: string;
  recipient_address: string;
  amount_units: string;
  /** The member's own words. They stay on the node. Left out: whatever the node has stays. */
  note?: string | null;
}

export type TicketRequest = { for: "new_wallet" | "linked_wallet" } | { for: "payment"; payment: PaymentRequest; attempt: string };
/** Only `not_a_member` is about the member. */
export type TicketResponse = { ticket: string } | { ticket: null; why: "not_a_member" | "limit" | "unreachable" | "not_set_up" | "other_wallet" };

/** A payment that left, or may have, and that the node hasn't seen on the chain yet. */
export interface AskedPayment {
  trade_ref: `0x${string}`;
  /** The wallet it was asked of: not always the one linked now. */
  wallet_address: `0x${string}`;
  recipient_address: `0x${string}`;
  amount_units_raw: string;
  note: string | null;
  /** The first time. */
  asked_at: number;
  /** `maybe`: nobody has said how it ended. Never "not paid". */
  state: "maybe" | "sent";
  tx_hash: `0x${string}` | null;
}

/** A payment that went, from a wallet of this member's that isn't linked now. For four weeks. */
export interface WentPayment extends Omit<AskedPayment, "asked_at" | "state"> {
  /** null: it was never written down on the node. */
  asked_at: number | null;
  /** On the network by then: when its block was made, or, where the node doesn't know that, when it read it. null while it hasn't. */
  seen_at: number | null;
  by: "bitcorn" | "other";
  /** The node has read it from the network. False: it was only told so, and any device on the member's network can tell it that. It holds a bill then, and nothing more. */
  indexed: boolean;
}

/** The member's own name for an address, from the node. Anything on their network can change one: the wallet's window checks it. */
export interface SavedName {
  /** Small letters. */
  address: string;
  name: string;
  /** Their account elsewhere, not somebody they pay. */
  place: boolean;
}

export interface BalanceResponse {
  wallet_address: string;
  balance_units_raw: string;
  decimals: number;
  balance_human: string;
  as_of_block_number: number;
  as_of_at: number;
  staleness_seconds: number;
  staleness_label: RailStalenessLabel;
}

export interface ContractStateResponse {
  settlement_router_address: string;
  current_fee_bps: number;
  is_paused: boolean;
  fee_recipient_address: string;
  as_of_block_number: number;
  as_of_at: number;
}

export interface SyncCursorResponse {
  last_synced_block_number: number;
  /** Legacy alias of `last_success_at` (API migration 053). */
  last_synced_at: number;
  /**
   * Last tick that proved the Settled stream current. Drives the staleness
   * banner. OPTIONAL because an API container predating migration 053 won't send
   * it — the same reachable-mismatch reasoning as SettlementRow.net_units_raw
   * above (dev server on :3200 against a separately-run API, and the documented
   * per-service Umbrel recovery pull).
   */
  last_success_at?: number;
  /** Last tick that RAN. Diagnostic only; nothing user-facing reads it. */
  last_attempt_at?: number;
  /**
   * Every settlement made on `chain_id` through `settlement_router_address`, up to and
   * including `block_number`, is in the node's list. The one to go by before saying that
   * a payment never went: a payment in a later block can be missing. Null: nothing is
   * promised yet. Missing: an API from before it. `made_at`: when the network made that
   * block, in Unix ms, when the node knows.
   */
  complete_to?: { chain_id: number; settlement_router_address: string; block_number: number; made_at?: number } | null;
  staleness_seconds: number;
  staleness_label: RailStalenessLabel;
}

export interface SettlementRow {
  block_number: number;
  tx_hash: string;
  log_index: number;
  sender_address: string;
  recipient_address: string;
  /** GROSS — what the contract pulled from the sender. */
  amount_units_raw: string;
  fee_units_raw: string;
  /**
   * What the recipient was credited (`amount - fee`), in base units.
   *
   * OPTIONAL ON PURPOSE: an API container that predates this field won't
   * send it. That is a reachable state, not a hypothetical — the web dev
   * server (`npm run dev`, :3200) resolves API_BASE to a SEPARATELY-RUN
   * API on :3101 (config/api.ts:13-16), so a new bundle against an older API
   * is the normal development configuration. On Umbrel both images are
   * pinned to one version tag, but the documented half-installed recovery
   * (CLAUDE.md § Umbrel Gotchas) pulls them per-service and can leave the
   * pair briefly mismatched.
   *
   * Nothing validates this response shape (apiFetch casts), so declaring
   * it non-optional would let `undefined` reach a formatter and render
   * "undefined USDC" on a farmer's receipt — the same class of crash as
   * the `pubkey.slice()` scar in CLAUDE.md § Hard-Won Gotchas. The
   * selector in settlementAmounts.ts derives net from gross - fee when
   * this is absent.
   */
  net_units_raw?: string;
  amount_human: string;
  fee_human: string;
  trade_ref: string;
  /** When the node read it, in both, which can be days later. Never the payment's own time. */
  settled_at: number;
  discovered_at: number;
  /** When the network made its block, Unix ms. null: the node doesn't know. Missing: an API from before it. */
  block_made_at?: number | null;
  /** Since when the network no longer has it, Unix ms: then it is neither paid nor received. null: it has it. Missing: an API from before it. */
  missing_since?: number | null;
  direction: "sent" | "received";
  /** The member's own note, when the node has one. */
  note?: string;
}

export interface SettlementsResponse {
  settlements: SettlementRow[];
  next_before_block: number | null;
}

/** The API also sells ETH; no page offers it (R-106: members pay in USDC only). */
export type OnrampAsset = "USDC";

/** `wallet_address` is the linked wallet, from the node's database. */
export interface OnrampSessionResponse extends OnrampSession {
  asset: OnrampAsset;
}

export const stablecoinApi = {
  getWalletStatus: () =>
    apiFetch<WalletStatusResponse>("/api/stablecoin/wallet"),

  requestChallenge: (walletAddress: string) =>
    apiFetch<ChallengeResponse>("/api/stablecoin/wallet/challenge", {
      method: "POST",
      body: JSON.stringify({ wallet_address: walletAddress }),
    }),

  /** The sanctions check before a send, answered from the node's own list. */
  screen: (body: ScreenRequest) =>
    apiFetch<ScreenResponse>("/api/stablecoin/screen", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  registerWallet: (message: string, signature: string, kind?: "bitcorn", replaces?: string | null) =>
    apiFetch<WalletRegisterResponse>("/api/stablecoin/wallet", {
      method: "POST",
      body: JSON.stringify({ message, signature, kind, replaces } satisfies WalletRegisterRequest),
    }),

  /** Just before the BitCorn wallet is asked for something BitCorn pays for. A payment is written down on the node by it. */
  getTicket: (body: TicketRequest) =>
    apiFetch<TicketResponse>("/api/stablecoin/wallet/ticket", {
      method: "POST",
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12_000),
    }),

  getAskedPayments: () => apiFetch<{ payments: AskedPayment[]; went: WentPayment[] }>("/api/stablecoin/payments/asked", { signal: AbortSignal.timeout(12_000) }),

  /** The note of a payment by another wallet than the BitCorn one. */
  keepNote: (payment: PaymentRequest) =>
    apiFetch<void>("/api/stablecoin/payments/note", { method: "POST", body: JSON.stringify(payment) }),

  getNames: () => apiFetch<{ names: SavedName[] }>("/api/stablecoin/names"),
  saveName: (name: SavedName) => apiFetch<SavedName>("/api/stablecoin/names", { method: "POST", body: JSON.stringify(name) }),
  removeName: (address: string) => apiFetch<void>(`/api/stablecoin/names/${address}`, { method: "DELETE" }),

  /** `attempt`: whose "no" it is. The node takes only the last request's. */
  endPayment: (tradeRef: string, state: "not_sent" | "dismissed" | "sent", txHash?: string, attempt?: string) =>
    apiFetch<void>("/api/stablecoin/payments/ended", {
      method: "POST",
      body: JSON.stringify({ trade_ref: tradeRef, state, tx_hash: txHash, attempt }),
      signal: AbortSignal.timeout(12_000),
    }),

  unregisterWallet: () =>
    apiFetch<void>("/api/stablecoin/wallet", { method: "DELETE" }),

  getBalance: () => apiFetch<BalanceResponse>("/api/stablecoin/balance"),

  createOnrampSession: (asset: OnrampAsset, signal?: AbortSignal) =>
    apiFetch<OnrampSessionResponse>("/api/stablecoin/onramp-session", {
      method: "POST",
      body: JSON.stringify({ asset }),
      signal,
    }),

  getContractState: () =>
    apiFetch<ContractStateResponse>("/api/stablecoin/contract-state"),

  getSyncCursor: (signal?: AbortSignal) =>
    apiFetch<SyncCursorResponse>("/api/stablecoin/sync-cursor", { signal }),

  /** `below`: only those under this one, which may be in the middle of a block. `withoutDust`: not what came in under a cent. */
  getSettlements: (params?: { beforeBlock?: number; below?: SettlementRow; limit?: number; withoutDust?: boolean; signal?: AbortSignal }) => {
    const qs = new URLSearchParams();
    if (params?.beforeBlock !== undefined) {
      qs.set("before_block", String(params.beforeBlock));
    }
    if (params?.below) {
      // An API from before `before_log_index` gives that whole block again, and never less than was asked for.
      qs.set("before_block", String(params.below.block_number + 1));
      qs.set("before_log_index", String(params.below.log_index));
    }
    if (params?.withoutDust) qs.set("without_dust", "1");
    if (params?.limit !== undefined) {
      qs.set("limit", String(params.limit));
    }
    const suffix = qs.toString() ? `?${qs}` : "";
    return apiFetch<SettlementsResponse>(`/api/stablecoin/settlements${suffix}`, { signal: params?.signal });
  },
};
