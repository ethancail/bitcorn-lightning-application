// Swap poller — periodically matches swap_executions to Loop's own state until Loop says each is over.
// Runs on a 15s interval, matching the existing sync loop pattern.

import { db } from "../db";
import { getLndChainTransactionsAfter, getLndPaymentsSince } from "../lightning/lnd";
import { FAILED_BUT_PENDING } from "../lightning/loopPending";
import { listLoopSwaps, loopSwapMayBeRunning, type SwapInfo } from "../lightning/loop";
import { normalizeLoopState, recordSwapEvent } from "./loopProvider";
import { getBtcUsd } from "../price/btcUsdCache";
import { openLoopOutCosts } from "../api/treasury-rebalance-costs";
import { settleLoopOutLosses } from "../utils/loss-cap";
import { INTERRUPTED, chargesToAskAbout, correctFromLoop, unconfirmedToAskAbout } from "./unconfirmed";

/** When this process began to poll: an 'initiating' row older than this was
 *  left by an earlier one. */
let processStartMs = Date.now();

/**
 * Mark expired quotes as expired. Called alongside status polling.
 * Prevents stale quote_created records from accumulating.
 */
function cleanupExpiredQuotes(): void {
  const now = Date.now();
  const expired = db.prepare(`
    UPDATE swap_requests
    SET status = 'expired', updated_at = ?, failure_reason = 'Quote expired'
    WHERE status = 'quote_created'
      AND quote_expires_at IS NOT NULL
      AND quote_expires_at < ?
  `).run(now, now);

  if (expired.changes > 0) {
    console.log(`[swap-poller] expired ${expired.changes} stale quote(s)`);
  }
}

type FollowedExecution = {
  id: string;
  swap_request_id: string;
  provider_swap_id: string;
  status: string;
  started_at: number;
  swap_type: string;
  failure_reason: string | null;
  actual_fee_sat: number | null;
  quoted_prepay_sat: number | null;
};

/** Ended executions without a cost that Loop doesn't list: one look per process
 *  is enough. Never one Loop still works on: its list may be short while it starts. */
const lookedFor = new Set<string>();

/** Executions to look up at Loop: those that have not ended, those Loop calls
 *  failed but still works on, and the ended ones whose cost isn't known yet.
 *  The last two take in records from before the poller did this. */
function followedExecutions(): FollowedExecution[] {
  const rows = db.prepare(`
    SELECT se.id, se.swap_request_id, se.provider_swap_id, se.status, se.started_at,
           sr.swap_type, sr.failure_reason, sr.actual_fee_sat, sr.quoted_prepay_sat
    FROM swap_executions se
    JOIN swap_requests sr ON se.swap_request_id = sr.id
    WHERE se.provider_swap_id IS NOT NULL
      AND (se.status NOT IN ('completed', 'failed')
           OR sr.actual_fee_sat IS NULL)
  `).all() as FollowedExecution[];
  return rows.filter((r) => !lookedFor.has(r.id));
}

/** What a failed Loop Out lost of its prepay. loopd leaves that out of the cost,
 *  so LND is asked whether it paid the prepay while the swap ran; the app's own
 *  payments don't count. Null: too many payments to tell. Throws when LND can't
 *  be read. */
async function lostPrepay(exec: FollowedExecution, endedMs: number): Promise<number | null> {
  const prepay = exec.quoted_prepay_sat;
  if (!prepay) return null;
  const { payments, next } = await getLndPaymentsSince(new Date(exec.started_at).toISOString(), new Date(endedMs).toISOString());
  const own = db.prepare("SELECT 1 FROM network_payments WHERE payment_hash = ? UNION SELECT 1 FROM payments_outbound WHERE payment_hash = ?");
  if (payments.some((p) => p.is_confirmed && p.tokens === prepay && !own.get(p.id, p.id))) return prepay;
  return next === undefined ? 0 : null;
}

/** What a Top Up paid the Bitcoin network, from this node's own transactions: the
 *  one that sent the bitcoin and, for a failed one, the one that brought it back.
 *  loopd works the first out from the finished transaction's size, while LND paid
 *  for its own estimate, about 1 vB more (loop v0.33 loopin.go, getTxFee). Null:
 *  LND doesn't have them both. Throws when LND can't be read. Two weeks of blocks,
 *  as settleChannelFees: a refund comes after about one. */
