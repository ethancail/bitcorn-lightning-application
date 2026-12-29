// Swap service — orchestrates quote creation, swap initiation, status lookup.
// Delegates to loopProvider for Loop-specific logic.
// Records all state transitions to swap_events for auditability.

import crypto from "crypto";
import { db } from "../db";
import { ENV } from "../config/env";
import {
  quoteLoopOut,
  quoteLoopIn,
  initiateLoopOut,
  initiateLoopIn,
  recordSwapEvent,
  generateDestinationAddress,
  type AppSwapStatus,
  type LoopOutQuoteResult,
  type PricedLoopInQuote,
} from "./loopProvider";
import { SwapRefusalError, type SwapRefusalCode } from "./swapRefusal";
import { loopCall, loopdRefused } from "./loopCallError";
import { OUTCOME_UNKNOWN, swapLabel } from "./unconfirmed";
import { assertNoneRunning, followed } from "./running";
import { checkLoopOutRoutes, minerFeeExceedsMargin } from "../lightning/loopOutPrechecks";
import { ceilingsFor, ceilingsMatch } from "./swapCeilings";
import { dailyLimitRefusal } from "./swapLimits";
import { checkTreasuryLoopOutGuards, oneTreasuryLoopOutAtATime } from "./treasuryLoopOutGuards";
import { linkCostToSwap } from "../api/treasury-rebalance-costs";
import { chargeDailyLoss, DailyLossCapError, refundIfNotStarted } from "../utils/loss-cap";

// ─── Types ───────────────────────────────────────────────────────────────

export type SwapRequest = {
  id: string;
  created_at: number;
  updated_at: number;
  node_pubkey: string;
  role: string;
  swap_type: string;
  direction: string;
  status: string;
  amount_sat: number;
  // No max_fee_sat: the column stays in the database, unread and unwritten,
  // and never appears in a response (loop-fee-ceilings B6, item 30, D19).
  quoted_fee_sat: number | null;
  // The quote's components (migrations 060–062). NULL on a row quoted before
  // them, which execute refuses with requote_required (spec §5, D8).
  quoted_swap_fee_sat: number | null;
  quoted_prepay_sat: number | null; // Loop Out only; NULL for Loop In by design
  quoted_miner_fee_sat: number | null; // Loop Out: sweep fee; Loop In: HTLC fee
  actual_fee_sat: number | null;
  // The fee in US cents as of completion, stored only with a fresh rate
  // (migration 082; drive-mode P3, R40(5)). NULL → the record shows sats.
  actual_fee_usd_cents: number | null;
  destination_address: string | null;
  channel_id: string | null;
  quote_expires_at: number | null;
  failure_reason: string | null;
  notes: string | null;
};

export type SwapExecution = {
  id: string;
  swap_request_id: string;
  provider: string;
  provider_swap_id: string | null;
  status: string;
  raw_provider_status: string | null;
  onchain_txid: string | null;
  sweep_txid: string | null;
  started_at: number;
  completed_at: number | null;
};

// ─── Quote creation ──────────────────────────────────────────────────────

