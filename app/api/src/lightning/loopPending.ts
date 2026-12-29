/** loopd reports these as FAILED but still holds the swap as pending: it
 *  resumes it (loopdb/swapstate.go, SwapState.IsPending, at v0.33). */
export const FAILED_BUT_PENDING = ["FAILURE_REASON_TEMPORARY", "FAILURE_REASON_INCORRECT_AMOUNT"];
