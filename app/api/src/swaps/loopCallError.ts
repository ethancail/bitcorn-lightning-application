// A Loop call failed at one of swapService's loop-provider call sites
// (loop-out-errors spec §3): the quote (createLoopOutQuote), execute's fresh
// quote (assertLoopOutPrechecks) and the LoopOut call (initiateSwap).
//
// RECOGNISED BY ITS TYPE, which only those call sites throw — never by its
// text (2026-09-02 taxonomy record, D1). Every other error keeps propagating
// as it did.
//
// `message` is the raw daemon text, unchanged, so everything that reads
// e.message behaves exactly as before: the admin dispatchers' responses
// (loop-out-errors R12) and the execute catch's stored failure_reason. Only
// the member Loop Out handlers map the type to a code and a sentence
// (swapRoutes.ts), and send the text to the server log (R5).

/** Which call failed: a quote (either one), or the call that starts the swap. */
export type LoopCallSite = "quote" | "loop_out" | "loop_in";

/** gRPC UNKNOWN: loopd answered, and its answer was an error (its handlers
 *  return plain errors). It gives one only before it stores the swap, so the
 *  swap did not start. A deadline (4), a lost connection (14) or an error with no
 *  status says nothing about whether loopd started it. */
const LOOPD_ANSWERED_WITH_AN_ERROR = 2;

/** Did loopd itself refuse to start the swap? */
export function loopdRefused(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === LOOPD_ANSWERED_WITH_AN_ERROR;
}

export class LoopCallError extends Error {
  readonly site: LoopCallSite;
  /** The call's gRPC status, when it had one. */
  readonly code: number | undefined;

  constructor(site: LoopCallSite, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "LoopCallError";
    this.site = site;
    this.code = (cause as { code?: number } | null)?.code;
  }
}

/** Run one loop-provider call; any throw from it becomes a LoopCallError. */
export async function loopCall<T>(site: LoopCallSite, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    throw new LoopCallError(site, err);
  }
}

/** The member's sentence for each site, under `error: "loop_failed"`, 502
 *  (loop-out-errors R9, R10, R17; the LoopOut one by the 2026-12-04 fix-up).
 *  The LoopOut one claims nothing about whether loopd started the swap (R2):
 *  loopd may have persisted it before the call failed, and resumes it. */
export const LOOP_FAILED_SENTENCE: Record<LoopCallSite, string> = {
  quote: "BitCorn couldn't get a withdrawal quote right now. Try again in a few minutes.",
  loop_out: "BitCorn couldn't confirm this withdrawal. Check Recent withdrawals before you try again.",
  loop_in: "BitCorn couldn't confirm this top-up. Check Recent Top Ups before you try again.",
};

/** When loopd gave no answer: the poller is asking it (unconfirmed.ts). */
export const LOOP_UNCONFIRMED_SENTENCE: Record<Exclude<LoopCallSite, "quote">, string> = {
  loop_out: "BitCorn couldn't confirm this withdrawal yet. It's checking with Loop. See Recent withdrawals before you try again.",
  loop_in: "BitCorn couldn't confirm this top-up yet. It's checking with Loop. See Recent Top Ups before you try again.",
};
