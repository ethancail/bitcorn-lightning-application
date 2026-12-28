// Which swaps may still move bitcoin, and whether a member may start another.
//
// One at a time in each direction: a second one was started by members whose
// phone lost the answer to the first (bug hunt 1, findings 1 and 6). A swap
// that hasn't changed for a day no longer holds up the next one: Loop may have
// lost it, and it would otherwise lock Cash Out or Top Up for good.

import { db } from "../db";
import { FAILED_BUT_PENDING } from "../lightning/loopPending";
import { SwapRefusalError } from "./swapRefusal";

/** failure_reason: the call to loopd ended without loopd's answer. */
export const OUTCOME_UNKNOWN = "outcome_unknown";
/** failure_reason: BitCorn stopped while the swap was being started. */
export const INTERRUPTED = "interrupted";

/** SQL: a failed request whose swap may be running all the same. */
export const MAY_HAVE_STARTED = `(status = 'failed' AND failure_reason IN ('${OUTCOME_UNKNOWN}', '${INTERRUPTED}'))`;

/** SQL: Loop calls it failed and still works on it. */
export const LOOP_STILL_WORKS_ON = `(status = 'failed' AND failure_reason IN (${FAILED_BUT_PENDING.map((r) => `'${r}'`).join(", ")}))`;

const NOT_STARTED_OR_OVER = "('quote_created', 'awaiting_confirmation', 'expired', 'completed', 'failed', 'blocked_policy')";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** SQL: a request the pages follow: started and not over, or, for an hour,
 *  asked about at Loop. The same hour as the pages' (web/components/swapStatus.ts). */
export const followed = (nowMs: number) =>
  `(status NOT IN ${NOT_STARTED_OR_OVER} OR ${LOOP_STILL_WORKS_ON} OR (${MAY_HAVE_STARTED} AND updated_at > ${nowMs - HOUR_MS}))`;

const REFUSAL = {
  loop_out: "A withdrawal is already under way, so this one didn't start. Wait until that one is finished.",
  loop_in: "A top-up is already under way, so this one didn't start. Wait until that one is finished.",
};

/** Refuse a swap while this node has another running in the same direction. */
export function assertNoneRunning(nodePubkey: string, swapType: "loop_out" | "loop_in", exceptId = ""): void {
  const now = Date.now();
  const other = db.prepare(`
    SELECT 1 FROM swap_requests
    WHERE node_pubkey = ? AND swap_type = ? AND id != ? AND updated_at > ? AND ${followed(now)}
  `).get(nodePubkey, swapType, exceptId, now - DAY_MS);
  if (other) throw new SwapRefusalError("swap_running", REFUSAL[swapType]);
}
