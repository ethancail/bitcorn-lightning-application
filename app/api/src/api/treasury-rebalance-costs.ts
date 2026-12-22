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
