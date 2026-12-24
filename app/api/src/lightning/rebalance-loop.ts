/**
 * Loop Out rebalance: treasury performs a submarine swap via loopd to move
 * sats off-chain → on-chain, restoring receive capacity on a channel while
 * preserving total balance (minus swap + miner fees).
 *
 * Targets "critical" channels (>85% local on treasury side).
 */

import { createLndChainAddress } from "./lnd";
import {
  isLoopAvailable,
  getLoopOutTerms,
  getLoopOutQuote,
  type LoopOutQuote,
  executeLoopOutSwap,
  listLoopSwaps,
} from "./loop";
import { getLiquidityHealth } from "../api/treasury-liquidity-health";
import {
  assertDailyLossCapNotExceeded,
  chargeDailyLoss,
  DailyLossCapError,
  refundIfNotStarted,
} from "../utils/loss-cap";
import {
  createRebalanceExecution,
  updateRebalanceExecution,
  getRebalanceExecutions,
} from "../api/treasury-rebalance-executions";
import { linkCostToSwap } from "../api/treasury-rebalance-costs";
import { ENV } from "../config/env";
import { checkLoopOutRoutes, minerFeeExceedsMargin } from "./loopOutPrechecks";
import { checkTreasuryLoopOutGuards, oneTreasuryLoopOutAtATime } from "../swaps/treasuryLoopOutGuards";
import { SwapRefusalError, type SwapRefusalCode } from "../swaps/swapRefusal";

// ─── Types ───────────────────────────────────────────────────────────────────

export type LoopOutResult = {
  ok: boolean;
  swap_id: string;
  channel_id: string;
  amount_sats: number;
  swap_fee_sats: number;
  miner_fee_sats: number;
  total_cost_sats: number;
  status: "initiated" | "failed";
  on_chain_address: string;
  warning?: string;
  error?: string;
};

export class LoopOutError extends Error {
  /** A pre-initiation refusal's own code (loop-fee-ceilings spec §4: "Each
   *  refusal is a distinct error code"), as on the member/admin path. */
  readonly code?: SwapRefusalCode;
  constructor(message: string, code?: SwapRefusalCode) {
    super(message);
    this.name = "LoopOutError";
    this.code = code;
  }
}

/** What a Loop Out costs: the swap fee and the miner fee. Not the quote's
 *  total_cost_sats, which adds the prepay: that is an advance on the amount
 *  swapped, not a fee (docs/LOOP_SETUP.md, "Prepay model"). */
export function loopOutFeeSats(quote: Pick<LoopOutQuote, "swap_fee_sat" | "miner_fee">): number {
  return quote.swap_fee_sat + quote.miner_fee;
}

// ─── Single swap execution ───────────────────────────────────────────────────

/**
 * Every check executeLoopOut runs before money moves, steps 1–5 below. Throws
 * LoopOutError (coded for the pre-initiation refusals) or DailyLossCapError;
 * returns the in-call quote whose components become the ceilings.
 *
 * Shared with the treasury quote preview, so its `acceptable` flag means
 * "execute would not refuse at this moment" (loop-fee-ceilings spec §4, B7).
 * Without a channel_id (the preview's channel is optional) step 3 asks whether
 * any channel passes, and the probe is not pinned to a channel.
 *
 * 1. Check swap amount is within Loop terms
 * 2. Get quote and sanity-check its swap fee
 * 3. The treasury's limits, the same ones as the button's
 *    (swaps/treasuryLoopOutGuards.ts)
 * 4. Fee-rate check
 * 5. Route probe (before any money-moving loopd call)
 */