async function topUpNetworkFee(swap: SwapInfo): Promise<number | null> {
  if (!swap.htlc_address) return null;
  const node = db.prepare("SELECT block_height AS h FROM lnd_node_info WHERE id = 1").get() as { h: number | null } | undefined;
  const { transactions } = await getLndChainTransactionsAfter((node?.h ?? 0) - 2 * 7 * 144);
  const sent = transactions.find((t) => t.is_outgoing && t.output_addresses.includes(swap.htlc_address));
  if (!sent?.fee) return null;
  if (swap.state === "SUCCESS") return sent.fee;
  // It spends the swap's output, which isn't this wallet's; the change is.
  const refund = transactions.find((t) => t.inputs.length === 1 && t.inputs[0].transaction_id === sent.id && !t.inputs[0].is_local);
  return refund ? sent.fee + swap.amount - refund.tokens : null;
}

/** The fee in dollars as of the swap's end, only when the rate is fresh and the
 *  swap ended within the hour (R40(5), R18(9)); otherwise NULL, and the record
 *  shows sats. */
function feeInCents(feeSat: number, endedMs: number, now: number): number | null {
  const rate = getBtcUsd(now);
  if (now - endedMs > 3_600_000 || rate.state !== "fresh" || rate.usd == null) return null;
  return Math.round((feeSat / 100_000_000) * rate.usd * 100);
}

/**
 * Poll Loop for status updates on the swaps it still has to finish.
 * Called every 15s from index.ts alongside the LND sync loop.
 */
export async function pollSwapStatuses(): Promise<void> {
  cleanupExpiredQuotes();
  sweepInterruptedInitiations();

  // The treasury's loss record, for swaps from either path (a member has none).
  const openCosts = openLoopOutCosts().length > 0;
  const charges = chargesToAskAbout(Date.now());
  const unconfirmed = unconfirmedToAskAbout(Date.now(), processStartMs);
  if (followedExecutions().length === 0 && !openCosts && charges.length === 0 && unconfirmed.length === 0) return;

  let swaps: SwapInfo[];
  try {
    swaps = await listLoopSwaps();
  } catch (err: any) {
    console.warn("[swap-poller] Failed to list Loop swaps:", err.message);
    return;
  }

  // First, so a corrected request is followed from this tick on.
  if (unconfirmed.length > 0 || charges.length > 0) correctFromLoop(unconfirmed, charges, swaps, Date.now());
  const followed = followedExecutions();
  if (openCosts || charges.length > 0) {
    // LND unreachable: nothing is settled, and the next tick asks again.
    await settleLoopOutLosses(swaps).catch((err) =>
      console.warn("[swap-poller] could not settle a Loop Out's loss:", err.message)
    );
  }

  const swapMap = new Map(swaps.map((s) => [s.id, s]));
  for (const exec of followed) {
    const loopSwap = swapMap.get(exec.provider_swap_id);
    if (loopSwap) await recordFromLoop(exec, loopSwap);
    else if (["completed", "failed"].includes(exec.status) && !FAILED_BUT_PENDING.includes(exec.failure_reason ?? "")) lookedFor.add(exec.id);
  }
}

