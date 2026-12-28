// Subscription auto-pay trigger — pure decision logic.
//
// Implements specs/2026-06-12-subscription-auto-pay-implementation.md §3 plus
// the Gate-1 settlement-cooldown addition (the re-fire / double-send guard).
//
// The scheduler does the I/O (fetch status, read profile + alerts) and reduces
// the result to this narrowed input; this function is a deterministic, DB-free
// state machine over it (A1 posture, §9). It is LEVEL-triggered: condition is
// "observed IN a recoverable-lapsed tier", not "transitioned to one", so a node
// that booted already lapsed still fires.
//
// Returns one of:
//   - "fire"  — attempt the auto-pay now.
//   - "skip"  — nothing to do (not applicable / not enabled / tier needs no
//               action). The browser banners still surface the state.
//   - "defer" — would fire, but a guard holds it: a send is in flight, a recent
//               success is still settling, or a failure is cooling down.
//               Re-evaluated on the next tick, all within the grace runway.

import { SEND_FAILURE_TYPES, type AutoPayActiveAlertRow, type AutoPayAlertType } from "./autoPayAlerts";

/** The tier values the trigger reasons over. `null` = status not applicable. */
export type AutoPayTier =
  | "prepay"
  | "current"
  | "worker_lapsed"
  | "routing_lapsed"
  | "close_due"
  | null;

/** The recoverable-lapsed set auto-pay fires on (Gate-1 recommendation A,
 *  operator-confirmed): all three are recoverable by one single-cycle pay. */
export const RECOVERABLE_LAPSED: ReadonlySet<string> = new Set<string>([
  "worker_lapsed",
  "routing_lapsed",
  "close_due",
]);

export interface ShouldAutoPayInput {
  /** current_tier when status.applicable, else null. */
  tier: AutoPayTier;
  /** member_profile.auto_pay_enabled. */
  autoPayEnabled: boolean;
  /** payFromNode.isSendInFlight() at evaluation time. */
  sendInFlight: boolean;
  /** This member's auto-pay alerts (active + recent), for cooldown/backoff. */
  activeAlerts: AutoPayActiveAlertRow[];
  /** Current time, epoch SECONDS (matches alert updated_at units). */
  nowSec: number;
  /** Don't re-fire within this many seconds of a recorded success (§ Gate-1). */
  settlementCooldownSec: number;
  /** Don't re-attempt within this many seconds of the last failure. */
  failureBackoffSec: number;
  /** From this consecutive_count on, wait dailyRetrySec instead. */
  failurePauseThreshold: number;
  dailyRetrySec: number;
  /** The wallet now has enough, after a try that failed for want of bitcoin:
   *  that failure no longer holds the next try (autoPayScheduler.ts). */
  walletHasEnough: boolean;
}

export type AutoPayDecision = "fire" | "skip" | "defer";

/** A send-failure alert: the only kind that feeds the wait between tries. The
 *  two guard alerts (settlement overdue, price not acknowledged) are
 *  warning-severity too, but they report a hold the marker or the price
 *  ceiling already enforces; letting them feed the wait would keep auto-pay
 *  held after their cause cleared (pay-from-node spec §4.3, ruled 2026-11-05). */
function isSendFailure(type: string): boolean {
  return SEND_FAILURE_TYPES.includes(type as AutoPayAlertType);
}

export function shouldAutoPay(input: ShouldAutoPayInput): AutoPayDecision {
  // ── Skip conditions (genuinely nothing to do) ──
  if (!input.autoPayEnabled) return "skip";
  if (input.tier == null || !RECOVERABLE_LAPSED.has(input.tier)) return "skip";

  // ── Defer conditions (would fire, but a guard holds) ──
  if (input.sendInFlight) return "defer";

  // Settlement cooldown: a recent successful pay is still awaiting on-chain
  // confirmation + treasury crediting (detector requires conf >= 1). This is
  // no longer the double-send guard: the durable settlement marker, checked
  // inside executePayFromNode under the send lock, is (pay-from-node D2), and
  // it holds regardless of any alert's state. This cooldown is kept as an
  // extra deferral. It reuses the SUCCEEDED row's updated_at (no extra
  // column), so dismissing that alert ends the cooldown but not the guard.
  const recentSuccess = input.activeAlerts.some(
    (a) =>
      a.type === "AUTOPAY_SUCCEEDED" &&
      a.status === "active" &&
      input.nowSec - a.updated_at < input.settlementCooldownSec,
  );
  if (recentSuccess) return "defer";

  // The wait after a failure, from the send-failure row's own consecutive_count
  // and updated_at (§5): the backoff at first, a day from the threshold on. It
  // never gives up (Ethan, 2026-12-28; the 2026-06-12 spec stopped for good).
  const holding = input.activeAlerts.filter((a) => failureHolds(a, input));
  if (holding.some((a) => a.type !== "AUTOPAY_INSUFFICIENT_FUNDS")) return "defer";
  if (holding.length > 0 && !input.walletHasEnough) return "defer";

  return "fire";
}

/** Is this alert a send failure whose wait has not passed yet? */
export function failureHolds(
  a: AutoPayActiveAlertRow,
  input: Pick<ShouldAutoPayInput, "nowSec" | "failureBackoffSec" | "failurePauseThreshold" | "dailyRetrySec">,
): boolean {
  if (a.status !== "active" || !isSendFailure(a.type)) return false;
  const waitSec = a.consecutive_count >= input.failurePauseThreshold ? input.dailyRetrySec : input.failureBackoffSec;
  return input.nowSec - a.updated_at < waitSec;
}
