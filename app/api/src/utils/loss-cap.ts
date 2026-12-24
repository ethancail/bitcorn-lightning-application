import { db } from "../db";
import { getCapitalPolicy } from "../api/treasury-capital-policy";
import {
  closeLoopOutCost,
  deleteRebalanceCost,
  insertRebalanceCost,
  openLoopOutCosts,
  type OpenLoopOutCost,
  type RebalanceCostType,
} from "../api/treasury-rebalance-costs";
import { getLndPaymentsSince } from "../lightning/lnd";
import { loopSwapMayBeRunning, type SwapInfo } from "../lightning/loop";

/** Thrown when the daily loss cap would be exceeded. Results in a 429 response. */
export class DailyLossCapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DailyLossCapError";
  }
}

/**
 * Returns total rebalance fees paid in the last 24 hours.
 * This is the primary metric for the daily loss cap.
 */
export function getDailyLossSats(): number {
  const since24h = Date.now() - 24 * 60 * 60 * 1000;
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(fee_paid_sats), 0) AS v
       FROM treasury_rebalance_costs
       WHERE created_at >= ?`
    )
    .get(since24h) as { v: number };
  return row?.v ?? 0;
}

/**
 * Asserts that the daily loss cap has not been (or would not be) exceeded.
 * Call before any operation that incurs fees (rebalance, channel close).
 *
 * @param additionalSats - Expected fees of the pending operation. For a Loop Out:
 *                         swap + miner, never the prepay (it is principal).
 *                         Pass 0 to check current state only.
 * @throws DailyLossCapError if cap is exceeded or would be exceeded.
 */
export function assertDailyLossCapNotExceeded(additionalSats: number = 0): void {
  const policy = getCapitalPolicy();
  const current = getDailyLossSats();
  const projected = current + additionalSats;

  if (projected >= policy.max_daily_loss_sats) {
    const n = (sats: number) => `${sats.toLocaleString("en-US")} sats`;
    const room = Math.max(0, policy.max_daily_loss_sats - current - 1);
    throw new DailyLossCapError(
      `Daily loss cap: fees must stay under ${n(policy.max_daily_loss_sats)} in 24 hours. ` +
        `${n(current)} are already spent, so there is room for ${n(room)}. This would add ${n(additionalSats)}.`
    );
  }
}

/**
 * Check the cap and record the fees in one step, just before the swap starts.
 * There is no await between the two, so two swaps at the same moment cannot
 * both pass on the same room. This is the one place a swap's loss is recorded.
 * If the start fails, call refundIfNotStarted.
 *
 * @returns the recorded row's id
 * @throws DailyLossCapError if the fees would reach the cap; nothing is recorded.
 */
export function chargeDailyLoss(
  type: RebalanceCostType,
  tokens: number,
  feeSats: number,
  channelId: string | null
): number {
  assertDailyLossCapNotExceeded(feeSats);
  return insertRebalanceCost(type, tokens, feeSats, channelId);
}

/** gRPC UNKNOWN: loopd answered, and its answer was an error (its handlers
 *  return plain errors). A deadline (4), a lost connection (14) or an error
 *  with no status says nothing about whether loopd started the swap. */
const LOOPD_ANSWERED_WITH_AN_ERROR = 2;

/** After a failed start: take the charge back only when loopd itself refused.
 *  Otherwise the swap may be running, so its fees stay counted. */
export function refundIfNotStarted(costId: number, err: unknown): void {
  if ((err as { code?: unknown } | null)?.code === LOOPD_ANSWERED_WITH_AN_ERROR) deleteRebalanceCost(costId);
}

/** The one failure loopd reports only after both off-chain payments have ended
 *  (loopout.go, executeAndFinalize, v0.33). After any other, one may still settle. */
const FAILED_WITH_PAYMENTS_ENDED = "FAILURE_REASON_OFFCHAIN";

/**
 * Settle the charge of each treasury Loop Out that loopd reports over, once. The
 * charge is taken back only when the swap failed at no cost. Otherwise it stays,
 * or rises to loopd's cost when that is higher.
 */
export async function settleLoopOutLosses(swaps: SwapInfo[]): Promise<void> {
  for (const cost of openLoopOutCosts()) {
    const swap = swaps.find((s) => s.id === cost.swap_id);
    if (!swap || loopSwapMayBeRunning(swap)) continue;

    const ended = swap.state === "FAILED" && swap.failure_reason === FAILED_WITH_PAYMENTS_ENDED;
    const reported = swap.cost_server + swap.cost_onchain + swap.cost_offchain;
    if (ended && reported === 0 && !(await prepayWasPaid(cost))) {
      deleteRebalanceCost(cost.id);
    } else {
      closeLoopOutCost(cost.id, ended ? Math.max(cost.fee_paid_sats, reported) : cost.fee_paid_sats);
    }
  }
}

/** loopd leaves a lost prepay out of a failed swap's cost, so LND is asked: has
 *  it paid this amount since the charge? More payments than one page is a yes. */
async function prepayWasPaid(cost: OpenLoopOutCost): Promise<boolean> {
  const { payments, next } = await getLndPaymentsSince(new Date(cost.created_at).toISOString());
  return next !== undefined || payments.some((p) => p.is_confirmed && p.tokens === cost.prepay_sat);
}
