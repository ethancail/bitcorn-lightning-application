import { db } from "../db";
import { decodePaymentRequest, getRouteToDestination, parsePaymentRequest } from "ln-service";
import { createLndInvoice, getLndClient, getLndPayment, getLndInvoice } from "./lnd";
// decodePaymentRequest is called directly off getLndClient()'s handle rather
// than through an lnd.ts wrapper, so it binds its own deadline. Decode consults
// the gossip graph to resolve routing hints, hence the gossip class.
import { withDeadline, LND_GOSSIP_CALL_TIMEOUT_MS } from "./callDeadline";
import { payInvoice } from "./pay";
import { getHubChannel } from "./hubChannel";
import { memberMaxFeeMtokens, mtokensToSatsCeil } from "./payFeeLimit";
import { capacityOf } from "./capacity";
import { insertOutboundPayment } from "./persist-payments";
import { assertRateLimit } from "../utils/rate-limit";
import { ENV } from "../config/env";
import { knownPeerName } from "../utils/peer-name";
import { getBtcUsd } from "../price/btcUsdCache";

/** A peer's name for error messages. */
function resolveContact(pubkey: string): string {
  return knownPeerName(pubkey) ?? `${pubkey.slice(0, 12)}…`;
}

// ─── Exchange rate ───────────────────────────────────────────────────────────

function satsToUsd(sats: number, rateUsd: number): number {
  return Math.round(((sats / 100_000_000) * rateUsd) * 100) / 100;
}

/** The cached rate, for a per-record USD amount — only when it is fresh
 *  (R18(9), drive-mode P1 item 3). Read, never fetched: no payment waits on
 *  Coinbase. */
function freshRateUsd(): number | null {
  const r = getBtcUsd();
  return r.state === "fresh" ? r.usd : null;
}

// ─── Invoice creation (Request Payment) ──────────────────────────────────────

/** Ethan, 2026-12-31. The amount is fixed in sats, so its dollar value can move meanwhile. */
const REQUEST_LIFE_MS = 24 * 60 * 60 * 1000;

/** Until when a request can be paid (ms), as the request itself says it. */
function expiresAtOf(paymentRequest: string): number | null {
  try {
    return Date.parse(parsePaymentRequest({ request: paymentRequest }).expires_at) || null;
  } catch {
    return null;
  }
}

export interface InvoiceResult {
  payment_hash: string;
  payment_request: string;
  expires_at: number | null;
  amount_sats: number;
  amount_usd: number | null;
  exchange_rate_usd: number | null;
}

export async function createPaymentInvoice(
  amountSats: number,
  memo?: string
): Promise<InvoiceResult> {
  if (amountSats <= 0) throw new Error("Amount must be positive");

  const invoice = await createLndInvoice(amountSats, memo, new Date(Date.now() + REQUEST_LIFE_MS));
  const exchangeRate = freshRateUsd();
  const amountUsd = exchangeRate ? satsToUsd(amountSats, exchangeRate) : null;

  db.prepare(`
    INSERT INTO network_payments
    (payment_hash, direction, status, amount_sats, exchange_rate_usd, amount_usd, memo, payment_request, created_at)
    VALUES (?, 'receive', 'pending', ?, ?, ?, ?, ?, ?)
  `).run(
    invoice.id,
    amountSats,
    exchangeRate,
    amountUsd,
    memo ?? null,
    invoice.request,
    Date.now()
  );

  return {
    payment_hash: invoice.id,
    payment_request: invoice.request,
    expires_at: expiresAtOf(invoice.request),
    amount_sats: amountSats,
    amount_usd: amountUsd,
    exchange_rate_usd: exchangeRate,
  };
}

// ─── Invoice decoding (preview before pay) ───────────────────────────────────

export interface DecodedInvoice {
  id: string;
  destination: string;
  tokens: number;
  description: string | null;
  expires_at: string | null;
  /** The most this payment can cost in fees, in sats rounded up — the member
   *  limit, 10 sats + 1% (drive-mode P1 item 4, D1.6). null on the treasury,
   *  whose payments carry no limit (R18(7)). */
  max_fee_sats: number | null;
}