export async function checkLoopOutPreconditions(params: {
  channel_id?: string;
  amount_sats: number;
}): Promise<LoopOutQuote> {
  const { channel_id, amount_sats } = params;

  if (!Number.isFinite(amount_sats) || amount_sats <= 0) {
    throw new LoopOutError("amount_sats must be a positive number");
  }

  // 1. Check Loop terms
  const terms = await getLoopOutTerms();
  if (amount_sats < terms.min_swap_amount) {
    throw new LoopOutError(
      `Amount ${amount_sats} below Loop minimum ${terms.min_swap_amount} sats`
    );
  }
  if (amount_sats > terms.max_swap_amount) {
    throw new LoopOutError(
      `Amount ${amount_sats} above Loop maximum ${terms.max_swap_amount} sats`
    );
  }

  // 2. Get quote and sanity-check it. The 15% stays only as this policy
  // sanity check on the quote (F5); the ceilings sent are the quote itself.
  const confTarget = ENV.loopConfTarget;
  const quote = await getLoopOutQuote(amount_sats, confTarget);

  const sanityMaxSwapFee = Math.ceil(amount_sats * (ENV.loopMaxSwapFeePct / 100));
  if (quote.swap_fee_sat > sanityMaxSwapFee) {
    throw new LoopOutError(
      `Swap fee ${quote.swap_fee_sat} exceeds max ${sanityMaxSwapFee} sats (${ENV.loopMaxSwapFeePct}% of ${amount_sats})`
    );
  }

  // 3. The treasury's limits. The loss cap keeps its own error: it halts auto.
  const verdict = await checkTreasuryLoopOutGuards({
    swap_type: "loop_out",
    amount_sat: amount_sats,
    channel_id: channel_id ?? null,
    quoted_fee_sat: loopOutFeeSats(quote),
    quoted_swap_fee_sat: quote.swap_fee_sat,
    quoted_prepay_sat: quote.prepay_amt_sat,
    quoted_miner_fee_sat: quote.miner_fee,
  });
  if (!verdict.ok) {
    if (verdict.code === "daily_loss_cap") throw new DailyLossCapError(verdict.reason);
    throw new LoopOutError(verdict.reason, verdict.code);
  }

  // 4. Fee-rate check: a fresh quote's miner fee against this call's quote
  // plus the margin. ⚠ CLOSE TO VACUOUS ON PATH C, kept on purpose (B14): the
  // quote it is checked against was taken seconds ago in this same call, so
  // it can only catch a fee spike inside that window. On path C the route
  // probe below is the real protection.
  const fresh = await getLoopOutQuote(amount_sats, confTarget);
  if (minerFeeExceedsMargin(fresh.miner_fee, quote.miner_fee)) {
    throw new LoopOutError(
      `Miner fee rose from ${quote.miner_fee} to ${fresh.miner_fee} sats, above the ${ENV.loopMinerFeeMarginPct}% margin`,
      "fee_rate_over_quote"
    );
  }

  // 5. Route probe, over this channel: the quote's swap_payment_dest, then
  // the configured Loop servers; refuse over the cap or if neither routes.
  const route = await checkLoopOutRoutes({
    swapPaymentDest: quote.swap_payment_dest,
    amountSat: amount_sats,
    prepaySat: quote.prepay_amt_sat,
    outgoingChannel: channel_id,
  });
  if (!route.ok) {
    if (route.reason === "no_route") {
      throw new LoopOutError(
        `No route to the Loop server for ${amount_sats} sats${channel_id ? ` over ${channel_id}` : ""} (${route.checked.length} checked)`,
        "route_not_found"
      );
    }
    throw new LoopOutError(
      `Probed routing fee over the cap: swap ${route.swapRouteFeeSat}/${route.swapCapSat}, prepay ${route.prepayRouteFeeSat}/${route.prepayCapSat} sats (${route.branch} ${route.target})`,
      "route_fee_over_cap"
    );
  }
  // Which probe branch ran, for the audit trail (spec §10, post-deploy (4)).
  console.log("[rebalance-loop] Loop Out route probed:", {
    channel_id: channel_id ?? null,
    branch: route.branch,
    target: route.target,
    swap_route_fee_sat: route.swapRouteFeeSat,
    prepay_route_fee_sat: route.prepayRouteFeeSat,
  });

  return quote;
}

/**
 * Execute a Loop Out swap through a specific channel.
 *
 * 1–5. checkLoopOutPreconditions (above)
 * 6. Generate on-chain address (this node's own wallet)
 * 7. Charge the fees to the daily loss record, against the cap once more
 * 8. Initiate swap, with ceilings from the step-2 quote
 *
 * One treasury Loop Out starts at a time, the button's included.
 *
 * Takes no ceiling overrides and no conf_target: every ceiling comes from the
 * in-call quote, and the sweep targets ENV.loopConfTarget (loop-fee-ceilings
 * spec §4 C1–C3, F6, ruling 1).
 */
export async function executeLoopOut(params: {
  channel_id: string;
  amount_sats: number;
}): Promise<LoopOutResult> {
  try {
    return await oneTreasuryLoopOutAtATime(() => startLoopOut(params));
  } catch (e) {
    if (e instanceof SwapRefusalError) throw new LoopOutError(e.message, e.code);
    throw e;
  }
}

async function startLoopOut(params: {
  channel_id: string;
  amount_sats: number;
}): Promise<LoopOutResult> {
  const { channel_id, amount_sats } = params;
  const quote = await checkLoopOutPreconditions({ channel_id, amount_sats });
  const confTarget = ENV.loopConfTarget;

  // 6. Generate fresh on-chain address
  const { address } = await createLndChainAddress();

  // 7. Charge the fees, then create the execution record. The charge is the
  // quoted cost; monitorLoopSwaps puts the actual one on the execution row.
  const feeSats = loopOutFeeSats(quote);
  const costId = chargeDailyLoss("loop_out", amount_sats, feeSats, channel_id);
  const execId = createRebalanceExecution({
    type: "loop_out",
    tokens: amount_sats,
    outgoing_channel: channel_id,
    incoming_channel: channel_id, // same channel — submarine swap
    max_fee_sats: feeSats,
  });

  try {
    const swapResult = await executeLoopOutSwap({
      amt: amount_sats,
      dest: address,
      outgoing_chan_set: [channel_id],
      // Every ceiling is this call's quote (F1, F3, F6).
      max_swap_fee: quote.swap_fee_sat,
      max_miner_fee: quote.miner_fee,
      max_prepay_amt: quote.prepay_amt_sat,
      sweep_conf_target: confTarget,
    });

    linkCostToSwap(costId, swapResult.swap_hash, quote.prepay_amt_sat);
    updateRebalanceExecution(
      execId,
      "submitted",
      swapResult.swap_hash,
      null,
      null
    );

    return {
      ok: true,
      swap_id: swapResult.id,
      channel_id,
      amount_sats,
      swap_fee_sats: quote.swap_fee_sat,
      miner_fee_sats: quote.miner_fee,
      total_cost_sats: feeSats,
      status: "initiated",
      on_chain_address: address,
    };
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    refundIfNotStarted(costId, err);
    updateRebalanceExecution(execId, "failed", null, null, msg);
    return {
      ok: false,
      swap_id: "",
      channel_id,
      amount_sats,
      swap_fee_sats: 0,
      miner_fee_sats: 0,
      total_cost_sats: 0,
      status: "failed",
      on_chain_address: address,
      error: msg,
    };
  }
}

