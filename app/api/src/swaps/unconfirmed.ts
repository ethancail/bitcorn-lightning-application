// Swaps that may have started without BitCorn hearing of it, and how their
// records are corrected (Ethan, 2026-12-28).
//
// loopd stores a swap BEFORE it answers (loop v0.33 loopout.go newLoopOutSwap,
// CreateLoopOut), so a late, lost or interrupted answer says nothing about
// whether the swap runs. Such a request used to stay "failed" for good while the
// bitcoin arrived. Each swap now carries its request's id as loopd's label, and
// the poller asks loopd for that label.
//
// ⚠ A record changes only on loopd's own word: the same label, type and amount.
// ⚠ Not finding the label proves nothing. loopd lists the swaps it has handed
// to its executor; one it stored just before the call was cut off appears only
// after loopd restarts, which then runs it. So "not found" changes no record.

import crypto from "crypto";
import { db } from "../db";
import { linkCostToSwap } from "../api/treasury-rebalance-costs";
import type { SwapInfo } from "../lightning/loop";
import { recordSwapEvent } from "./loopProvider";

/** failure_reason: the call to loopd ended without loopd's answer. */
export const OUTCOME_UNKNOWN = "outcome_unknown";
/** failure_reason: BitCorn stopped while the swap was being started. */
export const INTERRUPTED = "interrupted";

/** SQL: a failed request whose swap may be running all the same. */
const MAY_HAVE_STARTED = `(status = 'failed' AND failure_reason IN ('${OUTCOME_UNKNOWN}', '${INTERRUPTED}'))`;

/** SQL: a request that counts toward the daily limit. One that may have started
 *  does: leaving it out would let the limit be passed. */
export const COUNTS_TOWARD_DAILY_LIMIT = `(status NOT IN ('failed', 'expired', 'blocked_policy') OR ${MAY_HAVE_STARTED})`;

/** The label a request's swap carries at loopd. loopd keeps it to itself; it is
 *  not sent to Loop's server. A request is started once (swapService's claim),
 *  so at most one swap carries it. */
export function swapLabel(requestId: string): string {
  return `bitcorn-${requestId}`;
}

const LOOK_FOR_MS = 30 * 86_400_000;
const OFTEN_FOR_MS = 10 * 60_000;
const THEN_EVERY_MS = 10 * 60_000;

type Unconfirmed = {
  id: string;
  swap_type: string;
  amount_sat: number;
  status: string;
  failure_reason: string | null;
  updated_at: number;
  role: string;
  quoted_prepay_sat: number | null;
};

let lastLookMs = 0;

/**
 * The requests to ask loopd about at this tick: every tick for ten minutes
 * after a request's last change, then every ten minutes. A row still
 * 'initiating' counts only when an earlier process left it (`processStartMs`);
 * this process is still working on its own.
 */
export function unconfirmedToAskAbout(nowMs: number, processStartMs: number): Unconfirmed[] {
  const rows = db
    .prepare(
      `SELECT id, swap_type, amount_sat, status, failure_reason, updated_at, role, quoted_prepay_sat
       FROM swap_requests
       WHERE (${MAY_HAVE_STARTED} OR (status = 'initiating' AND updated_at < ?))
         AND created_at > ?
         AND NOT EXISTS (SELECT 1 FROM swap_executions e WHERE e.swap_request_id = swap_requests.id)`,
    )
    .all(processStartMs, nowMs - LOOK_FOR_MS) as Unconfirmed[];
  const due = nowMs - lastLookMs >= THEN_EVERY_MS;
  return due ? rows : rows.filter((r) => nowMs - r.updated_at < OFTEN_FOR_MS);
}

/** Correct each request loopd lists. The poller then follows it as any other. */
export function correctFromLoop(requests: Unconfirmed[], swaps: SwapInfo[], nowMs: number): void {
  if (nowMs - lastLookMs >= THEN_EVERY_MS) lastLookMs = nowMs;
  for (const req of requests) {
    const type = req.swap_type === "loop_in" ? "LOOP_IN" : "LOOP_OUT";
    const swap = swaps.find((s) => s.label === swapLabel(req.id) && s.type === type && s.amount === req.amount_sat);
    if (!swap) continue;
    db.transaction(() => {
      const changed = db
        .prepare(
          `UPDATE swap_requests SET status = 'initiated', failure_reason = NULL, updated_at = ?
           WHERE id = ? AND status = ?
             AND NOT EXISTS (SELECT 1 FROM swap_executions e WHERE e.swap_request_id = swap_requests.id)`,
        )
        .run(nowMs, req.id, req.status).changes;
      if (changed !== 1) return;
      const execId = crypto.randomUUID();
      db.prepare(
        `INSERT INTO swap_executions (id, swap_request_id, provider, provider_swap_id, status, started_at)
         VALUES (?, ?, 'loop', ?, 'initiated', ?)`,
      ).run(execId, req.id, swap.id, Math.floor(swap.initiation_time / 1_000_000) || nowMs);
      recordSwapEvent(
        req.id,
        "corrected_from_loop",
        { previous_status: req.status, previous_failure_reason: req.failure_reason, provider_swap_id: swap.id, loop_state: swap.state },
        execId,
      );
      const lossId = chargedLoss(req);
      if (lossId !== null) linkCostToSwap(lossId, swap.id, req.quoted_prepay_sat ?? 0);
    })();
    console.log(`[swap-poller] ${req.id}: loopd has this swap; record corrected from ${req.status}`);
  }
}

/** The treasury's loss row for this start, named in its initiation_failed event. */
function chargedLoss(req: Unconfirmed): number | null {
  if (req.role !== "treasury") return null;
  const row = db
    .prepare(
      `SELECT json_extract(event_json, '$.loss_id') AS id FROM swap_events
       WHERE swap_request_id = ? AND event_type = 'initiation_failed' ORDER BY created_at DESC LIMIT 1`,
    )
    .get(req.id) as { id: number | null } | undefined;
  return row?.id ?? null;
}

/** Test seam: as in a fresh process. */
export function resetUnconfirmedForTests(): void {
  lastLookMs = 0;
}