/** Bring one swap's record up to what Loop says. */
async function recordFromLoop(exec: FollowedExecution, loopSwap: SwapInfo): Promise<void> {
  const now = Date.now();
  const status = normalizeLoopState(loopSwap.state);
  // loopd's raw failure code (drive-mode P1 item 9; the member-facing sentences
  // are P2's, R18(12)); the state only when loopd gives none.
  const reason = status === "failed" ? loopSwap.failure_reason ?? `Loop state: ${loopSwap.state}` : null;
  const changed = status !== exec.status || (status === "failed" && reason !== exec.failure_reason);
  const over = !loopSwapMayBeRunning(loopSwap);
  if (!changed && !over) return;

  // Loop's own time for the end, so a record put right late keeps its date.
  const lastUpdate = Math.floor(loopSwap.last_update_time / 1_000_000);
  const endedMs = lastUpdate > 0 && lastUpdate < now ? lastUpdate : now;

  // What it cost, once it is over: a failed swap has paid its network fees too.
  // LND can't say now: no cost is claimed, and the next tick asks again.
  let onchain: number | null = loopSwap.cost_onchain;
  if (over && exec.swap_type === "loop_in") {
    try {
      onchain = (await topUpNetworkFee(loopSwap)) ?? onchain;
    } catch (err: any) {
      console.warn("[swap-poller] could not ask LND what a Top Up paid; asking again at the next tick:", err.message);
      onchain = null;
    }
  }
  let fee: number | null = over && onchain !== null ? loopSwap.cost_server + onchain + loopSwap.cost_offchain : null;
  let prepay: number | null = null;
  // With a server cost the swap payment went through, and loopd counted the prepay.
  if (over && status === "failed" && exec.swap_type === "loop_out" && loopSwap.cost_server === 0) {
    try {
      prepay = await lostPrepay(exec, endedMs);
      fee = fee! + (prepay ?? 0);
    } catch (err: any) {
      console.warn("[swap-poller] could not ask LND about a prepay; asking again at the next tick:", err.message);
      fee = null;
    }
  }
  if (!changed && fee === null) return;

  // A cost found later leaves the record's date alone.
  db.transaction(() => {
    if (changed) {
      db.prepare("UPDATE swap_executions SET status = ?, raw_provider_status = ?, completed_at = ? WHERE id = ?")
        .run(status, loopSwap.state, over ? endedMs : null, exec.id);
      db.prepare("UPDATE swap_requests SET status = ?, failure_reason = ?, updated_at = ? WHERE id = ?")
        .run(status, reason, over ? endedMs : now, exec.swap_request_id);
    }
    if (fee !== null) {
      db.prepare("UPDATE swap_requests SET actual_fee_sat = ?, actual_fee_usd_cents = ? WHERE id = ?")
        .run(fee, feeInCents(fee, endedMs, now), exec.swap_request_id);
    }
    recordSwapEvent(exec.swap_request_id, "provider_update", {
      old_status: exec.status,
      new_status: status,
      loop_state: loopSwap.state,
      cost_server: loopSwap.cost_server,
      cost_onchain: onchain, // null: not known yet, and the page shows no parts
      ...(onchain !== loopSwap.cost_onchain ? { loop_cost_onchain: loopSwap.cost_onchain } : {}),
      cost_offchain: loopSwap.cost_offchain,
      ...(prepay !== null ? { lost_prepay_sat: prepay } : {}),
    }, exec.id);
  })();

  console.log(`[swap-poller] ${exec.swap_request_id}: ${exec.status} → ${status} (loop: ${loopSwap.state})`);
}

/** Start the swap poller on a 15s interval. */
/** How long a row may sit in 'initiating' before the startup sweep treats it
 *  as interrupted. */
const INTERRUPTED_AFTER_MS = 10 * 60_000;

/**
 * Ruling e: mark rows left 'initiating' for more than 10 minutes as failed,
 * failure_reason 'interrupted'. 'initiating' is set only by initiateSwap's
 * atomic claim and always left again by a running process, so a row an earlier
 * process left there was orphaned by a crash or restart mid-initiation.
 *
 * ⚠ NEVER RELEASED back to an executable state: loopd may already have started
 * the swap before the process died, and releasing would let the same quote be
 * executed again. If loopd did start it, the poller finds it by its label and
 * corrects the record (unconfirmed.ts).
 *
 * Runs at every tick, so a row a quick restart left behind is not stuck on
 * "Starting…" until the next restart.
 */
export function sweepInterruptedInitiations(now = Date.now()): void {
  const rows = db.prepare(`
    SELECT id FROM swap_requests WHERE status = 'initiating' AND updated_at < ?
  `).all(Math.min(now - INTERRUPTED_AFTER_MS, processStartMs)) as Array<{ id: string }>;
  for (const { id } of rows) {
    const r = db.prepare(`
      UPDATE swap_requests SET status = 'failed', failure_reason = '${INTERRUPTED}', updated_at = ?
      WHERE id = ? AND status = 'initiating'
    `).run(now, id);
    if (r.changes === 1) {
      recordSwapEvent(id, "status_changed", { new_status: "failed", failure_reason: "interrupted" });
    }
  }
  if (rows.length > 0) {
    console.warn(
      `[swap-poller] marked ${rows.length} interrupted initiation(s) failed; ` +
        "a swap loopd started in that window is looked up by its label"
    );
  }
}

export function startSwapPoller(): void {
  processStartMs = Date.now();
  sweepInterruptedInitiations();
  setInterval(() => {
    pollSwapStatuses().catch((err) =>
      console.warn("[swap-poller] tick error:", err.message)
    );
  }, 15_000);
  console.log("[swap-poller] started (15s interval)");
}