/** Refuse a request LND would refuse as well, in words a member can act on.
 *  BitCorn has no way to choose an amount, so a request must name one. */
function assertPayable(decoded: { tokens: number; mtokens: string; expires_at?: string }): void {
  const reason =
    !decoded.tokens && !Number(decoded.mtokens)
      ? "This payment request doesn't say how much to pay. Ask for one with an amount."
      : decoded.expires_at && Date.parse(decoded.expires_at) <= Date.now()
        ? "This payment request has expired. Ask for a new one."
        : null;
  if (reason) throw Object.assign(new Error(reason), { name: "SendRefused" });
}

export async function decodeInvoice(paymentRequest: string): Promise<DecodedInvoice> {
  const { lnd } = getLndClient();
  const decoded = await withDeadline(
    "decodeInvoice",
    () => decodePaymentRequest({ lnd, request: paymentRequest }),
    LND_GOSSIP_CALL_TIMEOUT_MS,
  );
  assertPayable(decoded);
  return {
    id: decoded.id,
    destination: decoded.destination,
    tokens: decoded.tokens,
    description: decoded.description ?? null,
    expires_at: decoded.expires_at ?? null,
    max_fee_sats: maxFeeSatsOf(decoded.mtokens),
  };
}

function maxFeeSatsOf(amountMtokens: string): number | null {
  const limit = memberMaxFeeMtokens(amountMtokens);
  return limit == null ? null : mtokensToSatsCeil(limit);
}

// ─── Fee refusal (R18(8)) ────────────────────────────────────────────────────

type DecodedForRoute = {
  destination: string;
  tokens: number;
  mtokens: string;
  cltv_delta?: number;
  payment?: string;
  features?: Array<{ bit: number }>;
  routes?: unknown[];
};

/**
 * After a NO_ROUTE failure under the fee limit: is there a route at all, and
 * what does the cheapest one cost? lnd applies max_fee at pathfinding, so an
 * over-limit payment fails exactly like a payment with no route, and nothing
 * was tried or charged. A read-only route query WITHOUT the limit (ln-service
 * then sends its own maximum) separates the two — after the failure, never as
 * a probe before every payment (R18(8)). Bounded like the decode: it commits
 * nothing. Returns the cheapest route's fee in millisats, or null when there
 * is no route at any fee or the query itself fails.
 */
async function cheapestRouteFeeMtokens(decoded: DecodedForRoute): Promise<bigint | null> {
  try {
    const { lnd } = getLndClient();
    const outgoing = getHubChannel()?.channel_id;
    const { route } = await withDeadline(
      "payNetworkInvoice:feeRefusalRouteQuery",
      () => getRouteToDestination({
        lnd,
        destination: decoded.destination,
        mtokens: decoded.mtokens,
        tokens: decoded.tokens,
        cltv_delta: decoded.cltv_delta,
        payment: decoded.payment,
        total_mtokens: decoded.payment ? decoded.mtokens : undefined,
        features: decoded.features,
        routes: decoded.routes,
        ...(outgoing ? { outgoing_channel: outgoing } : {}),
      }),
      LND_GOSSIP_CALL_TIMEOUT_MS,
    );
    if (!route) return null;
    return BigInt(route.fee_mtokens ?? String(route.fee * 1000));
  } catch {
    return null;
  }
}

// ─── Pay invoice (Pay Invoice flow) ──────────────────────────────────────────

export interface PaymentResult {
  /** "unknown" (lightning-tx A3): LND lost contact mid-payment and has not
   *  settled or failed it yet. ok is false, and the row stays pending until
   *  reconcilePendingSends resolves it. Absent on every other result. */
  outcome?: "unknown";
  ok: boolean;
  payment_hash: string;
  amount_sats: number;
  fee_sats: number;
  /** The exact fee, on a payment that went through (see NetworkPayment). */
  fee_msats?: number;
  amount_usd: number | null;
  destination: string;
  memo: string | null;
  error?: string;
}

