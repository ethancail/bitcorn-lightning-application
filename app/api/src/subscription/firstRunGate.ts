// First-run acknowledgement gate.
//
// Path B (V8 fallback): no separate subscription xpub is generated, so
// there is no seed to back up. The gate instead exists so the operator
// deliberately opts into the logical-only segregation model — once
// acknowledged, member subscription addresses can be allocated and
// detection begins.
//
// Address allocation must call `assertFirstRunAcknowledged()` before
// invoking the LND chain-address RPC. The acknowledgement is a single
// timestamp on `subscription_policy` (added by migration 037).

import { db } from "../db";

/** Thrown when address derivation is attempted before operator ack. */
export class FirstRunNotAcknowledgedError extends Error {
  constructor() {
    super(
      "Subscription first-run acknowledgement required. " +
      "POST /api/admin/subscription/acknowledge-first-run as the treasury operator."
    );
    this.name = "FirstRunNotAcknowledgedError";
  }
}

export function isFirstRunAcknowledged(): boolean {
  const row = db
    .prepare("SELECT first_run_acknowledged_at FROM subscription_policy WHERE id = 1")
    .get() as { first_run_acknowledged_at: number | null } | undefined;
  return row?.first_run_acknowledged_at != null;
}

export function assertFirstRunAcknowledged(): void {
  if (!isFirstRunAcknowledged()) throw new FirstRunNotAcknowledgedError();
}

/**
 * Records the operator's acknowledgement. Idempotent — re-acknowledging
 * does not overwrite the original timestamp; callers can rely on
 * `getFirstRunAcknowledgedAt()` returning the original moment.
 *
 * `first` is true only for the call that set the flag. The flag is set by a
 * conditional UPDATE (`WHERE first_run_acknowledged_at IS NULL`), so exactly
 * one call ever sees `first: true`. The route grandfathers existing members on
 * that call alone (security swarm 2026-12-21, membership-01): a repeat
 * acknowledgement grants nothing.
 */
export function acknowledgeFirstRun(): { acknowledged_at: number; first: boolean } {
  const now = Date.now();
  const set = db
    .prepare(
      `UPDATE subscription_policy SET first_run_acknowledged_at = ?, updated_at = ?
        WHERE id = 1 AND first_run_acknowledged_at IS NULL`,
    )
    .run(now, now);
  if (set.changes === 1) return { acknowledged_at: now, first: true };
  const stored = getFirstRunAcknowledgedAt();
  if (stored == null) throw new Error("subscription_policy row missing; cannot record the first-run acknowledgement");
  return { acknowledged_at: stored, first: false };
}

export function getFirstRunAcknowledgedAt(): number | null {
  const row = db
    .prepare("SELECT first_run_acknowledged_at FROM subscription_policy WHERE id = 1")
    .get() as { first_run_acknowledged_at: number | null } | undefined;
  return row?.first_run_acknowledged_at ?? null;
}
