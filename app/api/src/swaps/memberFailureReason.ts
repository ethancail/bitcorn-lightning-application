// What a MEMBER node's swap history and swap detail say about a failed Loop
// Out (loop-out-errors R8, narrowed by R20 and R22, widened by R21 and ruling
// (b)). A loop-out row's failure_reason, and every event value that can carry
// daemon text, pass through unchanged only when the value is in
// KNOWN_FAILURE_REASONS; any other value is sent as "loop_failed". The raw
// value stays in the database and the server log. Treasury nodes, and Loop In
// rows (R4), get the stored values unchanged.
//
// AN ENUMERATED SET, NEVER A PATTERN (2026-09-02 taxonomy record, D1). An
// unknown value fails closed into the code, so daemon text nobody has seen
// yet cannot reach a member.
//
// ─── THE SET: every writer of swap_requests.failure_reason ─────────────────
//
//   swapPoller.ts, pollSwapStatuses — loopd's FailureReason enum name, read
//     as a string by lightning/loop.ts's listLoopSwaps (enums: String; NONE
//     and any value the vendored proto lacks are dropped to null) — or, when
//     loopd gives none, `Loop state: ${state}`. That branch runs only when
//     normalizeLoopState(state) is "failed", which is state "FAILED" alone, so
//     "Loop state: FAILED" is the one value it can write (ruling (a)).
//   swapPoller.ts, cleanupExpiredQuotes — "Quote expired".
//   swapPoller.ts, sweepInterruptedInitiations — "interrupted".
//   swapService.ts, initiateSwap's pre-initiation catch — the code of a
//     terminal refusal (TERMINAL_REFUSALS).
//   swapService.ts, initiateSwap's initiation catch — "outcome_unknown" when
//     loopd gave no answer; else err.message, loopd's text, NOT in the set: it
//     becomes loop_failed.
//
// ─── THE EVENTS THAT CAN CARRY DAEMON TEXT (ruling (b)) ────────────────────
//
//   initiation_failed.error         — the initiation catch's err.message:
//                                     known value or loop_failed
//   status_changed.failure_reason   — updateSwapStatus, beside the column:
//                                     known value or loop_failed
//   swap_initiated.server_message   — the Loop server's message, via loopd,
//                                     on a swap that STARTED: omitted, since
//                                     loop_failed would misstate it (the
//                                     2026-12-04 fix-up)
//
// Every other event payload holds Bitcorn's own codes, amounts, pubkeys or
// loopd's SwapState enum name.

import type { SwapRequest } from "./swapService";

export const LOOP_FAILED = "loop_failed";

export const KNOWN_FAILURE_REASONS: ReadonlySet<string> = new Set([
  // loopd's FailureReason (proto/looprpc/client.proto), without NONE
  "FAILURE_REASON_OFFCHAIN",
  "FAILURE_REASON_TIMEOUT",
  "FAILURE_REASON_SWEEP_TIMEOUT",
  "FAILURE_REASON_INSUFFICIENT_VALUE",
  "FAILURE_REASON_TEMPORARY",
  "FAILURE_REASON_INCORRECT_AMOUNT",
  "FAILURE_REASON_ABANDONED",
  "FAILURE_REASON_INSUFFICIENT_CONFIRMED_BALANCE",
  "FAILURE_REASON_INCORRECT_HTLC_AMT_SWEPT",
  // Bitcorn's own
  "Loop state: FAILED",
  "Quote expired",
  "interrupted",
  "outcome_unknown",
  "requote_required",
  "fee_rate_over_quote",
  "miner_fee_unknown",
]);

/** Fields sent as a known value or loop_failed. */
const DAEMON_TEXT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  initiation_failed: ["error"],
  status_changed: ["failure_reason"],
};

/** Fields a member node does not send at all. */
const OMITTED_FIELDS: Readonly<Record<string, readonly string[]>> = {
  swap_initiated: ["server_message"],
};

/** A known value, or nothing to say, as is; anything else, loop_failed. */
function forMember(value: string | null): string | null {
  if (value == null || value === "") return value;
  return KNOWN_FAILURE_REASONS.has(value) ? value : LOOP_FAILED;
}

/** A swap request as a member node sends it. */
export function memberSwapRequest(swap: SwapRequest): SwapRequest {
  if (swap.swap_type !== "loop_out") return swap;
  return { ...swap, failure_reason: forMember(swap.failure_reason) };
}

/** A swap's events as a member node sends them. */
export function memberSwapEvents<E extends { event_type: string; event_json: string }>(
  swap: SwapRequest,
  events: E[]
): E[] {
  if (swap.swap_type !== "loop_out") return events;
  return events.map((e) => {
    const mapped = DAEMON_TEXT_FIELDS[e.event_type];
    const omitted = OMITTED_FIELDS[e.event_type];
    if (!mapped && !omitted) return e;
    const data = JSON.parse(e.event_json) as Record<string, unknown>;
    for (const f of mapped ?? []) {
      const v = data[f];
      if (typeof v === "string") data[f] = forMember(v);
    }
    for (const f of omitted ?? []) delete data[f];
    return { ...e, event_json: JSON.stringify(data) };
  });
}