export async function createLoopOutQuote(params: {
  nodePubkey: string;
  role: "member" | "treasury";
  amountSat: number;
  destinationAddress?: string;
  channelId?: string;
}): Promise<{ swapRequest: SwapRequest; quote: LoopOutQuoteResult }> {
  const quote = await loopCall("quote", () => quoteLoopOut(params.amountSat));
  const now = Date.now();
  const id = crypto.randomUUID();
  const expiresAt = now + ENV.swapQuoteExpirySec * 1000;

  // A treasury swap's address is made when it starts (initiateSwap), never stored here.
  const destAddr = params.role === "treasury" ? null : params.destinationAddress || null;

  db.prepare(`
    INSERT INTO swap_requests
      (id, created_at, updated_at, node_pubkey, role, swap_type, direction,
       status, amount_sat, quoted_fee_sat, destination_address,
       channel_id, quote_expires_at,
       quoted_swap_fee_sat, quoted_prepay_sat, quoted_miner_fee_sat)
    VALUES (?, ?, ?, ?, ?, 'loop_out', 'lightning_to_chain',
            'quote_created', ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, now, now, params.nodePubkey, params.role,
    params.amountSat,
    (quote.swap_fee_sat ?? 0) + (quote.miner_fee_sat ?? 0), // swap + miner, without the prepay (P1 open; see swapRoutes.ts)
    destAddr, params.channelId ?? null, expiresAt,
    quote.swap_fee_sat, quote.prepay_sat, quote.miner_fee_sat
  );

  recordSwapEvent(id, "quote_created", {
    amount_sat: params.amountSat,
    quote,
    expires_at: expiresAt,
  });

  return {
    swapRequest: getSwapRequest(id)!,
    quote,
  };
}

/**
 * Loop In's last hop: hub-and-spoke, so the Loop server routes through the
 * treasury. Ruling l (spec §4 D, D26): the stored quote, execute's fresh quote
 * and the LoopIn itself all take it from here, so the quote prices the same
 * request execute makes.
 */
function loopInLastHop(): string | undefined {
  return ENV.treasuryPubkey || undefined;
}

// Loop In quote creation — used by both member refill and (future) treasury operations.
export async function createLoopInQuote(params: {
  nodePubkey: string;
  role: "member" | "treasury";
  amountSat: number;
}): Promise<{ swapRequest: SwapRequest; quote: PricedLoopInQuote }> {
  const raw = await quoteLoopIn(params.amountSat, undefined, loopInLastHop());
  // Ruling Z (spec §4 D, D12): a failed estimate (loopd's −1, null since
  // drive-mode P1 item 10 removed the clamp to 0) or a zero one is unknown
  // either way. Refuse before anything is stored, so no executable quote
  // carries a 0 miner fee and the confirmation never shows one.
  const htlcFee = raw.htlc_publish_fee_sat;
  if (htlcFee == null || !(htlcFee > 0)) {
    throw new SwapRefusalError(
      "miner_fee_unknown",
      "The network fee for this refill couldn't be estimated right now. Try again in a few minutes."
    );
  }
  const quote: PricedLoopInQuote = { ...raw, htlc_publish_fee_sat: htlcFee, total_fee_sat: raw.swap_fee_sat + htlcFee };
  const now = Date.now();
  const id = crypto.randomUUID();
  const expiresAt = now + ENV.swapQuoteExpirySec * 1000;

  db.prepare(`
    INSERT INTO swap_requests
      (id, created_at, updated_at, node_pubkey, role, swap_type, direction,
       status, amount_sat, quoted_fee_sat, quote_expires_at,
       quoted_swap_fee_sat, quoted_miner_fee_sat)
    VALUES (?, ?, ?, ?, ?, 'loop_in', 'chain_to_lightning',
            'quote_created', ?, ?, ?, ?, ?)
  `).run(id, now, now, params.nodePubkey, params.role, params.amountSat,
    quote.total_fee_sat, expiresAt,
    quote.swap_fee_sat, quote.htlc_publish_fee_sat);

  recordSwapEvent(id, "quote_created", { amount_sat: params.amountSat, quote, expires_at: expiresAt });

  return { swapRequest: getSwapRequest(id)!, quote };
}

// ─── Swap initiation ─────────────────────────────────────────────────────

/**
 * A treasury Loop Out, whichever route it came by, pays an address this
 * function makes in the node's own wallet: `destinationAddress` and any address
 * on the row are not used. It also passes the treasury's limits here and is
 * charged to the daily loss record (Ethan's ruling, 2026-12-22).
 *
 * @param destinationAddress A member withdrawal's address. The route has asked LND
 *   whether it is the node's own (refusedAddress, swapRoutes.ts).
 * @param echoed The execute request's body. Its ceilings (the quote response's
 *   `ceilings`, F4) must equal the stored quote's; the confirmation hash
 *   covers them too. Other keys in it are ignored.
 */
export async function initiateSwap(
  swapRequestId: string,
  destinationAddress: string | undefined,
  echoed: Record<string, unknown>
): Promise<SwapRequest> {
  const req = getSwapRequest(swapRequestId);
  if (req?.role !== "treasury" || req.swap_type !== "loop_out") {
    return startSwap(swapRequestId, destinationAddress, echoed);
  }
  return oneTreasuryLoopOutAtATime(() => startSwap(swapRequestId, destinationAddress, echoed));
}

async function startSwap(
  swapRequestId: string,
  destinationAddress: string | undefined,
  echoed: Record<string, unknown>
): Promise<SwapRequest> {
  const req = getSwapRequest(swapRequestId);
  if (!req) throw new Error("Swap request not found");

  // The treasury's Loop Out has its own rule, one per channel (treasuryLoopOutGuards.ts).
  if (req.role !== "treasury" || req.swap_type !== "loop_out") {
    const type = req.swap_type as "loop_out" | "loop_in";
    assertNoneRunning(req.node_pubkey, type, swapRequestId);
    // Quotes don't count toward the day's limit, so two could pass it together.
    const overDaily = dailyLimitRefusal(req.node_pubkey, type, req.amount_sat, swapRequestId);
    if (overDaily) throw new SwapRefusalError("daily_limit_exceeded", `${overDaily}. Nothing was sent.`);
  }

  // THE CLAIM (Ethan's ruling on the double-initiation race). Atomically move
  // the row from an executable state to 'initiating', before any loopd call,
  // and proceed only if exactly one row changed. The reads above and this
  // UPDATE run with no await between them; the WHERE guards against any other
  // writer. A second execute of the same quote finds 'initiating' and is
  // refused, so loopd is reached once per quote.
  const claimed = db.prepare(`
    UPDATE swap_requests SET status = 'initiating', updated_at = ?
    WHERE id = ? AND status IN (${EXECUTABLE_STATUSES.map(() => "?").join(", ")})
  `).run(Date.now(), swapRequestId, ...EXECUTABLE_STATUSES);
  if (claimed.changes !== 1) {
    const current = getSwapRequest(swapRequestId);
    if (current?.status === "initiating") {
      throw new SwapRefusalError(
        "swap_in_progress",
        "This swap is already being started. Check its status before trying again."
      );
    }
    // Ruling g: every other non-executable status (initiated, expired,
    // failed, completed, …) is its own refusal, not a generic error. The row
    // is not touched.
    throw new SwapRefusalError(
      "swap_not_executable",
      "This quote has already been used or has ended. Get a new quote."
    );
  }
  recordSwapEvent(swapRequestId, "status_changed", { new_status: "initiating", claimed_from: req.status });

  // Every refusal from here to the loopd call either RELEASES the claim
  // (back to req.status; the same quote may be retried) or marks the row
  // TERMINAL (expired, failure_reason = the code; the quote cannot succeed as
  // is). Nothing is left 'initiating'. Which is which:
  //   terminal: requote_required, fee_rate_over_quote, miner_fee_unknown,
  //             and quote expiry (as before)
  //   release:  ceiling_mismatch, route_fee_over_cap, route_not_found, and any
  //             other error before initiation (e.g. the fresh quote failing),
  //             and every treasury limit
  const isTreasuryLoopOut = req.role === "treasury" && req.swap_type === "loop_out";
  let destination = destinationAddress;
  let channelIds: string[] = req.channel_id ? [req.channel_id] : [];
  let lossId: number | null = null;
  try {
    if (req.quote_expires_at && Date.now() > req.quote_expires_at) {
      updateSwapStatus(swapRequestId, "expired");
      // Ruling i: its own 409 code, not a plain Error (a 500). Row handling
      // unchanged: marked expired above; the catch's release is then a no-op.
      throw new SwapRefusalError("quote_expired", "This quote has expired. Get a new quote.");
    }

    // A row quoted before migrations 060–062 has no components to bind the
    // ceilings to. Refuse and requote; never fall back to the 15% formula
    // (spec §5, D8). Loop In has no prepay, so only its two are required.
    const missingComponents =
      req.quoted_swap_fee_sat == null ||
      req.quoted_miner_fee_sat == null ||
      (req.swap_type === "loop_out" && req.quoted_prepay_sat == null);
    if (missingComponents) {
      recordSwapEvent(swapRequestId, "initiation_refused", { code: "requote_required" });
      throw new SwapRefusalError(
        "requote_required",
        "This quote was made before an update and can't be used. Get a new quote."
      );
    }

    // F4 (spec §6): the ceilings the caller confirmed must be the ones this
    // quote authorises. A mismatch — altered, missing, or computed under a
    // different routing-cap setting — is refused and requoted.
    const expected = ceilingsFor(req)!;
    if (!ceilingsMatch(expected, echoed)) {
      recordSwapEvent(swapRequestId, "initiation_refused", { code: "ceiling_mismatch", expected });
      throw new SwapRefusalError(
        "ceiling_mismatch",
        "The fee limits sent don't match this quote. Get a new quote."
      );
    }

    if (req.swap_type === "loop_out") {
      channelIds = await assertLoopOutPrechecks(req);
      if (isTreasuryLoopOut) {
        destination = await generateDestinationAddress();
        // Last, with no await before the loopd call: see chargeDailyLoss.
        lossId = chargeTreasuryLoss(req, onlyChannel(channelIds));
      }
    } else if (req.swap_type === "loop_in") {
      await assertLoopInPrechecks(req);
    }
  } catch (err) {
    if (err instanceof SwapRefusalError && TERMINAL_REFUSALS.has(err.code)) {
      updateSwapStatus(swapRequestId, "expired", err.code);
    } else {
      releaseClaim(swapRequestId, req.status);
    }
    throw err;
  }

  const now = Date.now();
  const execId = crypto.randomUUID();

  // The address and channel this swap uses: a member's own address, or the
  // treasury's new one and the channel that passed its limits. With several,
  // loopd chooses, so the row names none; the route_probed event lists them.
  if (destination) {
    db.prepare("UPDATE swap_requests SET destination_address = ?, channel_id = ?, updated_at = ? WHERE id = ?")
      .run(destination, onlyChannel(channelIds), now, swapRequestId);
  }

  const updatedReq = getSwapRequest(swapRequestId)!;

  try {
    if (updatedReq.swap_type === "loop_out") {
      const dest = updatedReq.destination_address;
      if (!dest) throw new Error("Destination address required for Loop Out");

      const result = await loopCall("loop_out", () => initiateLoopOut({
        amountSat: updatedReq.amount_sat,
        destinationAddress: dest,
        // Ceilings are the stored quote's components, with no margin (F1, F3).
        // Non-null: rows missing them were refused above.
        maxSwapFee: updatedReq.quoted_swap_fee_sat!,
        maxMinerFee: updatedReq.quoted_miner_fee_sat!,
        maxPrepay: updatedReq.quoted_prepay_sat!,
        confTarget: ENV.loopConfTarget,
        channelIds,
        label: swapLabel(swapRequestId),
      }));

      if (lossId !== null) linkCostToSwap(lossId, result.swapHash, updatedReq.quoted_prepay_sat!);
      db.prepare(`
        INSERT INTO swap_executions
          (id, swap_request_id, provider, provider_swap_id, status, started_at)
        VALUES (?, ?, 'loop', ?, 'initiated', ?)
      `).run(execId, swapRequestId, result.swapHash, now);

      updateSwapStatus(swapRequestId, "initiated");
      recordSwapEvent(swapRequestId, "swap_initiated", { provider_swap_id: result.swapHash, server_message: result.serverMessage }, execId);

    } else if (updatedReq.swap_type === "loop_in") {
      const result = await loopCall("loop_in", () => initiateLoopIn({
        amountSat: updatedReq.amount_sat,
        // The quoted swap fee alone, without the HTLC fee (ruling 10, D16), and
        // the quoted HTLC fee as the miner ceiling (F3). Non-null: rows
        // missing them were refused above.
        maxSwapFee: updatedReq.quoted_swap_fee_sat!,
        maxMinerFee: updatedReq.quoted_miner_fee_sat!,
        confTarget: ENV.loopConfTarget,
        lastHop: loopInLastHop(), // the same last hop both quotes asked with (ruling l)
        label: swapLabel(swapRequestId),
      }));

      db.prepare(`
        INSERT INTO swap_executions
          (id, swap_request_id, provider, provider_swap_id, htlc_address, status, started_at)
        VALUES (?, ?, 'loop', ?, ?, 'initiated', ?)
      `).run(execId, swapRequestId, result.swapHash, result.htlcAddress, now);

      updateSwapStatus(swapRequestId, "initiated");
      recordSwapEvent(swapRequestId, "swap_initiated", {
        provider_swap_id: result.swapHash,
        htlc_address: result.htlcAddress,
        server_message: result.serverMessage,
      }, execId);

    } else {
      throw new Error(`Unsupported swap type: ${updatedReq.swap_type}`);
    }
  } catch (err: any) {
    if (lossId !== null) refundIfNotStarted(lossId, err);
    // Refused by loopd: failed, with its words. Anything else may have started,
    // and the poller asks loopd (unconfirmed.ts).
    updateSwapStatus(swapRequestId, "failed", loopdRefused(err) ? err.message : OUTCOME_UNKNOWN);
    recordSwapEvent(swapRequestId, "initiation_failed", {
      error: err.message,
      ...(lossId !== null && !loopdRefused(err) ? { loss_id: lossId } : {}),
    });
    throw err;
  }

  return getSwapRequest(swapRequestId)!;
}

/** The channel a swap leaves by, when there is only one it may use. */
function onlyChannel(channelIds: string[]): string | null {
  return channelIds.length === 1 ? channelIds[0] : null;
}

/** The states initiateSwap may claim a row from. */
const EXECUTABLE_STATUSES = ["quote_created", "awaiting_confirmation"] as const;

/** Refusals after the claim that end the quote (the row is marked expired,
 *  with the code as failure_reason). Every other pre-initiation refusal or
 *  error releases the claim instead. */
const TERMINAL_REFUSALS: ReadonlySet<SwapRefusalCode> = new Set<SwapRefusalCode>([
  "requote_required",
  "fee_rate_over_quote",
  "miner_fee_unknown",
]);

/** Undo initiateSwap's claim: back to the status it was claimed from. Only
 *  touches a row still 'initiating' (an expiry already marked it otherwise). */
function releaseClaim(swapRequestId: string, priorStatus: string): void {
  const r = db.prepare(`
    UPDATE swap_requests SET status = ?, updated_at = ? WHERE id = ? AND status = 'initiating'
  `).run(priorStatus, Date.now(), swapRequestId);
  if (r.changes === 1) {
    recordSwapEvent(swapRequestId, "status_changed", { new_status: priorStatus, claim_released: true });
  }
}

/** Builds a refusal for one swap request, recording why before it is thrown. */
function refuser(swapRequestId: string) {
  return (code: SwapRefusalCode, message: string, data: Record<string, unknown>) => {
    recordSwapEvent(swapRequestId, "initiation_refused", { code, ...data });
    return new SwapRefusalError(code, message);
  };
}

/** Charge a treasury Loop Out's fees; a cap reached since the check is the
 *  same refusal the check gives. */
function chargeTreasuryLoss(req: SwapRequest, channelId: string | null): number {
  try {
    return chargeDailyLoss("loop_out", req.amount_sat, req.quoted_fee_sat ?? 0, channelId);
  } catch (e) {
    if (e instanceof DailyLossCapError) throw refuser(req.id)("daily_loss_cap", e.message, {});
    throw e;
  }
}

/**
 * Loop In (site D): the fee-rate refusal before initiation, at the HTLC conf
 * target (spec §4 D, F3), from one fresh quote at the same amount and conf
 * target. A fresh estimate that failed or is zero is unknown and refused
 * (Ruling Z) — otherwise 0 would pass any margin. There is no route probe on
 * D here: the Loop In pre-quote probe (probeRouteToLoopServer, in
 * checkMemberLoopInPolicy) is unchanged.
 */
async function assertLoopInPrechecks(req: SwapRequest): Promise<void> {
  const refuse = refuser(req.id);
  const fresh = await quoteLoopIn(req.amount_sat, undefined, loopInLastHop());
  const quotedMinerFee = req.quoted_miner_fee_sat!;
  const freshMinerFee = fresh.htlc_publish_fee_sat; // null when the estimate failed (item 10)
  if (freshMinerFee == null || !(freshMinerFee > 0)) {
    throw refuse(
      "miner_fee_unknown",
      "The network fee for this refill couldn't be estimated right now. Try again in a few minutes.",
      { quoted_miner_fee_sat: quotedMinerFee, fresh_miner_fee_sat: fresh.htlc_publish_fee_sat }
    );
  }
  if (minerFeeExceedsMargin(freshMinerFee, quotedMinerFee)) {
    throw refuse(
      "fee_rate_over_quote",
      "Network fees have gone up since this quote. Get a new quote.",
      { quoted_miner_fee_sat: quotedMinerFee, fresh_miner_fee_sat: fresh.htlc_publish_fee_sat }
    );
  }
}

/**
 * Loop Out (sites A and B): the fee-rate check and the route probe, before any
 * money-moving loopd call (spec §4 A and B). Both use one fresh loopd quote at
 * the same amount and conf target: its miner fee for the fee-rate check, and
 * its swap_payment_dest as the probe's first target. The ceilings themselves
 * stay the STORED quote's — the fresh quote only checks.
 *
 * A refusal throws SwapRefusalError and records why, leaving the row as it
 * was. Any other error (the fresh quote failing) propagates the same way,
 * also before initiation.
 *
 * A treasury swap first passes its limits (treasuryLoopOutGuards.ts). With no
 * channel chosen, loopd gets every channel that passed them, once a probe finds
 * a route over one: LND can't see another node's balance, so a probed route can
 * still fail, and loopd can then use the others. Any split keeps to the limits.
 * Both payments together move at most the amount and its highest fees, and each
 * of these channels has room for all of that above its floor, and for the whole
 * amount within half its size.
 *
 * Returns the channels loopd may send from; none leaves it to loopd (a member swap).
 */
async function assertLoopOutPrechecks(req: SwapRequest): Promise<string[]> {
  const refuse = refuser(req.id);

  let channelIds: string[] = req.channel_id ? [req.channel_id] : [];
  if (req.role === "treasury") {
    const verdict = await checkTreasuryLoopOutGuards(req);
    if (!verdict.ok) throw refuse(verdict.code, verdict.reason, { reason: verdict.reason });
    channelIds = verdict.channelIds;
  }

  const fresh = await loopCall("quote", () => quoteLoopOut(req.amount_sat));
  const quotedMinerFee = req.quoted_miner_fee_sat!;
  if (minerFeeExceedsMargin(fresh.miner_fee_sat, quotedMinerFee)) {
    throw refuse(
      "fee_rate_over_quote",
      "Network fees have gone up since this quote. Get a new quote.",
      { quoted_miner_fee_sat: quotedMinerFee, fresh_miner_fee_sat: fresh.miner_fee_sat }
    );
  }

  const probe = (channelId: string | undefined) => checkLoopOutRoutes({
    swapPaymentDest: fresh.swap_payment_dest,
    amountSat: req.amount_sat,
    prepaySat: req.quoted_prepay_sat!,
    outgoingChannel: channelId,
  });
  let channelId: string | undefined = channelIds[0];
  let route = await probe(channelId);
  for (let i = 1; !route.ok && i < channelIds.length; i++) {
    channelId = channelIds[i];
    route = await probe(channelId);
  }
  if (!route.ok) {
    if (route.reason === "no_route") {
      throw refuse(
        "route_not_found",
        "No payment route to the swap service was found. Try again later.",
        { checked: route.checked }
      );
    }
    throw refuse(
      "route_fee_over_cap",
      "Routing this payment would cost more than the allowed routing fee. Try again later.",
      {
        branch: route.branch,
        target: route.target,
        swap_route_fee_sat: route.swapRouteFeeSat,
        prepay_route_fee_sat: route.prepayRouteFeeSat,
        swap_cap_sat: route.swapCapSat,
        prepay_cap_sat: route.prepayCapSat,
      }
    );
  }
  // Which branch ran is recorded: the post-deploy real Loop Out reads it
  // (spec §10, post-deploy (4)).
  recordSwapEvent(req.id, "route_probed", {
    channel_id: channelId ?? null,
    allowed_channel_ids: channelIds,
    branch: route.branch,
    target: route.target,
    swap_route_fee_sat: route.swapRouteFeeSat,
    prepay_route_fee_sat: route.prepayRouteFeeSat,
  });
  return channelIds;
}

// ─── Status helpers ──────────────────────────────────────────────────────

// Every column a SwapRequest carries, named. Not SELECT *: max_fee_sat stays
// in the table, unread, and must not reach any swap_request response — every
// route's swap_request comes through these two readers (loop-fee-ceilings
// B6, item 30, D19).
const SWAP_REQUEST_COLUMNS = `
  id, created_at, updated_at, node_pubkey, role, swap_type, direction, status,
  amount_sat, quoted_fee_sat, quoted_swap_fee_sat, quoted_prepay_sat,
  quoted_miner_fee_sat, actual_fee_sat, actual_fee_usd_cents, destination_address, channel_id,
  quote_expires_at, failure_reason, notes`;

export function getSwapRequest(id: string): SwapRequest | null {
  return db.prepare(`SELECT ${SWAP_REQUEST_COLUMNS} FROM swap_requests WHERE id = ?`).get(id) as SwapRequest | null;
}

export function getSwapExecution(swapRequestId: string): SwapExecution | null {
  return db.prepare(
    "SELECT * FROM swap_executions WHERE swap_request_id = ? ORDER BY started_at DESC LIMIT 1"
  ).get(swapRequestId) as SwapExecution | null;
}

export function listSwapRequests(params: {
  nodePubkey?: string;
  role?: string;
  swapType?: "loop_out" | "loop_in";
  /** Leave out quotes that were never started. */
  startedOnly?: boolean;
  /** Only swaps under way: the ones the pages follow (running.ts). */
  runningOnly?: boolean;
  limit?: number;
}): SwapRequest[] {
  let sql = `SELECT ${SWAP_REQUEST_COLUMNS} FROM swap_requests WHERE 1=1`;
  const args: unknown[] = [];
  if (params.nodePubkey) { sql += " AND node_pubkey = ?"; args.push(params.nodePubkey); }
  if (params.role) { sql += " AND role = ?"; args.push(params.role); }
  if (params.swapType) { sql += " AND swap_type = ?"; args.push(params.swapType); }
  // 'expired' is only ever set before the loopd call (the poller's quote
  // clean-up, initiateSwap's refusals), so no started swap carries it.
  if (params.startedOnly) sql += " AND status NOT IN ('quote_created', 'expired')";
  if (params.runningOnly) sql += ` AND ${followed(Date.now())}`;
  sql += " ORDER BY created_at DESC";
  if (params.limit) { sql += " LIMIT ?"; args.push(params.limit); }
  return db.prepare(sql).all(...args) as SwapRequest[];
}

export function getSwapEvents(swapRequestId: string): Array<{
  id: string; event_type: string; event_json: string; created_at: number;
}> {
  return db.prepare(
    "SELECT * FROM swap_events WHERE swap_request_id = ? ORDER BY created_at ASC"
  ).all(swapRequestId) as any[];
}

export function updateSwapStatus(id: string, status: AppSwapStatus, failureReason?: string): void {
  const now = Date.now();
  if (failureReason) {
    db.prepare("UPDATE swap_requests SET status = ?, failure_reason = ?, updated_at = ? WHERE id = ?")
      .run(status, failureReason, now, id);
  } else {
    db.prepare("UPDATE swap_requests SET status = ?, updated_at = ? WHERE id = ?")
      .run(status, now, id);
  }
  recordSwapEvent(id, "status_changed", { new_status: status, failure_reason: failureReason ?? null });
}
