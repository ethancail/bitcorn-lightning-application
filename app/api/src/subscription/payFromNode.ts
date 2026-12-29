// Subscription pay-from-node — the backend behind the "I have BTC →
// Pay from this node" modal path.
//
// Source of truth:
//   - bitcorn-research/decisions/2026-06-11-subscription-panel-action-
//     button-behaviors.md (§ "Backend endpoint design")
//   - bitcorn-research/deltas/2026-06-11-subscription-pay-from-node-
//     implementation-deltas.md
//   - bitcorn-research/decisions/2026-11-05-pay-from-node-confirmation-by-
//     echo-settlement-guard-and-price-ceiling.md (D1–D3), and
//     decisions/2026-11-05-pay-from-node-d2-supersedes-v1-no-dedupe-ledger-
//     judgment.md; specs/2026-11-05-pay-from-node-spec.md
//
// Safety property (the whole reason this isn't a general send-coins
// endpoint): amount and destination are derived SERVER-SIDE. The amount is
// the treasury's `price_sats`, accepted only from a status response signed by
// the treasury's LND key and verified against the release-pinned
// TREASURY_PUBKEY, and only as a whole number of sats at or below
// SUBSCRIPTION_PRICE_CAP_SATS (priceCap.ts). The destination is the member's
// PINNED deposit address (depositAddressPin.ts); a stated address that differs
// from the pin is refused until the change is acknowledged on the node itself
// (bitcorn-research specs/2026-11-10-treasury-price-trust-spec.md §3–§6).
// Never add a request parameter that lets the caller choose the address or
// amount.
//
// What the manual route's body DOES carry (D1): an ECHO of the price and
// address the member was shown, which is compared against the server's own
// derivation and refused on a mismatch — never used as the destination or
// amount — plus the member's deliberate acknowledgements. Three guards sit
// on both paths (manual and auto-pay):
//   - the echo (manual only): what was shown is what is sent;
//   - the settlement marker (D2): written before broadcast, so a payment
//     not yet credited holds auto-pay and makes a manual repeat deliberate;
//   - the price ceiling (D3): never pay above the member's last
//     acknowledged price without a fresh acknowledgement.
//
// The preview's two halves live on different nodes (per the deltas
// record): the amount/destination are treasury-truth (fetched via the
// JWT-proxy below), and the fee depends on this node's own coins. That split
// is why the quote endpoint is member-local rather than folded into the
// treasury-proxied status payload.
//
// THE NETWORK FEE (Ethan, 2026-12-29): one rate, from the source that opening a
// channel uses (fees/feeEstimates.ts), is shown and named to LND. LND never
// picks one itself: with no estimate it answers 25 sat/vB as if that were one,
// and pays it. Without a rate nothing is sent.
//
// Note: tokenRefresh (and through it ../db, which opens SQLite at
// import time) is imported lazily inside deriveLocalMemberStatus so the
// pure helpers above it can be unit-tested without a database — the
// other API test files follow the same db-free-at-load discipline.

import { SUBSCRIPTION_PRICE_CAP_SATS, checkSubscriptionPrice } from "./priceCap";
import { LndFilesMissingError } from "../lightning/lndPaths";
import {
  PAYMENT_FIXED_VB,
  estimateSpendFeeSats,
  feeForAllAndOneMoreSats,
  type WalletCoin,
} from "../fees/feeEstimates";
import { rateAsLndPays, readPaymentFeeRate } from "../fees/paymentFeeRate";
import { RECOVERABLE_LAPSED } from "./autoPayTrigger";
import type { NothingSentProof } from "./sendMarker";

// ─── Error contract ──────────────────────────────────────────────────────

export type PayFromNodeError =
  | "insufficient_funds"
  // There is no network fee rate to send at (readPaymentFeeRate): nothing is
  // sent, and auto-pay waits for one.
  | "fee_estimate_failed"
  // Manual only: the fee the member confirmed is no longer true (feeStillTrue).
  | "fee_changed"
  // LND refused the rate: the network's minimum is higher.
  | "fee_rate_too_low"
  | "lnd_unavailable"
  | "send_failed"
  | "status_unavailable"
  // The treasury status was read but carries no numeric paid_through, so a
  // marker written now could only ever be cleared by its own txid (ruled
  // 2026-11-09). Refused before any marker is written; nothing is sent.
  | "status_incomplete"
  | "payment_in_flight"
  // The echo (D1, manual only): the price or address the member confirmed
  // is no longer what the server derives. Nothing is sent.
  | "pay_target_changed"
  // The settlement guard (D2): an earlier payment is not yet credited.
  // Manual without the acknowledgement:
  | "repeat_unacknowledged"
  // Auto, below the hold time (a silent deferral):
  | "settlement_pending"
  // Auto, at or past the hold time (raises AUTOPAY_SETTLEMENT_OVERDUE):
  | "settlement_overdue"
  // The price ceiling (D3): the price is above the last acknowledged one.
  // Manual (without price_acknowledged) and auto.
  | "price_above_acknowledged"
  // Auto only: no price has ever been acknowledged (a manual send fills it).
  | "price_unacknowledged"
  // Auto only: the status this send was derived from shows nothing to pay, or
  // has just shown an earlier payment credited (a silent deferral).
  | "nothing_due"
  // treasury-price-trust (spec §4, §5, §6.3). The status response is not
  // signed, or its signature fails, or it cannot be checked: no actor reads
  // it, so nothing is sent (D5).
  | "status_unverified"
  // The verified price is not a positive whole number of sats, or is above
  // SUBSCRIPTION_PRICE_CAP_SATS. Neither can be acknowledged.
  | "price_not_integer"
  | "price_above_cap"
  // The verified address differs from the pinned one; refused until the
  // change is acknowledged on the node itself (spec §6.4).
  | "deposit_address_changed";

