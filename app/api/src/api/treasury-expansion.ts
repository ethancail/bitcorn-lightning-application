import { db } from "../db";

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
 * Creates a new expansion execution record.
 */
export function createExpansionExecution(
  peerPubkey: string,
  requestedCapacitySats: number
): number {
  const now = Date.now();
  const result = db
    .prepare(
      `INSERT INTO treasury_expansion_executions
       (peer_pubkey, requested_capacity_sats, status, funding_txid, error, created_at)
       VALUES (?, ?, 'requested', NULL, NULL, ?)`
    )
    .run(peerPubkey, requestedCapacitySats, now);
  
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
