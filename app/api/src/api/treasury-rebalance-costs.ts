import { db } from "../db";

export type RebalanceCostType = "keysend" | "loop_out" | "loop_in" | "manual";

/**
 * Log a rebalance cost for true net accounting.
 * Called through chargeDailyLoss (utils/loss-cap.ts), for the treasury's Loop
 * Outs, manual and automatic. Rows written earlier can carry the types of removed paths
 * (e.g. 'circular'); every reader sums all rows regardless of type, so they
 * still count toward `net_sats` and the daily loss cap.
 */
export function insertRebalanceCost(
  type: RebalanceCostType,
  tokens: number,
  feePaidSats: number,
  relatedChannel?: string | null
): number {
  const now = Date.now();
  const result = db.prepare(
    `INSERT INTO treasury_rebalance_costs
     (type, tokens, fee_paid_sats, related_channel, created_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(type, tokens, feePaidSats, relatedChannel ?? null, now);
  return Number(result.lastInsertRowid);
}

/** Take back the cost of a swap that did not start. */
export function deleteRebalanceCost(id: number): void {
  db.prepare("DELETE FROM treasury_rebalance_costs WHERE id = ?").run(id);
}

export type OpenLoopOutCost = {
  id: number;
  fee_paid_sats: number;
  created_at: number;
  swap_id: string;
  prepay_sat: number;
};

/** Record which swap a cost is for, once loopd has accepted it (migration 092). */
export function linkCostToSwap(id: number, swapId: string, prepaySat: number): void {
  db.prepare("UPDATE treasury_rebalance_costs SET swap_id = ?, prepay_sat = ? WHERE id = ?").run(swapId, prepaySat, id);
}

/** Costs whose swap has not been settled. A week covers any swap; a row loopd
 *  never lists again is then left as charged. */
export function openLoopOutCosts(): OpenLoopOutCost[] {
  return db
    .prepare(
      `SELECT id, fee_paid_sats, created_at, swap_id, prepay_sat FROM treasury_rebalance_costs
       WHERE swap_id IS NOT NULL AND created_at >= ?`
    )
    .all(Date.now() - 7 * 86_400_000) as OpenLoopOutCost[];
}

/** Settle a swap's cost for good: `feeSats` stands from now on. */
export function closeLoopOutCost(id: number, feeSats: number): void {
  db.prepare("UPDATE treasury_rebalance_costs SET fee_paid_sats = ?, swap_id = NULL WHERE id = ? AND swap_id IS NOT NULL")
    .run(feeSats, id);
}
