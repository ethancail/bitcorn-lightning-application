import { db } from "../db";
import { getLndChainTransactions, getLndClosedChannels, getLndPendingChannels, type getLndChannels } from "../lightning/lnd";
import { deleteRebalanceCost, linkCostToTransaction } from "./treasury-rebalance-costs";

export type ExpansionExecution = {
  id: number;
  peer_pubkey: string;
  requested_capacity_sats: number;
  status: "requested" | "submitted" | "failed" | "succeeded";
  funding_txid: string | null;
  error: string | null;
  created_at: number;
};

/**
 * Creates a new expansion execution record. `costId` is the charge in the loss
 * record for its fee, if there is one (migration 113).
 */
export function createExpansionExecution(
  peerPubkey: string,
  requestedCapacitySats: number,
  costId: number | null = null
): number {
  const now = Date.now();
  const result = db
    .prepare(
      `INSERT INTO treasury_expansion_executions
       (peer_pubkey, requested_capacity_sats, status, funding_txid, error, created_at, cost_id)
       VALUES (?, ?, 'requested', NULL, NULL, ?, ?)`
    )
    .run(peerPubkey, requestedCapacitySats, now, costId);
  
  return Number(result.lastInsertRowid);
}

/**
 * Updates expansion execution status.
 */
export function updateExpansionExecution(
  id: number,
  status: "submitted" | "failed" | "succeeded",
  fundingTxid?: string | null,
  error?: string | null
): void {
  db.prepare(
    `UPDATE treasury_expansion_executions
     SET status = ?, funding_txid = ?, error = ?
     WHERE id = ?`
  ).run(status, fundingTxid ?? null, error ?? null, id);
}

/**
 * Gets expansion execution by ID.
 */
export function getExpansionExecution(id: number): ExpansionExecution | null {
  const row = db
    .prepare(
      `SELECT id, peer_pubkey, requested_capacity_sats, status, funding_txid, error, created_at
       FROM treasury_expansion_executions
       WHERE id = ?`
    )
    .get(id) as ExpansionExecution | null;
  
  return row;
}

/** Is this funding transaction one of the opens already recorded here? */
export function isRecordedFunding(txid: string): boolean {
  return db.prepare("SELECT 1 FROM treasury_expansion_executions WHERE funding_txid = ?").get(txid) !== undefined;
}

const HOUR_MS = 60 * 60 * 1000;

/**
 * Settle the opens still unfinished after an hour (the app stopped, or the call
 * hung). They count as pending in the capital guardrails, so writing one off
 * loosens a limit: only when LND answers and has no such channel, nor had one that
 * is closed again. Its charge in the loss record goes with it. One it does have is
 * recorded as opened, and the charge gets its transaction, for the real fee
 * (settleChannelFees). A failed read throws and changes nothing.
 *
 * @param open - the open channels this sync round read from LND
 */
export async function settleStaleExpansions(
  open: Awaited<ReturnType<typeof getLndChannels>>["channels"]
): Promise<void> {
  const stale = db
    .prepare(
      `SELECT id, peer_pubkey, requested_capacity_sats, created_at, cost_id FROM treasury_expansion_executions
       WHERE status IN ('requested', 'submitted') AND created_at < ? ORDER BY id`
    )
    .all(Date.now() - HOUR_MS) as Array<ExpansionExecution & { cost_id: number | null }>;
  if (stale.length === 0) return;

  const { pending_channels } = await getLndPendingChannels();
  const closed = (await getLndClosedChannels()).channels.filter((c) => !c.is_funding_cancel);
  const { transactions } = await getLndChainTransactions();
  const sentAt = new Map(transactions.map((tx) => [tx.id, Date.parse(tx.created_at)]));
  for (const row of stale) {
    const channel = [...pending_channels, ...open, ...closed].find((c) =>
      c.is_partner_initiated === false && c.partner_public_key === row.peer_pubkey &&
      c.capacity === row.requested_capacity_sats && !isRecordedFunding(c.transaction_id) &&
      // Not an older channel of the same size. A confirmed transaction carries its
      // block's time, which can be somewhat early.
      (sentAt.get(c.transaction_id) ?? 0) >= row.created_at - 2 * HOUR_MS);
    if (channel) {
      if (row.cost_id !== null) linkCostToTransaction(row.cost_id, channel.transaction_id);
      updateExpansionExecution(row.id, "succeeded", channel.transaction_id);
    } else {
      if (row.cost_id !== null) deleteRebalanceCost(row.cost_id);
      updateExpansionExecution(row.id, "failed", null, "not finished after an hour, and LND has no such channel");
    }
  }
}
