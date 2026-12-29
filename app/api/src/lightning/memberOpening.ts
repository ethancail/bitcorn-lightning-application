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

/** What the gRPC client itself says when a call that was sent ends without LND's answer
 *  (@grpc/grpc-js 1.x subchannel-call.js). A line that was never there reads "No
 *  connection established": nothing was sent, and it isn't one of these. */
const NO_ANSWER_FROM_LND =
  /^(Connection dropped|Call cancelled|No status information received|Received RST_STREAM with code|(read|write) E(CONNRESET|TIMEDOUT|PIPE))/;

/**
 * Did the line to LND break while it was opening a channel? Then the error says nothing
 * about the opening: LND goes on when its caller is gone. ln-service keeps only the text,
 * and has a code of its own for an end without any (lightning open_channel.js).
 */
export function openingCutOff(err: unknown): boolean {
  if (!Array.isArray(err)) return false;
  const [, code, more] = err as [unknown, unknown, { err?: unknown } | undefined];
  return code === "UnknownChannelOpenStatus" ||
    (code === "FailedToOpenChannel" && typeof more?.err === "string" && NO_ANSWER_FROM_LND.test(more.err));
}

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
 * it comes, also after the member has had STILL_OPENING for an answer. When the line to
 * LND breaks there is no end: the record stays open, as when LND doesn't answer, and
 * settles itself after an hour (settleStaleExpansions).
 */
export async function openAndRecord<T extends { transaction_id: string }>(
  peerPubkey: string,
  capacitySats: number,
  start: () => Promise<T>
): Promise<T | typeof STILL_OPENING> {
  const id = createExpansionExecution(peerPubkey, capacitySats);
  const opening = start().then<T | typeof STILL_OPENING, typeof STILL_OPENING>(
    (result) => {
      record(id, "succeeded", result.transaction_id, null);
      return result;
    },
    (err) => {
      if (openingCutOff(err)) {
        console.warn(`[member-open] the line to LND broke during opening ${id}; LND may still be working on it:`, err);
        return STILL_OPENING;
      }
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