/** App-level error code → HTTP status. 409 for a guard that refused and
 *  can be resolved by the member (in-flight lock, decision § Idempotency;
 *  the echo, the settlement marker and the price ceiling, 2026-11-05 D1–D3);
 *  503 for not-ready infrastructure (treasury proxy / LND down); 400 for a
 *  precondition the caller can't satisfy right now (insufficient on-chain
 *  balance); 502 for an upstream LND operation that failed mid-flight. */
export function errorHttpStatus(code: PayFromNodeError): number {
  switch (code) {
    case "payment_in_flight":
    case "pay_target_changed":
    case "fee_changed":
    case "fee_rate_too_low":
    case "repeat_unacknowledged":
    case "settlement_pending":
    case "settlement_overdue":
    case "price_above_acknowledged":
    case "price_unacknowledged":
    case "nothing_due":
    case "price_not_integer":
    case "price_above_cap":
    case "deposit_address_changed":
      return 409;
    case "status_unavailable":
    case "status_unverified":
    case "status_incomplete":
    case "lnd_unavailable":
      return 503;
    case "insufficient_funds":
      return 400;
    case "fee_estimate_failed":
    case "send_failed":
      return 502;
  }
}

// ─── Amount / destination derivation (pure) ────────────────────────────────

export interface PaymentTarget {
  deposit_address: string;
  price_sats: number;
}

/** Pure: extract the payment target from a treasury subscription-status
 *  response body. Returns null when the body isn't an applicable status
 *  with a usable address + price — the caller maps null to
 *  `status_unavailable` and refuses (without a trustworthy
 *  destination/amount the endpoint must not send). */
export function parseStatusForPayment(body: unknown): PaymentTarget | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  if (b.applicable !== true) return null;
  const deposit_address = b.deposit_address;
  const price_sats = b.price_sats;
  if (typeof deposit_address !== "string" || deposit_address.length === 0) {
    return null;
  }
  if (typeof price_sats !== "number" || !Number.isFinite(price_sats) || price_sats <= 0) {
    return null;
  }
  return { deposit_address, price_sats };
}

/** Pure: the status fields the settlement marker's clearing rule reads
 *  (spec §6 Q1(a)). Both exist in Case A today (statusHandler.ts); a missing
 *  or wrongly typed field reads as null, which clears nothing. */
export function parseCreditState(body: unknown): {
  paid_through: number | null;
  last_payment_txid: string | null;
} {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const pt = b.paid_through;
  const tx = b.last_payment_txid;
  return {
    paid_through: typeof pt === "number" && Number.isFinite(pt) ? pt : null,
    last_payment_txid: typeof tx === "string" && tx.length > 0 ? tx : null,
  };
}

// ─── LND error classification (pure) ────────────────────────────────────────

/** Extract a human-readable detail string from an ln-service error.
 *  ln-service throws array-shaped errors like
 *  `[503, 'FailedToConnect', {err}]`; plain Errors and strings also
 *  occur. Never throws. */
