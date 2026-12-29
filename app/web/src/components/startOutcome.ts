// What became of a withdrawal or top-up whose Confirm gave an error (bug hunt 1,
// finding 1). The error alone can't say: a phone can lose the answer to a start
// that worked, and the next press is then refused for the quote being used, or
// for the room the running swap holds. So the node is asked about the request.

import { api, type SwapRequest } from "../api/client";
import { memberSwapErrorText } from "./actionConfirm/confirmErrors";
import { loopFailureSentence, type SwapDirection } from "./loopFailureCopy";
import { isOver } from "./swapStatus";

export type StartOutcome =
  /** It started, or another one is running: show that one. `note` says which. */
  | { follow: SwapRequest; note: string | null }
  /** Stay on the quote, with this error. */
  | { error: string };

const NOUN: Record<SwapDirection, string> = { loop_out: "withdrawal", loop_in: "top-up" };

const ASK_TIMES = 5;
const ASK_EVERY_MS = 2_000;

/** The node's running swap in this direction, or null. */
export async function runningSwap(direction: SwapDirection): Promise<SwapRequest | null> {
  const r = await api.getSwapHistory(1, direction === "loop_out" ? "withdrawals" : "top-ups", true).catch(() => null);
  return r?.swaps.find((s) => s.swap_type === direction && !isOver(s)) ?? null;
}

export async function startOutcome(
  err: unknown,
  requestId: string,
  direction: SwapDirection,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<StartOutcome> {
  const e = (err ?? {}) as { status?: number; code?: string; detail?: string };
  const own = { error: memberSwapErrorText(err, `Failed to start the ${NOUN[direction]}`) };

  if (e.code === "swap_running") {
    const running = await runningSwap(direction);
    return running ? { follow: running, note: e.detail ?? null } : own;
  }

  // No status: the answer was lost. 502 and 504 without a sentence of
  // BitCorn's: something in between answered for it.
  const unanswered = e.status === undefined || ((e.status === 502 || e.status === 504) && !e.detail);
  let hasNotStarted = false;
  for (let i = 0; i < ASK_TIMES; i++) {
    if (i > 0) await wait(ASK_EVERY_MS);
    const swap = await api.getSwap(requestId).then((d) => d.swap_request, () => null);
    hasNotStarted = swap?.status === "quote_created";
    if (swap && !hasNotStarted) {
      if (swap.status === "expired") {
        return unanswered ? { error: loopFailureSentence(swap.failure_reason ?? "Quote expired", direction) } : own;
      }
      // Loop's or the node's own words for a start that failed say more than its record.
      if (!unanswered && e.code !== "swap_not_executable" && isOver(swap)) return own;
      return { follow: swap, note: null };
    }
    if (!unanswered) return own;
  }
  // One quote starts one swap, so pressing Confirm again is safe either way.
  return {
    error: hasNotStarted
      ? `This ${NOUN[direction]} hasn't started yet. You can confirm it again. It can't start twice.`
      : `BitCorn didn't answer, so this page can't tell whether your ${NOUN[direction]} started. Confirm it again to find out. It can't start twice.`,
  };
}