// ─── Send outcomes (lightning-tx A3, A4) ───────────────────────────────────

/** Send rows a payNetworkInvoice call in THIS process is still paying. The
 *  reconcile skips them: their own call records the outcome, and LND may not
 *  have registered the payment yet (a 404 then would not mean "never sent").
 *  Empty after a restart, so every orphaned pending row is reconciled. */
const inFlightSendRows = new Set<number>();

/** The capacity pre-check's refusal: more than the channel can carry, refused
 *  before LND. Named, so the route answers 422 rather than a server fault's
 *  500 (lightning-tx low gates, 2a); the message is the member's words. */
function sendExceedsRoom(message: string): Error {
  return Object.assign(new Error(message), { name: "SendExceedsRoom" });
}

/** ln-service's codes for a payment LND itself reports FAILED
 *  (lightning 11.1.0 finished_payment.js:111-139). */
const DEFINITE_FAILURE_CODES = new Set([
  "PaymentExecutionCanceled",
  "InsufficientBalanceToAttemptPayment",
  "PaymentRejectedByDestination",
  "PaymentAttemptsTimedOut",
  "PaymentPathfindingFailedToFindPossibleRoute",
  "FailedToFindPayableRouteToDestination",
]);

/**
 * True when a payment call's rejection does not say whether sats left. ln-service
 * rejects with [status, code, details]: a definite failure has one of the codes
 * above, and a 400/501 is refused before anything is sent. Everything else —
 * [503,'UnexpectedPaymentError'] above all, which a dropped sendPaymentV2 stream,
 * an LND restart and LND's own "already paid" / "in transition" refusals all
 * become — is unknown. A non-array error is this app's own throw, before LND.
 */
export function isPaymentOutcomeUnknown(err: unknown): boolean {
  if (!Array.isArray(err)) return false;
  const [status, code] = err as [number, string];
  if (status === 400 || status === 501) return false;
  return !DEFINITE_FAILURE_CODES.has(code);
}

type SendOutcome =
  | { outcome: "succeeded"; tokens: number; fee: number; feeMsats: number }
  | { outcome: "failed" }
  | { outcome: "pending"; lndUnreachable: boolean };

/**
 * Asks LND for one pending send row's real outcome and records it on that row.
 * null when the row is gone or no longer pending. Writes are guarded by
 * status = 'pending', so the payments_outbound row is written once.
 */
async function resolveSendOutcome(rowId: number): Promise<SendOutcome | null> {
  const row = db.prepare(`
    SELECT payment_hash, payment_request, counterparty_pubkey, amount_sats, status
    FROM network_payments WHERE id = ? AND direction = 'send'
  `).get(rowId) as
    | { payment_hash: string; payment_request: string | null; counterparty_pubkey: string | null; amount_sats: number; status: string }
    | undefined;
  if (!row || row.status !== "pending") return null;

  const markFailed = (): SendOutcome => {
    const changed = db.prepare(`
      UPDATE network_payments SET status = 'failed' WHERE id = ? AND status = 'pending'
    `).run(rowId).changes;
    if (changed > 0) {
      insertOutboundPayment({
        payment_hash: row.payment_hash,
        payment_request: row.payment_request ?? "",
        destination: row.counterparty_pubkey ?? undefined,
        tokens: row.amount_sats,
        fee: 0,
        status: "failed",
      });
    }
    return { outcome: "failed" };
  };

  let lndState: Awaited<ReturnType<typeof getLndPayment>>;
  try {
    lndState = await getLndPayment(row.payment_hash);
  } catch (err) {
    // LND has no record of this hash: it never took the payment.
    if (Array.isArray(err) && err[1] === "SentPaymentNotFound") return markFailed();
    return { outcome: "pending", lndUnreachable: true };
  }

  if (lndState.is_confirmed && lndState.payment) {
    const { tokens, fee } = lndState.payment;
    const feeMsats = Number(lndState.payment.fee_mtokens);
    const settledAt = Date.parse(lndState.payment.confirmed_at) || Date.now();
    const changed = db.prepare(`
      UPDATE network_payments SET status = 'succeeded', fee_sats = ?, fee_msats = ?, settled_at = ?
      WHERE id = ? AND status = 'pending'
    `).run(fee, feeMsats, settledAt, rowId).changes;
    if (changed > 0) {
      insertOutboundPayment({
        payment_hash: row.payment_hash,
        payment_request: row.payment_request ?? "",
        destination: row.counterparty_pubkey ?? undefined,
        tokens,
        fee,
        status: "succeeded",
      });
    }
    return { outcome: "succeeded", tokens, fee, feeMsats };
  }
  if (lndState.is_failed) return markFailed();
  return { outcome: "pending", lndUnreachable: false };
}