export function lndErrorDetail(err: unknown): string {
  if (err == null) return "unknown error";
  if (Array.isArray(err)) {
    return err
      .map((part) =>
        typeof part === "string" || typeof part === "number"
          ? String(part)
          : part instanceof Error
            ? part.message
            : (() => {
                try {
                  return JSON.stringify(part);
                } catch {
                  return String(part);
                }
              })(),
      )
      .join(" ");
  }
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/** The gRPC status LND's answer (or the connection's end) came with, from
 *  ln-service's `[number, name, {err}]`; null when the error carries none. */
function grpcStatus(err: unknown): number | null {
  const code = Array.isArray(err) ? (err[2] as { err?: { code?: unknown } } | undefined)?.err?.code : null;
  return typeof code === "number" ? code : null;
}
/** gRPC DEADLINE_EXCEEDED and UNAVAILABLE: LND wasn't reached. */
const NOT_REACHED = [4, 14];

/** LND connection-failure signature, for errors without a gRPC status. */
const LND_UNAVAILABLE_RE =
  /LND files not available|ECONNREFUSED|ECONNRESET|ETIMEDOUT|UNAVAILABLE|FailedToConnect|No connection established|14 UNAVAILABLE|Failed to initialize LND/i;

/** Pure: classify a thrown LND error from the SEND phase into the
 *  app-level error contract. Insufficient balance and connection
 *  failures are recognized specifically, by LND's status code when there is
 *  one and by the error's words only when there is none; anything else is the
 *  generic `send_failed` (detail preserved, for the UI's "Details"). */
export function classifySendError(err: unknown): {
  code: PayFromNodeError;
  detail: string;
} {
  const detail = lndErrorDetail(err);
  if (isFeeRateRefusal(err)) return { code: "fee_rate_too_low", detail };
  if (provesNothingSent(err) === "refused_by_lnd") return { code: "insufficient_funds", detail };
  const status = grpcStatus(err);
  if (status != null) return { code: NOT_REACHED.includes(status) ? "lnd_unavailable" : "send_failed", detail };
  if (/insufficient|not\s*enough|InsufficientFunds|InsufficientBalance/i.test(detail)) {
    return { code: "insufficient_funds", detail };
  }
  if (LND_UNAVAILABLE_RE.test(detail)) {
    return { code: "lnd_unavailable", detail };
  }
  return { code: "send_failed", detail };
}

// ─── Proof that a failed send sent nothing (pure) ───────────────────────────
//
// Only four endings of sendLndToChainAddress prove it: three (Ethan, 2026-12-28),
// and LND's refusal of a rate under the network's minimum (Ethan, 2026-12-29).
// Every other one keeps the marker: a lost connection (LND carries on after we
// leave), any other LND error (a broadcast that failed for LND may still have
// reached the network, and LND then deletes its own record of it), an answer
// without a txid, and the app stopping before the answer.
//
// LND has no error code of its own for its two refusals, so they are matched by
// their WHOLE text. Read in LND 0.15.5, 0.17.5, 0.18.5, 0.19.3, 0.20.1, 0.21.0,
// 0.21.8 and 0.22.0 (2026-12-28): the same words, and in each sendCoinsOnChain
// chooses the coins, then checks the reserve, and only then signs and sends. A
// version that words one differently keeps the marker, the safe direction.
//
// The third refusal comes earlier still: SendCoins works out the rate before it
// looks at the address or a coin (lnrpc.CalculateFeeRate). Read 2026-12-29, the
// text is the same in 0.18.5, 0.19.3, 0.20.1, 0.21.0, 0.21.8 and 0.22.0
// (sweep/walletsweep.go), and another in 0.17.5. 0.15.5 has none: the network
// turns such a payment away after LND sent it, which proves nothing.

/** lnwallet ErrReservedValueInvalidated, word for word. */
const LND_RESERVE_REFUSAL =
  "reserved wallet balance invalidated: transaction would leave insufficient funds for " +
  "fee bumping anchor channel closings (see debug log for details)";
/** LND's whole text for a rate under the network's minimum, from 0.18 on and in 0.17. */
const LND_RATE_REFUSALS = [
  /^fee preference too low: got \d+ sat\/kw, minimum is \d+ sat\/kw$/,
  /^manual fee rate input of \d+ sat\/kw is too low to be accepted into the mempool or relayed to the network$/,
];
/** ln-service's name for LND's exact "insufficient funds available to construct
 *  transaction" (send_to_chain_address.js compares the whole text). */
const LN_SERVICE_NO_COINS = "InsufficientBalanceToSendToChainAddress";
/** gRPC UNKNOWN: LND's own handler answered. Not a transport status. */
const LND_ANSWERED = 2;

/** What LND's own handler answered to SendCoins; null when it wasn't LND's handler. */
function lndSendAnswer(err: unknown): string | null {
  if (!Array.isArray(err) || err[0] !== 500 || err[1] !== "UnexpectedSendCoinsError") return null;
  const lndErr = (err[2] as { err?: { code?: unknown; details?: unknown } } | undefined)?.err;
  return lndErr?.code === LND_ANSWERED && typeof lndErr.details === "string" ? lndErr.details : null;
}

function isFeeRateRefusal(err: unknown): boolean {
  const answer = lndSendAnswer(err);
  return answer !== null && LND_RATE_REFUSALS.some((text) => text.test(answer));
}

export function provesNothingSent(err: unknown): NothingSentProof | null {
  if (err instanceof LndFilesMissingError) return "not_called";
  if (Array.isArray(err) && err[0] === 503 && err[1] === LN_SERVICE_NO_COINS) return "refused_by_lnd";
  if (lndSendAnswer(err) === LND_RESERVE_REFUSAL || isFeeRateRefusal(err)) return "refused_by_lnd";
  return null;
}

// ─── What the wallet can pay (pure) ─────────────────────────────────────────

export interface WalletFunds {
  confirmed_sats: number;
  total_sats: number;
  reserve_sats: number;
}

/** What one look at the wallet found, and the rate to name to LND (whole sat/vB). */
export interface WalletForPayment {
  funds: WalletFunds;
  coins: readonly WalletCoin[];
  rate: number;
}

/** The fee to reckon with and what is missing for it; null: nothing is. */
export interface PaymentCheck {
  fee_sats: number;
  shortfall_sats: number | null;
}

/** What to ask the member to add: enough for every coin the wallet holds and the
 *  one that will arrive, so that adding exactly this pays. */
export function amountToAdd(wallet: WalletForPayment, priceSats: number): PaymentCheck & { shortfall_sats: number } {
  const fee_sats = feeForAllAndOneMoreSats(wallet.coins, rateAsLndPays(wallet.rate));
  return { fee_sats, shortfall_sats: priceSats + fee_sats + wallet.funds.reserve_sats - wallet.funds.total_sats };
}

/**
 * Will LND make this payment? It pays for the size of the coins it picks, spends
 * only confirmed ones, and weighs its reserve against confirmed and unconfirmed
 * bitcoin together. shortfall 0 means nothing is missing but too little is
 * confirmed yet; more than 0 is amountToAdd's.
 */
export function checkWallet(wallet: WalletForPayment, priceSats: number): PaymentCheck {
  const { funds, coins } = wallet;
  const satPerVbyte = rateAsLndPays(wallet.rate);
  const feeOver = (spendable: readonly WalletCoin[]): number | null => {
    const fee = estimateSpendFeeSats(spendable, priceSats, satPerVbyte, PAYMENT_FIXED_VB);
    return fee != null && funds.total_sats >= priceSats + Math.ceil(fee) + funds.reserve_sats ? Math.ceil(fee) : null;
  };
  const now = feeOver(coins);
  if (now != null) return { fee_sats: now, shortfall_sats: null };
  const once = feeOver(coins.map((c) => ({ ...c, confirmation_count: 1 })));
  if (once != null) return { fee_sats: once, shortfall_sats: 0 };
  return amountToAdd(wallet, priceSats);
}

/** How far a fee may move from the one shown before the member sees the new one: a
 *  tenth, or this many sats when that is more. A tenth, because the payment still goes
 *  out at the rate shown, and one that lags further may wait for days. The sats, because
 *  between 1 and 2 sat/vB, where the rate flips by the minute, a tenth is nothing. */
const FEE_MAY_MOVE_SHARE = 0.1;
const FEE_MAY_MOVE_SATS = 200;

export function feeStillTrue(shownSats: number, sats: number): boolean {
  return Math.abs(sats - shownSats) <= Math.max(FEE_MAY_MOVE_SATS, shownSats * FEE_MAY_MOVE_SHARE);
}

// ─── In-flight guard ────────────────────────────────────────────────────────
//
// One in-flight subscription send per node (decision § Idempotency). The
// client's disabled confirm button is UX; this lock serializes concurrent
// sends. It is in-process, so it says nothing across an API restart or
// about a payment already broadcast and not yet credited. The v1 judgment
// that no persistent dedupe ledger was needed is SUPERSEDED by
// decisions/2026-11-05-pay-from-node-d2-supersedes-v1-no-dedupe-ledger-
// judgment.md: the durable settlement marker (sendMarker.ts) is the other
// half of the double-send defense, and this lock is kept beside it.

let sendInFlight = false;

/** Try to take the single send lock. Returns false if a send is already
 *  in flight (caller maps to 409 payment_in_flight). */
export function acquireSendLock(): boolean {
  if (sendInFlight) return false;
  sendInFlight = true;
  return true;
}

export function releaseSendLock(): void {
  sendInFlight = false;
}

export function isSendInFlight(): boolean {
  return sendInFlight;
}

// ─── The pay-target check (pure) ────────────────────────────────────────────
//
// treasury-price-trust spec §5 and §6.3: the price must be a positive whole
// number of sats at or below SUBSCRIPTION_PRICE_CAP_SATS, and the address must
// equal the pin. One function, used at E1 (the derivation every send and the
// quote go through), at E2 (immediately before the marker write) and by the
// status proxy's display label, so the three cannot disagree.

export type PayTargetRefusal =
  | { code: "price_not_integer" | "price_above_cap"; detail: string; price_sats: number }
  | {
      code: "deposit_address_changed";
      detail: string;
      pinned_address: string | null;
      stated_address: string;
    };

/** Null when the target may be paid. A missing pin refuses (fail closed):
 *  callers write the first-sight pin before asking. */
export function payTargetRefusal(
  target: PaymentTarget,
  pinnedAddress: string | null,
  cap: number | undefined,
): PayTargetRefusal | null {
  const price = checkSubscriptionPrice(target.price_sats, cap);
  if (!price.ok) return { code: price.code, detail: price.detail, price_sats: target.price_sats };
  if (pinnedAddress !== target.deposit_address) {
    return {
      code: "deposit_address_changed",
      detail: "the treasury states a deposit address other than the one this node pinned",
      pinned_address: pinnedAddress,
      stated_address: target.deposit_address,
    };
  }
  return null;
}

// ─── Status derivation (network) ────────────────────────────────────────────
//
// Through the one verifying fetch (memberStatusClient.fetchLocalSubscription
// Status, spec §3.1) — the same fetch the status proxy, the scheduler and the
// auto-pay settings use — then E1: the cap, the integer rule and the pin,
// before any target is returned. Only a verified, integer, capped price to
// the pinned address leaves this function.

export type DeriveStatusFailure =
  | { ok: false; code: "status_unavailable"; detail: string }
  | {
      ok: false;
      code: "status_unverified";
      detail: string;
      reason: "unsigned" | "invalid" | "unverifiable";
      verification_reason?: "key_unset" | "lnd_unavailable";
    }
  | ({ ok: false } & PayTargetRefusal);

export type DeriveStatusResult =
  | {
      ok: true;
      target: PaymentTarget;
      credit: { paid_through: number | null; last_payment_txid: string | null };
      current_tier: string | null;
    }
  | DeriveStatusFailure;

export async function deriveLocalMemberStatus(memberPubkey?: string): Promise<DeriveStatusResult> {
  // Lazy imports keep this file db-free at load.
  const client = await import("./memberStatusClient");
  const result = await client.fetchLocalSubscriptionStatus();
  if (!result.ok) {
    if (result.code === "status_unverified") {
      return {
        ok: false,
        code: "status_unverified",
        detail: result.detail,
        reason: result.verdict,
        ...(result.verification_reason ? { verification_reason: result.verification_reason } : {}),
      };
    }
    return { ok: false, code: "status_unavailable", detail: result.detail };
  }
  const target = parseStatusForPayment(result.status);
  if (!target) {
    return {
      ok: false,
      code: "status_unavailable",
      detail: "treasury status not applicable or missing deposit_address/price_sats",
    };
  }
  // E1. The pin is written at first sight by the verifying fetch; ensurePin
  // here is the same idempotent call, so E1 never compares against nothing.
  const member = memberPubkey ?? (await client.ownNodePubkey());
  if (!member) return { ok: false, code: "status_unavailable", detail: "this node's pubkey is not known yet" };
  const { db } = await import("../db");
  const { ensurePin } = await import("./depositAddressPin");
  const priceRefusal = checkSubscriptionPrice(target.price_sats, SUBSCRIPTION_PRICE_CAP_SATS);
  const pinned = priceRefusal.ok
    ? ensurePin(db, member, target.deposit_address, Math.floor(Date.now() / 1000)).deposit_address
    : null;
  const refusal = payTargetRefusal(target, pinned, SUBSCRIPTION_PRICE_CAP_SATS);
  if (refusal) return { ok: false, ...refusal };
  const tier = (result.status as { current_tier?: unknown }).current_tier;
  return {
    ok: true,
    target,
    credit: parseCreditState(result.status),
    current_tier: typeof tier === "string" ? tier : null,
  };
}

// ─── Shared execution entry point ────────────────────────────────────────────
//
// The single orchestration shared by the HTTP route (POST /api/subscription/
// pay-from-node) and the auto-pay scheduler (§4). Both must hit the SAME
// module-level in-flight lock, the same settlement marker and the same price
// ceiling, derive amount/destination server-side, and classify errors
// identically — so the orchestration lives here, not inlined in the route
// handler. lnd.ts, the db and the stores are imported lazily so the pure
// helpers above stay db/lnd-free at load (the test files import this module).

export interface ExecutePayFromNodeSuccess {
  ok: true;
  txid: string;
  /** Echoed back for alert context / logging. */
  price_sats: number;
  estimated_fee_sats: number;
}
/** The active marker a settlement refusal names (spec §3.3): what the modal's
 *  repeat step and the stale-marker alert tell the member. */
export interface MarkerSummary {
  id: number;
  created_at: number; // epoch seconds
  amount_sats: number;
  txid: string | null;
}

export interface ExecutePayFromNodeFailure {
  ok: false;
  code: PayFromNodeError;
  detail: string;
  /** Best-effort context for the auto-pay alert (NULL-tolerant downstream). */
  price_sats?: number;
  /** Confirmed bitcoin at this try. */
  balance_sats?: number;
  estimated_fee_sats?: number;
  /** Confirmed and unconfirmed bitcoin, and what LND keeps back. */
  total_sats?: number;
  reserve_sats?: number;
  /** insufficient_funds: what is missing (checkWallet). Absent when LND refused
   *  a wallet that holds more than even amountToAdd asks for. */
  shortfall_sats?: number;
  /** insufficient_funds came from LND, after our own check had passed. */
  refused_by_lnd?: true;
  /** The send was asked for and its outcome is not known: the marker stays.
   *  Absent on every other failure, which sent nothing. */
  may_have_been_sent?: true;
  /** The ceiling a price refusal was measured against (null = none set). */
  acknowledged_price_sats?: number | null;
  /** The marker a settlement refusal names. */
  marker?: MarkerSummary;
  /** status_unverified: the verdict, and for `unverifiable` its reason. */
  reason?: "unsigned" | "invalid" | "unverifiable";
  verification_reason?: "key_unset" | "lnd_unavailable";
  /** deposit_address_changed: both addresses, for the S6 copy. */
  pinned_address?: string | null;
  stated_address?: string;
}
export type ExecutePayFromNodeResult =
  | ExecutePayFromNodeSuccess
  | ExecutePayFromNodeFailure;

/**
 * Who is sending, tagged by origin and REQUIRED, so no caller can drop the
 * echo by omission (spec §2.3).
 *  - manual: the route. `expected` is the echo of what the member was shown,
 *    the fee and its rate included; the two flags are the member's deliberate
 *    acknowledgements, each read only when literally `true` in the confirmed
 *    body.
 *  - auto: the scheduler. No echo and no acknowledgement: auto-pay never pays
 *    twice and never pays above the acknowledged price (R3, D3).
 */
export type ExecutePayFromNodeArgs =
  | {
      origin: "manual";
      memberPubkey: string;
      expected: { amount_sats: number; deposit_address: string; fee_rate: number; estimated_fee_sats: number };
      repeatAcknowledged: boolean;
      priceAcknowledged: boolean;
    }
  | { origin: "auto"; memberPubkey: string };

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function summarize(m: {
  id: number;
  created_at: number;
  amount_sats: number;
  txid: string | null;
}): MarkerSummary {
  return { id: m.id, created_at: m.created_at, amount_sats: m.amount_sats, txid: m.txid };
}

type WalletReading =
  | ({ ok: true } & WalletForPayment)
  | { ok: false; code: PayFromNodeError; detail: string };

/** The payment's fee rate and the wallet's bitcoin, for the quote, for the check
 *  before a send and for auto-pay's "is there enough now?": all three put it through
 *  checkWallet. A wallet that can't be read is told as that; only with the wallet
 *  read is a missing rate fee_estimate_failed. Never throws. */
export async function readWalletForPayment(): Promise<WalletReading> {
  const { getLndUtxos, getLndWalletFunds } = await import("../lightning/lnd");
  const reading = readPaymentFeeRate(); // never rejects
  try {
    const [funds, { utxos }] = await Promise.all([getLndWalletFunds(), getLndUtxos()]);
    const fee = await reading;
    if (!fee.ok) return { ok: false, code: "fee_estimate_failed", detail: fee.detail };
    return { ok: true, funds, coins: utxos, rate: fee.rate };
  } catch (err) {
    return { ok: false, ...classifySendError(err) };
  }
}

/**
 * Acquire the in-flight lock and run the guards, in this order (ruled
 * 2026-11-05: the derive comes first so the marker can be cleared on credit
 * before it is checked, and the manual echo comes before the marker check):
 *
 *   manual: derive → clear-on-credit → echo → marker check → price ceiling
 *   auto:   derive → clear-on-credit → still due? → marker check → price ceiling
 *   then:   fee rate and wallet → manual: is the fee shown still true? →
 *           balance pre-check → WRITE THE MARKER (and, where
 *           ruled, the acknowledged price) in one committed transaction →
 *           broadcast → txid.
 *
 * Every refusal before the write leaves nothing behind: no marker, no price.
 * Once the marker is written, a credit clears it, and so does proof that
 * nothing was sent (provesNothingSent; Ethan, 2026-12-28). Any other error from
 * the send call is ambiguous (the broadcast may have happened), so it keeps the
 * marker and sets may_have_been_sent. A price recorded with the marker stays
 * recorded either way.
 *
 * Never throws — every failure is a structured `ok: false` with a
 * PayFromNodeError code. Callers map the code to HTTP (route) or an alert
 * type (scheduler). Always releases the lock.
 */
export async function executePayFromNode(
  args: ExecutePayFromNodeArgs,
): Promise<ExecutePayFromNodeResult> {
  if (!acquireSendLock()) {
    return {
      ok: false,
      code: "payment_in_flight",
      detail: "a membership send is already in flight on this node",
    };
  }
  try {
    const status = await deriveLocalMemberStatus(args.memberPubkey);
    if (!status.ok) {
      // Verification, the cap, the integer rule and the pin (E1) refuse here,
      // before the database is touched: nothing sent, no marker, no price.
      const { ok: _ok, ...refusal } = status;
      return { ok: false, ...refusal };
    }
    const { deposit_address, price_sats } = status.target;

    // No numeric paid_through: refuse before the database is touched (ruled
    // 2026-11-09). The marker records paid_through as paid_through_at_write,
    // and the clearing rule's paid_through clause needs it non-NULL; without
    // it, a marker whose own payment is never credited would stay active
    // through every later credit and hold auto-pay indefinitely.
    if (status.credit.paid_through == null) {
      return {
        ok: false,
        code: "status_incomplete",
        detail: "treasury status has no numeric paid_through",
        price_sats,
      };
    }

    // Lazy: db-free at load (see the note at the top of this file).
    const { db } = await import("../db");
    const { ENV } = await import("../config/env");
    const { getMemberProfile, acknowledgePrice } = await import("../profile/profileStore");
    const { clearMarkersOnCredit, listActiveMarkers, releaseMarker, writeMarker, setMarkerTxid } =
      await import("./sendMarker");
    const { memberPubkey } = args;

    // Clear on credit first, from the same status this send derives from.
    const credited = clearMarkersOnCredit(db, memberPubkey, status.credit, nowSec());

    // Auto-pay decided on an EARLIER status, and a payment made by hand can be
    // credited between the two. So this one must still show a lapse, and if it
    // has just shown a remembered payment credited, the next tick decides again.
    // The date is read beside the tier: in the middle of a scan a treasury moves the date
    // first and the tier only at the end. A manual payment is the
    // member's own decision and may be early.
    if (args.origin === "auto") {
      const lapsed =
        status.current_tier !== null &&
        RECOVERABLE_LAPSED.has(status.current_tier) &&
        status.credit.paid_through < Date.now();
      if (credited > 0 || !lapsed) {
        return {
          ok: false,
          code: "nothing_due",
          detail:
            credited > 0
              ? "an earlier payment has just been credited"
              : `the membership is not due (tier ${status.current_tier}, paid through ${status.credit.paid_through})`,
          price_sats,
        };
      }
    }

    // The echo (D1, manual only): what the member was shown is what is sent.
    // Compared against the SAME target this call sends with, under the lock,
    // and BEFORE the marker check (ruled 2026-11-05), so a member never
    // acknowledges a repeat of a payment whose details have since changed.
    if (args.origin === "manual") {
      const moved: string[] = [];
      if (args.expected.amount_sats !== price_sats) moved.push("amount_sats");
      if (args.expected.deposit_address !== deposit_address) moved.push("deposit_address");
      if (moved.length > 0) {
        return {
          ok: false,
          code: "pay_target_changed",
          detail: `changed since it was shown: ${moved.join(", ")}`,
        };
      }
    }

    // The settlement guard (D2).
    const active = listActiveMarkers(db, memberPubkey);
    if (active.length > 0) {
      if (args.origin === "auto") {
        const oldest = active[0]!;
        const ageMs = (nowSec() - oldest.created_at) * 1000;
        const overdue = ageMs >= ENV.autoPaySettlementAlertMs;
        return {
          ok: false,
          code: overdue ? "settlement_overdue" : "settlement_pending",
          detail: `an earlier payment of ${oldest.amount_sats} sats (marker ${oldest.id}) is not yet credited`,
          price_sats,
          marker: summarize(oldest),
        };
      }
      if (!args.repeatAcknowledged) {
        const newest = active[active.length - 1]!;
        return {
          ok: false,
          code: "repeat_unacknowledged",
          detail: `an earlier payment of ${newest.amount_sats} sats is not yet credited; sending again pays twice`,
          price_sats,
          marker: summarize(newest),
        };
      }
    }

    // The price ceiling (D3). Record the price with the marker only when it
    // fills a NULL (a confirmed manual send, §6 Q2) or raises the ceiling on
    // the member's deliberate price_acknowledged; at or below the ceiling the
    // flag is ignored, so it can never lower it.
    const profile = getMemberProfile(memberPubkey);
    const acknowledged = profile?.last_acknowledged_price ?? null;
    let recordPrice = false;
    if (acknowledged == null) {
      if (args.origin === "auto") {
        return {
          ok: false,
          code: "price_unacknowledged",
          detail: "no membership price has been acknowledged on this node",
          price_sats,
          acknowledged_price_sats: null,
        };
      }
      recordPrice = true;
    } else if (price_sats > acknowledged) {
      if (args.origin === "manual" && args.priceAcknowledged) {
        recordPrice = true;
      } else {
        return {
          ok: false,
          code: "price_above_acknowledged",
          detail: `price ${price_sats} sats is above the last acknowledged ${acknowledged} sats`,
          price_sats,
          acknowledged_price_sats: acknowledged,
        };
      }
    }

    const { sendLndToChainAddress } = await import("../lightning/lnd");

    // The wallet's own bitcoin, NOT the deploy-ratio-netted treasury figure.
    // Avoids attempting (and re-attempting) a send that can't succeed.
    const wallet = await readWalletForPayment();
    if (!wallet.ok) return { ...wallet, price_sats };
    const { funds } = wallet;
    // Auto-pay sends at the rate just read. By hand it is the rate that was shown,
    // while that still makes the fee that was shown, and so does the rate of now.
    // Both are asked: a rate and the coins can move against each other. Too little
    // at both rates is told as that, not as a new fee.
    const now = checkWallet(wallet, price_sats);
    let sending = { wallet, check: now };
    if (args.origin === "manual") {
      const { fee_rate, estimated_fee_sats: shown } = args.expected;
      const asShown = { ...wallet, rate: fee_rate };
      const check = checkWallet(asShown, price_sats);
      if (now.shortfall_sats == null || check.shortfall_sats == null) {
        if (!feeStillTrue(shown, now.fee_sats) || !feeStillTrue(shown, check.fee_sats)) {
          return {
            ok: false,
            code: "fee_changed",
            detail: `shown ${shown} sats at ${fee_rate} sat/vB; now ${now.fee_sats} at ${wallet.rate}, or ${check.fee_sats} at the rate shown`,
            price_sats,
          };
        }
        sending = { wallet: asShown, check };
      }
    }
    const { fee_sats: estimatedFeeSats, shortfall_sats: shortfall } = sending.check;
    const figures = {
      price_sats,
      balance_sats: funds.confirmed_sats,
      total_sats: funds.total_sats,
      reserve_sats: funds.reserve_sats,
      estimated_fee_sats: estimatedFeeSats,
    };
    if (shortfall != null) {
      return {
        ok: false,
        code: "insufficient_funds",
        detail:
          `wallet holds ${funds.confirmed_sats} confirmed, ${funds.total_sats} in all; needs price ${price_sats} ` +
          `+ est. fee ${estimatedFeeSats} + reserve ${funds.reserve_sats}`,
        ...figures,
        shortfall_sats: shortfall,
      };
    }

    // E2 (treasury-price-trust spec §5): re-check the exact price and address
    // about to be written and sent — the cap, the integer rule and the pin —
    // immediately before the marker write, so a failure leaves no marker
    // behind. It also guarantees that any price recorded as acknowledged
    // below is a verified integer at or below the cap (§7, ruling 7).
    const { getCurrentPin } = await import("./depositAddressPin");
    const e2 = payTargetRefusal(
      { deposit_address, price_sats },
      getCurrentPin(db, memberPubkey)?.deposit_address ?? null,
      SUBSCRIPTION_PRICE_CAP_SATS,
    );
    if (e2) return { ok: false, ...e2 };

    // Write the marker (and the acknowledged price, where ruled) and COMMIT
    // before the send is called. A crash between here and the broadcast
    // leaves an active marker with no txid: the guard over-holds, the safe
    // direction, until the status shows a credit.
    const markerId = db.transaction(() => {
      const id = writeMarker(db, {
        member_pubkey: memberPubkey,
        origin: args.origin,
        amount_sats: price_sats,
        deposit_address,
        paid_through_at_write: status.credit.paid_through,
        last_payment_txid_at_write: status.credit.last_payment_txid,
        created_at: nowSec(),
      });
      if (recordPrice) acknowledgePrice(memberPubkey, price_sats, nowSec());
      return id;
    })();

    // Broadcast. LND can still refuse for want of bitcoin (the coins changed
    // since our look) or for a rate under the network's minimum. That is proof
    // nothing was sent, and releases the marker; an error that proves nothing
    // keeps it.
    let txid: string;
    try {
      txid = (await sendLndToChainAddress(deposit_address, price_sats, sending.wallet.rate)).id;
    } catch (err) {
      const { code, detail } = classifySendError(err);
      const proof = provesNothingSent(err);
      if (!proof) return { ok: false, code, detail, ...figures, may_have_been_sent: true };
      try {
        releaseMarker(db, markerId, proof, nowSec());
      } catch (releaseErr) {
        // The marker stays and holds auto-pay: the safe direction.
        console.error("[subscription] pay-from-node: could not release the marker:", releaseErr);
      }
      if (code !== "insufficient_funds") return { ok: false, code, detail, ...figures };
      const ask = amountToAdd(sending.wallet, price_sats);
      return {
        ok: false,
        code,
        detail,
        ...figures,
        refused_by_lnd: true,
        // Nothing honest to ask for when the wallet holds more than that already.
        ...(ask.shortfall_sats > 0
          ? { shortfall_sats: ask.shortfall_sats, estimated_fee_sats: ask.fee_sats }
          : {}),
      };
    }
    try {
      setMarkerTxid(db, markerId, txid);
    } catch (err) {
      // The payment is already broadcast; report the success. The marker
      // stays active without a txid and clears on paid_through instead.
      console.error("[subscription] pay-from-node: could not record txid on marker:", err);
    }
    return { ok: true, txid, price_sats, estimated_fee_sats: estimatedFeeSats };
  } finally {
    releaseSendLock();
  }
}
