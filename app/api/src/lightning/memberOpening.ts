// A member's connection to the treasury that is being opened (backlog e0c0db6fe9).
//
// The call to LND has no deadline (HELD_UNBOUNDED_CALLS): cutting it off would
// leave an opening nobody knows about. LND itself goes on when its caller is gone.
// So the opening is written down before it starts, a second one waits for its end,
// and only the ANSWER to the member has a limit.

import { db } from "../db";
import { createExpansionExecution, updateExpansionExecution } from "../api/treasury-expansion";

/** The member hears something within this time; the opening itself goes on. */
const ANSWER_WITHIN_MS = 55_000;

/** An opening without an end (BitCorn stopped meanwhile, or LND never answered)
 *  holds up the next one no longer than this. LND drops one the other side doesn't
 *  answer after about 10 minutes (chanfunding.DefaultReservationTimeout). */
const HOLDS_UP_FOR_MS = 60 * 60_000;

export const STILL_OPENING = Symbol("still opening");

/** Is an earlier opening to this node still without an end? */
export function openingUnfinished(peerPubkey: string): boolean {
  return db
    .prepare(
      `SELECT 1 FROM treasury_expansion_executions
       WHERE peer_pubkey = ? AND status IN ('requested', 'submitted') AND created_at > ?`
    )
    .get(peerPubkey, Date.now() - HOLDS_UP_FOR_MS) !== undefined;
}

/**
 * Write the opening down, start it, and wait for it. Its end is recorded whenever
 * it comes, also after the member has had STILL_OPENING for an answer.
 */
export async function openAndRecord<T extends { transaction_id: string }>(
  peerPubkey: string,
  capacitySats: number,
  start: () => Promise<T>
): Promise<T | typeof STILL_OPENING> {
  const id = createExpansionExecution(peerPubkey, capacitySats);
  const opening = start().then(
    (result) => {
      record(id, "succeeded", result.transaction_id, null);
      return result;
    },
    (err) => {
      record(id, "failed", null, Array.isArray(err) ? String(err[1]) : String(err?.message ?? err));
      throw err;
    }
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<typeof STILL_OPENING>((resolve) => {
    timer = setTimeout(() => resolve(STILL_OPENING), ANSWER_WITHIN_MS);
  });
  return Promise.race([opening, limit]).finally(() => clearTimeout(timer));
}

/** A record that can't be written must not turn an opened connection into an error. */
function record(id: number, status: "succeeded" | "failed", txid: string | null, error: string | null): void {
  try {
    updateExpansionExecution(id, status, txid, error);
  } catch (err) {
    console.error(`[member-open] could not record the end of opening ${id} (${status}, ${txid ?? error}):`, err);
  }
}