/**
 * Settles every pending send row no call in this process is paying, against
 * LND's own record (lightning-tx A3, A4): a payment whose stream broke, or
 * whose API process died mid-payment. Run on each sync tick. Stops at the
 * first LND read that fails, so a down LND costs one bounded call per tick.
 */
export async function reconcilePendingSends(): Promise<{ resolved: number }> {
  const rows = db.prepare(`
    SELECT id FROM network_payments WHERE direction = 'send' AND status = 'pending' ORDER BY id
  `).all() as Array<{ id: number }>;
  let resolved = 0;
  for (const { id } of rows) {
    if (inFlightSendRows.has(id)) continue;
    const r = await resolveSendOutcome(id);
    if (!r) continue;
    if (r.outcome === "pending") {
      if (r.lndUnreachable) break;
      continue;
    }
    resolved++;
  }
  return { resolved };
}

export async function payNetworkInvoice(
  paymentRequest: string
): Promise<PaymentResult> {
  const { lnd } = getLndClient();
  // ⚠ THE DECODE IS BOUNDED; THE PAYMENT IT PRECEDES IS NOT. payInvoice() below
  // goes through pay.ts, whose payViaPaymentRequest is held unbounded. Bounding
  // the decode is safe precisely because it commits nothing — it is a read of
  // the request plus the gossip graph, and failing it means no payment was
  // attempted at all.
  const decoded = await withDeadline(
    "payNetworkInvoice:decode",
    () => decodePaymentRequest({ lnd, request: paymentRequest }),
    LND_GOSSIP_CALL_TIMEOUT_MS,
  );
  const { id: paymentHash, destination, tokens, description } = decoded;

  // A hash already paid, or still being paid, is refused here, before LND
  // (lightning-tx A2). LND would refuse it too, but as a stream error that
  // looks exactly like a dropped connection, and the outcome check below would
  // then read the OTHER attempt's state as this one's. Synchronous, like
  // everything from here to the INSERT, so two concurrent calls cannot both pass.
  const prior = db.prepare(`
    SELECT status FROM network_payments
    WHERE payment_hash = ? AND direction = 'send' AND status IN ('succeeded', 'pending')
    LIMIT 1
  `).get(paymentHash) as { status: string } | undefined;
  if (prior) {
    throw Object.assign(
      new Error(prior.status === "succeeded"
        ? "This invoice is already paid. Nothing was sent."
        : "This invoice is already being paid. Nothing was sent."),
      { name: "SendRefused" },
    );
  }

  // After the check above, so a paid request says that it is paid.
  assertPayable(decoded);
  assertRateLimit(tokens);

  // Pre-flight: check if we have enough channel capacity to send this payment.
  // Look at channels to the destination (direct peer) and total spendable across all channels.
  const directChannels = db.prepare(`
    SELECT channel_id, local_balance_sat, remote_balance_sat, capacity_sat, active, local_reserve_sat,
           remote_reserve_sat, commit_fee_sat, commitment_type, is_initiator
    FROM lnd_channels WHERE peer_pubkey = ? AND active = 1
  `).all(destination) as Array<{
    channel_id: string; local_balance_sat: number; remote_balance_sat: number; capacity_sat: number; active: number;
    local_reserve_sat: number | null; remote_reserve_sat: number | null; commit_fee_sat: number | null;
    commitment_type: string | null; is_initiator: number | null;
  }>;

  const allActiveChannels = db.prepare(`
    SELECT COALESCE(SUM(local_balance_sat), 0) AS total_local
    FROM lnd_channels WHERE active = 1
  `).get() as { total_local: number };

  // pay.ts pins every payment to the hub channel while one is active, whatever
  // the destination (drive-mode P1 item 1, R18(3)), so that is the channel
  // checked, even beside a direct channel to the destination (lightning-tx
  // finding 10). With no active hub channel the payment carries no pin: a
  // direct peer is checked on its best channel, anything else on the total.
  const hubChannel = getHubChannel();

  if (hubChannel) {
    // Room to send: local − the channel's real reserve (drive-mode P1 item 2).
    const spendable = capacityOf(hubChannel).room_to_send_sats;
    if (spendable < tokens) {
      throw sendExceedsRoom(
        `Insufficient outbound on treasury channel to send ${tokens.toLocaleString()} sats. ` +
        `You have ${spendable.toLocaleString()} sats available on the hub channel.`
      );
    }
  } else if (directChannels.length > 0) {
    // Direct peer, no pin — payment goes through one of these channels.
    const bestChannel = directChannels.reduce((best, ch) =>
      ch.local_balance_sat > best.local_balance_sat ? ch : best, directChannels[0]);
    // Room to send: local − the channel's real reserve (drive-mode P1 item 2).
    const spendable = capacityOf(bestChannel).room_to_send_sats;

    if (spendable < tokens) {
      const totalDirectLocal = directChannels.reduce((sum, ch) => sum + ch.local_balance_sat, 0);
      let reason = `Insufficient channel capacity to ${resolveContact(destination)}. `;
      reason += `You need ${tokens.toLocaleString()} sats but your best channel has ${spendable.toLocaleString()} spendable`;
      if (directChannels.length > 1) {
        reason += ` (${totalDirectLocal.toLocaleString()} total across ${directChannels.length} channels, but Lightning cannot combine them for direct peer payments)`;
      }
      reason += ". Open a larger channel to this peer.";
      throw sendExceedsRoom(reason);
    }
  } else if (allActiveChannels.total_local < tokens) {
    throw sendExceedsRoom(
      `Insufficient Lightning balance to send ${tokens.toLocaleString()} sats. ` +
      `You have ${allActiveChannels.total_local.toLocaleString()} sats available.`
    );
  }

  const exchangeRate = freshRateUsd();
  const amountUsd = exchangeRate ? satsToUsd(tokens, exchangeRate) : null;
  // The fee limit pay.ts sends, stored with the payment (drive-mode P1 item 4,
  // migration 063). null on the treasury (R18(7)).
  const maxFeeMtokens = memberMaxFeeMtokens(decoded.mtokens);
  const maxFeeSats = maxFeeMtokens == null ? null : mtokensToSatsCeil(maxFeeMtokens);

  // Record pending payment. Every outcome write below is keyed to THIS row
  // (lightning-tx A2): keyed by hash, a retry rewrote every earlier attempt.
  const rowId = Number(db.prepare(`
    INSERT INTO network_payments
    (payment_hash, direction, status, amount_sats, exchange_rate_usd, amount_usd, memo, counterparty_pubkey, payment_request, created_at, max_fee_sats)
    VALUES (?, 'send', 'pending', ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    paymentHash,
    tokens,
    exchangeRate,
    amountUsd,
    description ?? null,
    destination,
    paymentRequest,
    Date.now(),
    maxFeeSats,
  ).lastInsertRowid);
  inFlightSendRows.add(rowId);

  try {
    const result = await payInvoice(paymentRequest, decoded.mtokens);
    const feeMsats = Number(result.fee_mtokens);

    // Update to succeeded
    db.prepare(`
      UPDATE network_payments
      SET status = 'succeeded', fee_sats = ?, fee_msats = ?, settled_at = ?
      WHERE id = ?
    `).run(result.fee, feeMsats, Date.now(), rowId);

    // Also record in payments_outbound for compatibility
    insertOutboundPayment({
      payment_hash: result.id,
      payment_request: paymentRequest,
      destination,
      tokens: result.tokens,
      fee: result.fee,
      status: "succeeded",
    });

    return {
      ok: true,
      payment_hash: result.id,
      amount_sats: result.tokens,
      fee_sats: result.fee,
      fee_msats: feeMsats,
      amount_usd: amountUsd,
      destination,
      memo: description ?? null,
    };
  } catch (err: any) {
    // An outcome LND has not reported (lightning-tx A3): the stream broke, or
    // LND refused in a way ln-service cannot tell apart from that. The HTLC may
    // still settle, so ask LND instead of recording a failure.
    let recordedFailed = false;
    if (isPaymentOutcomeUnknown(err)) {
      const r = await resolveSendOutcome(rowId);
      if (r?.outcome === "succeeded") {
        return {
          ok: true,
          payment_hash: paymentHash,
          amount_sats: r.tokens,
          fee_sats: r.fee,
          fee_msats: r.feeMsats,
          amount_usd: amountUsd,
          destination,
          memo: description ?? null,
        };
      }
      if (r?.outcome !== "failed") {
        // Still in flight, or LND unreachable: the row stays pending and the
        // sync tick's reconcilePendingSends settles it. Nothing is recorded
        // as failed. The page words it ("Payment not confirmed yet").
        return {
          ok: false,
          outcome: "unknown",
          payment_hash: paymentHash,
          amount_sats: tokens,
          fee_sats: 0,
          amount_usd: amountUsd,
          destination,
          memo: description ?? null,
          error: "payment_outcome_unknown",
        };
      }
      recordedFailed = true; // resolveSendOutcome wrote the failed row
    }

    if (!recordedFailed) {
      // Update to failed
      db.prepare(`
        UPDATE network_payments
        SET status = 'failed'
        WHERE id = ?
      `).run(rowId);

      // Also record failed in payments_outbound
      insertOutboundPayment({
        payment_hash: paymentHash,
        payment_request: paymentRequest,
        destination,
        tokens,
        fee: 0,
        status: "failed",
      });
    }

    // Translate LND errors into human-readable messages
    let errorMsg = err.message || String(err);
    const routeFeeMtokens =
      errorMsg.includes("PaymentPathfindingFailedToFindPossibleRoute") && maxFeeMtokens != null
        ? await cheapestRouteFeeMtokens(decoded)
        : null;
    if (routeFeeMtokens != null && maxFeeMtokens != null && routeFeeMtokens > BigInt(maxFeeMtokens)) {
      // A fee refusal, not a capacity problem (R18(8)): one sentence, with its fix.
      errorMsg =
        `Not sent: the cheapest route to ${resolveContact(destination)} costs ` +
        `${mtokensToSatsCeil(routeFeeMtokens.toString()).toLocaleString()} sats in fees, over this payment's ` +
        `${maxFeeSats!.toLocaleString()}-sat limit (${ENV.memberPayMaxFeeBaseSat} sats + ${ENV.memberPayMaxFeePpm / 10_000}%) — ask the recipient for an invoice from a node with a cheaper route.`;
    } else if (errorMsg.includes("PaymentPathfindingFailedToFindPossibleRoute")) {
      errorMsg = `No route found to ${resolveContact(destination)}. Check that you have a channel with enough outbound capacity.`;
    } else if (errorMsg.includes("PaymentRejectedByDestination")) {
      errorMsg = `Payment rejected by ${resolveContact(destination)}. The invoice may have expired or already been paid.`;
    } else if (errorMsg.includes("PaymentAttemptsTimedOut")) {
      errorMsg = `Payment to ${resolveContact(destination)} timed out. The route may be congested — try again later.`;
    } else if (errorMsg.includes("InsufficientBalance")) {
      errorMsg = `Insufficient outbound capacity to send ${tokens.toLocaleString()} sats. Your hub channel may not have enough balance.`;
    }

    return {
      ok: false,
      payment_hash: paymentHash,
      amount_sats: tokens,
      fee_sats: 0,
      amount_usd: amountUsd,
      destination,
      memo: description ?? null,
      error: errorMsg,
    };
  } finally {
    inFlightSendRows.delete(rowId);
  }
}