// ─── Auto-select and execute ─────────────────────────────────────────────────

export type AutoLoopOutResult = {
  ok: boolean;
  results: LoopOutResult[];
  skipped: Array<{ channel_id: string; reason: string }>;
};

/**
 * Auto-rebalance critical channels via Loop Out.
 * Targets channels with >85% local ratio (critical classification).
 */
export async function autoLoopOutRebalance(): Promise<AutoLoopOutResult> {
  const health = getLiquidityHealth();

  const criticalChannels = health
    .filter((h) => h.is_active && h.health_classification === "critical")
    .sort((a, b) => b.imbalance_ratio - a.imbalance_ratio); // worst first

  if (criticalChannels.length === 0) {
    return { ok: true, results: [], skipped: [] };
  }

  // Pre-check daily loss cap
  assertDailyLossCapNotExceeded(0);

  // Get Loop terms once for bounds checking
  const terms = await getLoopOutTerms();

  const results: LoopOutResult[] = [];
  const skipped: Array<{ channel_id: string; reason: string }> = [];

  for (const ch of criticalChannels) {
    // Calculate target: push toward 50% local ratio
    const targetLocal = Math.floor(ch.capacity_sats * 0.5);
    const excess = ch.local_sats - targetLocal;

    // Clamp to Loop terms and minimum
    const amount = Math.min(
      terms.max_swap_amount,
      Math.max(ENV.loopMinRebalanceSats, excess)
    );

    if (amount < terms.min_swap_amount) {
      skipped.push({
        channel_id: ch.channel_id,
        reason: `Amount ${amount} below Loop minimum ${terms.min_swap_amount}`,
      });
      continue;
    }

    if (amount < ENV.loopMinRebalanceSats) {
      skipped.push({
        channel_id: ch.channel_id,
        reason: `Amount ${amount} below configured minimum ${ENV.loopMinRebalanceSats}`,
      });
      continue;
    }

    // executeLoopOut refuses a channel that is busy or fails a limit.
    try {
      const result = await executeLoopOut({
        channel_id: ch.channel_id,
        amount_sats: amount,
      });
      results.push(result);
    } catch (err: any) {
      if (err instanceof DailyLossCapError) {
        skipped.push({
          channel_id: ch.channel_id,
          reason: "Daily loss cap reached — halting auto-rebalance",
        });
        break;
      }
      if (err instanceof LoopOutError) {
        skipped.push({ channel_id: ch.channel_id, reason: err.message });
        continue;
      }
      skipped.push({
        channel_id: ch.channel_id,
        reason: err?.message ?? String(err),
      });
    }
  }

  return { ok: true, results, skipped };
}

// ─── Swap monitoring ─────────────────────────────────────────────────────────

/**
 * Check loopd for swap status updates and sync with our execution records.
 * Call periodically (e.g. from the scheduler) to track in-flight swaps.
 */
export async function monitorLoopSwaps(): Promise<void> {
  const swaps = await listLoopSwaps();
  const executions = getRebalanceExecutions(200);

  // Match submitted executions to Loop swaps by payment_hash
  const inFlight = executions.filter(
    (e) => e.type === "loop_out" && e.status === "submitted" && e.payment_hash
  );

  for (const exec of inFlight) {
    const swap = swaps.find((s) => s.id === exec.payment_hash);
    if (!swap) continue;

    if (swap.state === "SUCCESS") {
      const actualCost =
        swap.cost_server + swap.cost_onchain + swap.cost_offchain;
      updateRebalanceExecution(
        exec.id,
        "succeeded",
        exec.payment_hash,
        actualCost,
        null
      );
    } else if (swap.state === "FAILED") {
      updateRebalanceExecution(
        exec.id,
        "failed",
        exec.payment_hash,
        null,
        "Loop swap failed"
      );
    }
    // Other states (INITIATED, PREIMAGE_REVEALED, HTLC_PUBLISHED) — still in progress
  }
}
