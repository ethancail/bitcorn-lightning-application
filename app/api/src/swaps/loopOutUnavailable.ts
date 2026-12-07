// The member's "Loop unavailable" sentence for Withdraw (loop-out-errors R1,
// R11): loopAlertFor's loop_out copy, so the route and the page's banner say
// the same thing from one owner. Built from the daemon check the route already
// holds (lightning/loop.ts's LoopAvailability); this makes no daemon call.
//
//   daemon down → the sentence for its reason (credentials_absent, unreachable)
//   daemon up   → Loop Out terms failed, the only other way a member Loop Out
//                 route reaches loop_unavailable (swapPolicy.ts's terms fetch)

import type { LoopAvailability as DaemonStatus } from "../lightning/loop";
import type { LoopAvailability } from "../memberAdvisor/loopAvailability";
import { loopAlertFor } from "../memberAdvisor/loopAlert";

export function loopOutUnavailableSentence(daemon: DaemonStatus): string {
  const loop: LoopAvailability = {
    loopDaemonRunning: daemon.available,
    loopOutAvailable: false,
    loopInAvailable: false, // not read for loop_out
    loopOutTerms: null,
    loopInTerms: null,
    unavailableReason: daemon.available ? null : daemon.unavailableReason ?? null,
  };
  // Non-null: loopAlertFor returns null only when Loop Out is available.
  return loopAlertFor(loop, "loop_out")!.text;
}