// ─── Payment history ─────────────────────────────────────────────────────────

export interface NetworkPayment {
  id: number;
  payment_hash: string;
  direction: "send" | "receive";
  status: "pending" | "succeeded" | "failed" | "expired";
  amount_sats: number;
  /** Whole sats, rounded down; what every total adds up. */
  fee_sats: number;
  /** The exact fee in thousandths of a sat; null on a send from before migration
   *  111, one that didn't go through, and a receive. */
  fee_msats: number | null;
  exchange_rate_usd: number | null;
  amount_usd: number | null;
  memo: string | null;
  counterparty_pubkey: string | null;
  payment_request: string | null;
  created_at: number;
  settled_at: number | null;
  /** Drive-mode P1 item 5: what fee_sats means for this row, derived from
   *  status (fee_sats is NOT NULL DEFAULT 0, so 0 alone is ambiguous). */
  fee_state: FeeState;
  /** Until when this node's own request can be paid (ms); null on any other row. */
  expires_at: number | null;
}

/** paid: a send that settled with a fee of 1 sat or more; under_one: with less
 *  than that; zero: a send that settled for no
 *  fee; pending: a send not yet settled; failed: a send that failed or
 *  expired, which pays no fee; none: a receive, which pays none. */
export type FeeState = "paid" | "under_one" | "zero" | "pending" | "failed" | "none";

