// Swap status → history badge, shared by Top Up (RefillChannel), Cash Out
// (WithdrawBitcoin) and the treasury's swap page (SwapOperations). All read the
// same swap_requests history, and quote_created reaches each: swapService
// writes it on every quote, Loop In and Loop Out alike. A status this map
// doesn't know is humanized, never shown raw.
//
// Top Up's history threshold (styles.css, `topup-history`) was measured from
// the widest label this map can produce — a new label means re-measuring
// (docs/UI_CONVENTIONS.md).
export function statusBadge(status: string): { label: string; cls: string } {
  switch (status) {
    case "quote_created":
      return { label: "Quoted", cls: "badge-muted" };
    // The API's claim on a quote while its pre-checks run (loop-fee-ceilings).
    // Shorter than "In Progress", so the measured width above still holds.
    case "initiating":
      return { label: "Starting…", cls: "badge-amber" };
    case "initiated":
      return { label: "Processing", cls: "badge-amber" };
    case "executing":
      return { label: "In Progress", cls: "badge-amber" };
    case "confirming":
      return { label: "Confirming", cls: "badge-blue" };
    case "completed":
      return { label: "Complete", cls: "badge-green" };
    case "failed":
      return { label: "Failed", cls: "badge-red" };
    case "expired":
      return { label: "Expired", cls: "badge-muted" };
    default:
      return { label: humanize(status), cls: "badge-muted" };
  }
}

const ASKING_FOR_MS = 60 * 60_000;

/** How long a swap has been unchanged, by the node's own count: this computer's
 *  clock may run ahead of the node's, and would end a wait early. Its clock is
 *  used only for a swap just quoted or started, which comes without the count. */
export function unchangedMs(swap: { updated_at: number; unchanged_seconds?: number }, nowMs: number = Date.now()): number {
  return swap.unchanged_seconds !== undefined ? swap.unchanged_seconds * 1000 : nowMs - swap.updated_at;
}

/**
 * Is BitCorn still asking Loop whether this swap started? The call to Loop ended
 * without its answer ("outcome_unknown"), or BitCorn stopped in the middle
 * ("interrupted"); the API stores "failed" and corrects the record once Loop
 * lists the swap (app/api/src/swaps/unconfirmed.ts). For an hour the pages say so
 * and keep following it; after that they stop waiting, though the API does not.
 */
export function askingLoop(
  swap: FollowedSwap,
  nowMs: number = Date.now(),
): boolean {
  return (
    swap.status === "failed" &&
    (swap.failure_reason === "outcome_unknown" || swap.failure_reason === "interrupted") &&
    unchangedMs(swap, nowMs) < ASKING_FOR_MS
  );
}

/** loopd reports these as failed and still works on the swap (the API's
 *  lightning/loopPending.ts); the record is corrected when Loop ends it. */
const LOOP_STILL_WORKS_ON = ["FAILURE_REASON_TEMPORARY", "FAILURE_REASON_INCORRECT_AMOUNT"];

export function notFinished(status: string, failureReason: string | null): boolean {
  return status === "failed" && LOOP_STILL_WORKS_ON.includes(failureReason ?? "");
}

type FollowedSwap = { status: string; failure_reason: string | null; updated_at: number; unchanged_seconds?: number };

/** Ended, and nothing left to follow: Loop no longer works on it, and BitCorn
 *  isn't asking Loop about it. */
export function isOver(swap: FollowedSwap): boolean {
  return (
    ["completed", "failed", "expired"].includes(swap.status) &&
    !askingLoop(swap) &&
    !notFinished(swap.status, swap.failure_reason)
  );
}

/** Not over, but unchanged for a day: the member may start another. The API
 *  allows it from the same moment (swaps/running.ts). */
export function mayStartAnother(swap: FollowedSwap, nowMs: number = Date.now()): boolean {
  return !isOver(swap) && unchangedMs(swap, nowMs) >= 24 * 60 * 60_000;
}

/**
 * The member's badge for a swap (drive-mode P2, R33 finding 9): the shared
 * map's, except that a failure Loop still works on reads "Not finished", matching
 * its sentence (loopFailureCopy.ts). loopd sets FAILURE_REASON_TEMPORARY so the
 * swap is NOT abandoned, and a restart picks it up (loopout.go:398-405,
 * loopin.go:566-571); the poller still stores it as "failed" — display only.
 * A new label, so Top Up's history threshold was re-measured for it (R34):
 * styles.css X4c and phoneTables.css.test.ts hold the readings.
 *
 * A loop_failed row (loop-out-errors, 2026-12-07) reads "Unverified": the
 * LoopOut call failed, but loopd may have persisted the swap and resumed it,
 * so Bitcorn can't say it failed (loopFailureCopy.ts's "couldn't confirm").
 * 10 characters in a monospaced badge, under "Not finished"'s 12, so R34's
 * measured threshold holds without re-measuring. "outcome_unknown" reads the
 * same once the pages stop waiting; "Checking" (8) until then.
 */
export function memberSwapBadge(
  status: string,
  failureReason: string | null,
  asking = false,
): { label: string; cls: string } {
  if (asking) return { label: "Checking", cls: "badge-amber" };
  if (notFinished(status, failureReason)) {
    return { label: "Not finished", cls: "badge-amber" };
  }
  if (status === "failed" && (failureReason === "loop_failed" || failureReason === "outcome_unknown")) {
    return { label: "Unverified", cls: "badge-amber" };
  }
  return statusBadge(status);
}

// "some_new_status" → "Some new status".
function humanize(status: string): string {
  const words = (status ?? "").replace(/_/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A swap's created_at or updated_at, as these pages show it. Milliseconds: the
 *  node has written nothing else since its first swap (swaps/swapService.ts). */
export function swapTime(ms: number): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
