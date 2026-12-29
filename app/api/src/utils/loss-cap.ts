import { db } from "../db";
import { getCapitalPolicy } from "../api/treasury-capital-policy";
import {
  closeChannelFee,
  closeLoopOutCost,
  deleteRebalanceCost,
  insertRebalanceCost,
  linkCostToTransaction,
  openChannelFees,
  openLoopOutCosts,
  type OpenLoopOutCost,
  type RebalanceCostType,
} from "../api/treasury-rebalance-costs";
import { getLndChainTransactionsAfter, getLndPaymentsSince, getLndPendingChannels } from "../lightning/lnd";
import { loopSwapMayBeRunning, type SwapInfo } from "../lightning/loop";
import { loopdRefused } from "../swaps/loopCallError";

/** Thrown when the daily loss cap would be exceeded. Results in a 429 response. */
export class DailyLossCapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DailyLossCapError";
  }
}

/**
 * Returns the fees of the last 24 hours: the treasury's Loop Outs, and the network
 * fees of the channels it opened or closed.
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
 * Call before any operation that incurs fees (rebalance, channel open or close).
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
 * Check the cap and record the fees in one step, just before the swap, the open
 * or the close starts. There is no await between the two, so two at the same
 * moment cannot both pass on the same room. This is the one place a loss is
 * recorded. If the start fails, call refundIfNotStarted (a swap) or
 * refundChannelFeeIfNotStarted.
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

/** After a failed start: take the charge back only when loopd itself refused.
 *  Otherwise the swap may be running, so its fees stay counted. */
export function refundIfNotStarted(costId: number, err: unknown): void {
  if (loopdRefused(err)) deleteRebalanceCost(costId);
}

/** The one failure loopd reports only after both off-chain payments have ended
 *  (loopout.go, executeAndFinalize, v0.33). After any other, one may still settle. */
const FAILED_WITH_PAYMENTS_ENDED = "FAILURE_REASON_OFFCHAIN";

/**
 * Settle the charge of each treasury Loop Out that loopd reports over, once. The
 * charge is taken back only when the swap failed at no cost. Otherwise it stays,
 * or rises to loopd's cost when that is final and higher: after a success that is
 * the Lightning routing, which the quoted charge leaves out.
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
      closeLoopOutCost(cost.id, ended || swap.state === "SUCCESS" ? Math.max(cost.fee_paid_sats, reported) : cost.fee_paid_sats);
    }
  }
}

/** loopd leaves a lost prepay out of a failed swap's cost, so LND is asked: has
 *  it paid this amount since the charge? More payments than one page is a yes. */
async function prepayWasPaid(cost: OpenLoopOutCost): Promise<boolean> {
  const { payments, next } = await getLndPaymentsSince(new Date(cost.created_at).toISOString());
  return next !== undefined || payments.some((p) => p.is_confirmed && p.tokens === cost.prepay_sat);
}

type PendingChannel = Awaited<ReturnType<typeof getLndPendingChannels>>["pending_channels"][number];

/**
 * After a failed open or close: take the charge back only when LND says nothing
 * started. A call can fail after LND has sent the transaction (a lost
 * connection), so LND's pending channels are asked for `ours`. One found keeps
 * the charge; so does an LND that does not answer.
 */
export async function refundChannelFeeIfNotStarted(
  costId: number,
  txidIfStarted: (pending: PendingChannel[]) => { txid: string | undefined } | null
): Promise<void> {
  try {
    const started = txidIfStarted((await getLndPendingChannels()).pending_channels);
    if (!started) deleteRebalanceCost(costId);
    else if (started.txid) linkCostToTransaction(costId, started.txid);
  } catch (err) {
    console.warn("[loss-cap] could not ask LND whether a channel's open or close started; its fee stays counted:", err);
  }
}

/** Put the real fee in place of each channel fee that is still an estimate, once
 *  LND lists the transaction. Two weeks of blocks cover the week openChannelFees
 *  looks back. */
export async function settleChannelFees(): Promise<void> {
  const estimates = openChannelFees();
  if (estimates.length === 0) return;
  const node = db.prepare("SELECT block_height AS h FROM lnd_node_info WHERE id = 1").get() as { h: number | null } | undefined;
  const { transactions } = await getLndChainTransactionsAfter((node?.h ?? 0) - 2 * 7 * 144);
  for (const row of estimates) {
    const tx = transactions.find((t) => t.id === row.chain_txid);
    // LND knows the fee only of a transaction that spends its own coins: an
    // opening. A close spends the channel, so its fee is what it does not pay out.
    const fee =
      row.type === "channel_open" ? tx?.fee : tx?.transaction ? row.tokens - outputsTotalSats(tx.transaction) : undefined;
    if (fee !== undefined && fee >= 0) closeChannelFee(row.id, fee);
  }
}

/** What a raw transaction (hex) pays out, over all its outputs. */
function outputsTotalSats(rawHex: string): number {
  const tx = Buffer.from(rawHex, "hex");
  let at = 4; // version
  if (tx[at] === 0) at += 2; // segwit marker and flag
  const count = () => {
    const first = tx.readUInt8(at++);
    if (first < 0xfd) return first;
    const size = first === 0xfd ? 2 : 4;
    at += size;
    return tx.readUIntLE(at - size, size);
  };
  for (let inputs = count(); inputs > 0; inputs--) {
    at += 36; // the output it spends
    const script = count();
    at += script + 4; // and the sequence
  }
  let total = 0;
  for (let outputs = count(); outputs > 0; outputs--) {
    total += Number(tx.readBigUInt64LE(at));
    at += 8;
    const script = count();
    at += script;
  }
  return total;
}
