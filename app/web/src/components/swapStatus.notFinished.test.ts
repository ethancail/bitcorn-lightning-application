// guards: consent-text, logic
// catches: a swap said to be over, or another one offered, while the first is still waited on
// drive-mode P2, R33 finding 9: a temporary Loop failure is not final — loopd
// sets it so the swap is NOT abandoned, and a restart picks it up
// (loopout.go:398-405, loopin.go:566-571; looprpc/client.proto:690-693). The
// poller stores it as status "failed" (unchanged); the member's badge says
// "Not finished", matching its sentence. Display only.

import { describe, it, expect } from "vitest";
import { askingLoop, isOver, mayStartAnother, memberSwapBadge, statusBadge } from "./swapStatus";

describe("memberSwapBadge", () => {
  it("failed + FAILURE_REASON_TEMPORARY → \"Not finished\", not \"Failed\"", () => {
    const b = memberSwapBadge("failed", "FAILURE_REASON_TEMPORARY");
    expect(b.label).toBe("Not finished");
  });

  it("a swap Loop is still asked about is never called failed, for an hour; a known failure is at once", () => {
    const HOUR = 3_600_000;
    const swap = (failure_reason: string) => ({ status: "failed", failure_reason, updated_at: 0 });
    for (const reason of ["outcome_unknown", "interrupted"]) {
      expect(askingLoop(swap(reason), HOUR - 1)).toBe(true);
      expect(askingLoop(swap(reason), HOUR)).toBe(false);
      expect(memberSwapBadge("failed", reason, true)).not.toEqual(statusBadge("failed"));
    }
    expect(askingLoop(swap("FAILURE_REASON_OFFCHAIN"), 1)).toBe(false);
    expect(memberSwapBadge("failed", "outcome_unknown")).not.toEqual(statusBadge("failed"));
  });

  // Catches: a page that stops following a swap Loop still works on, and one that locks for good.
  it("a swap Loop still works on is followed, and after a day unchanged another may start", () => {
    const DAY = 86_400_000;
    const at = (status: string, failure_reason: string | null, updated_at = 0) => ({ status, failure_reason, updated_at });
    for (const s of [at("failed", "FAILURE_REASON_TEMPORARY"), at("failed", "FAILURE_REASON_INCORRECT_AMOUNT"), at("executing", null)]) {
      expect(isOver(s)).toBe(false);
      expect(mayStartAnother(s, DAY - 1)).toBe(false);
      expect(mayStartAnother(s, DAY)).toBe(true);
    }
    for (const s of [at("failed", "FAILURE_REASON_OFFCHAIN"), at("completed", null)]) expect(isOver(s)).toBe(true);
  });

  // Catches: a wait that ends early because this computer's clock runs ahead of the node's.
  it("how long a swap has been unchanged is what the node says, whatever this computer's clock says", () => {
    const yearsAhead = Date.now();
    const swap = { status: "failed", failure_reason: "outcome_unknown", updated_at: 0 };
    expect(askingLoop({ ...swap, unchanged_seconds: 59 * 60 }, yearsAhead)).toBe(true);
    expect(askingLoop({ ...swap, unchanged_seconds: 60 * 60 }, yearsAhead)).toBe(false);
    expect(mayStartAnother({ ...swap, unchanged_seconds: 59 * 60 }, yearsAhead)).toBe(false);
  });

  it("any other failure stays \"Failed\"", () => {
    for (const reason of ["FAILURE_REASON_OFFCHAIN", "interrupted", null]) {
      expect(memberSwapBadge("failed", reason)).toEqual(statusBadge("failed"));
    }
  });

  it("every other status is the shared map's", () => {
    for (const s of ["quote_created", "initiating", "executing", "confirming", "completed", "expired"]) {
      expect(memberSwapBadge(s, "FAILURE_REASON_TEMPORARY")).toEqual(statusBadge(s));
    }
  });
});