export function feeStateOf(p: { direction: string; status: string; fee_sats: number; fee_msats: number | null }): FeeState {
  if (p.direction !== "send") return "none";
  if (p.status === "pending") return "pending";
  if (p.status === "failed" || p.status === "expired") return "failed";
  if (p.fee_sats > 0) return "paid";
  return p.fee_msats ? "under_one" : "zero";
}

export function getNetworkPayments(options?: {
  direction?: string;
  status?: string;
  limit?: number;
  offset?: number;
}): NetworkPayment[] {
  const conditions: string[] = [];
  const params: any[] = [];

  if (options?.direction) {
    conditions.push("direction = ?");
    params.push(options.direction);
  }
  if (options?.status) {
    conditions.push("status = ?");
    params.push(options.status);
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const limit = options?.limit ?? 50;
  const offset = options?.offset ?? 0;

  const rows = db.prepare(`
    SELECT * FROM network_payments
    ${where}
    ORDER BY created_at DESC
    LIMIT ? OFFSET ?
  `).all(...params, limit, offset) as Omit<NetworkPayment, "fee_state" | "expires_at">[];
  return rows.map((r) => ({
    ...r,
    fee_state: feeStateOf(r),
    expires_at: r.direction === "receive" && r.status === "pending" && r.payment_request ? expiresAtOf(r.payment_request) : null,
  }));
}

// ─── Receive outcomes (lightning-tx findings 5, 6) ──────────────────────────

/** gRPC's NOT_FOUND: LND's lookupInvoice has no invoice for this hash. */
const GRPC_NOT_FOUND = 5;

/**
 * Asks LND about every pending receive row that no payments_inbound row
 * matches. syncInboundPayments reads only LND's 100 newest invoices, so a
 * request paid after 100 newer invoices was never matched (finding 5); and an
 * unpaid request, which LND cancels when it expires, stayed pending for ever
 * (finding 6).
 *   - settled: its payments_inbound row is written, and
 *     syncNetworkInvoiceSettlements, next in the tick, marks the row succeeded;
 *   - canceled: the row is marked expired;
 *   - still open, or unknown to LND: left pending.
 * Writes are guarded, so a row is written once. Stops at the first LND read
 * that fails, so a down LND costs one bounded call per tick.
 */
export async function reconcilePendingReceives(): Promise<{ settled: number; expired: number }> {
  const rows = db.prepare(`
    SELECT np.id, np.payment_hash FROM network_payments np
    WHERE np.direction = 'receive' AND np.status = 'pending'
      AND NOT EXISTS (SELECT 1 FROM payments_inbound pi WHERE pi.payment_hash = np.payment_hash)
    ORDER BY np.id
  `).all() as Array<{ id: number; payment_hash: string }>;
  let settled = 0;
  let expired = 0;
  for (const row of rows) {
    let invoice: Awaited<ReturnType<typeof getLndInvoice>>;
    try {
      invoice = await getLndInvoice(row.payment_hash);
    } catch (err) {
      // An invoice this LND never had (a reset wallet) must not hold up the rest.
      if (Array.isArray(err) && (err[2] as any)?.err?.code === GRPC_NOT_FOUND) continue;
      break;
    }
    if (invoice.is_confirmed) {
      const settledAt = (invoice.confirmed_at && Date.parse(invoice.confirmed_at)) || Date.now();
      settled += db.prepare(`
        INSERT OR IGNORE INTO payments_inbound (payment_hash, tokens, settled_at) VALUES (?, ?, ?)
      `).run(row.payment_hash, invoice.received ?? 0, settledAt).changes;
    } else if (invoice.is_canceled) {
      expired += db.prepare(`
        UPDATE network_payments SET status = 'expired' WHERE id = ? AND status = 'pending'
      `).run(row.id).changes;
    }
  }
  return { settled, expired };
}

// ─── Settlement sync ─────────────────────────────────────────────────────────

export function syncNetworkInvoiceSettlements(): { updated: number } {
  // Find pending receive payments whose payment_hash now appears in payments_inbound
  const pending = db.prepare(`
    SELECT np.id, np.payment_hash, np.counterparty_pubkey
    FROM network_payments np
    WHERE np.direction = 'receive' AND np.status = 'pending'
  `).all() as Array<{ id: number; payment_hash: string; counterparty_pubkey: string | null }>;

  let updated = 0;
  const now = Date.now();

  // Infer counterparty for received payments:
  // On member nodes, all payments arrive through the treasury channel → counterparty is treasury.
  // On treasury nodes, try to resolve from forwarding records (incoming_channel → peer).
  const nodeInfo = db.prepare("SELECT node_role, pubkey FROM lnd_node_info WHERE id = 1").get() as
    { node_role: string; pubkey: string } | undefined;
  const isTreasury = nodeInfo?.node_role === "treasury";

  for (const p of pending) {
    const settled = db.prepare(`
      SELECT settled_at FROM payments_inbound WHERE payment_hash = ?
    `).get(p.payment_hash) as { settled_at: number } | undefined;

    if (settled) {
      // Resolve counterparty if not already set
      let counterparty = p.counterparty_pubkey;
      if (!counterparty) {
        if (!isTreasury && ENV.treasuryPubkey) {
          // Member node: all received payments come through the treasury
          counterparty = ENV.treasuryPubkey;
        }
        // Treasury: could try to match from payments_forwarded, but the
        // payment_hash won't match forwarded records directly (forwarded
        // payments use different hashes). Leave null for treasury receives.
      }

      db.prepare(`
        UPDATE network_payments
        SET status = 'succeeded', settled_at = ?, counterparty_pubkey = COALESCE(?, counterparty_pubkey)
        WHERE id = ?
      `).run(settled.settled_at || now, counterparty, p.id);
      updated++;
    }
  }

  // Backfill: on member nodes, set counterparty for any succeeded receives missing it
  if (!isTreasury && ENV.treasuryPubkey) {
    const backfilled = db.prepare(`
      UPDATE network_payments
      SET counterparty_pubkey = ?
      WHERE direction = 'receive' AND status = 'succeeded'
        AND (counterparty_pubkey IS NULL OR counterparty_pubkey = '')
    `).run(ENV.treasuryPubkey);
    if (backfilled.changes > 0) {
      console.log(`[network-payments] backfilled counterparty on ${backfilled.changes} received payment(s)`);
    }
  }

  return { updated };
}
