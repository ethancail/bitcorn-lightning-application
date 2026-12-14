// guards: money
// Whether a member is shown Withdraw and Top Up as available: a direction's
// Loop alert is raised only for the direction whose terms failed, and none is
// raised when Loop is fully up. Null / non-null only; the sentences and action
// labels are copy and are not pinned here.

import { describe, it, expect } from "vitest";
import { loopAlertsFor } from "./loopAlert";
import type { LoopAvailability } from "./loopAvailability";

const UP: LoopAvailability = {
  loopDaemonRunning: true,
  loopOutAvailable: true,
  loopInAvailable: true,
  loopOutTerms: { minSats: 250_000, maxSats: 5_000_000 },
  loopInTerms: { minSats: 250_000, maxSats: 5_000_000 },
  unavailableReason: null,
};
const OUT_TERMS_FAILED: LoopAvailability = { ...UP, loopOutAvailable: false, loopOutTerms: null };
const IN_TERMS_FAILED: LoopAvailability = { ...UP, loopInAvailable: false, loopInTerms: null };

describe("the Loop alert is raised per direction", () => {
  it("Loop Out terms failed: Withdraw only", () => {
    const a = loopAlertsFor(OUT_TERMS_FAILED);
    expect(a.loop_out).not.toBeNull();
    expect(a.loop_in).toBeNull();
  });

  it("Loop In terms failed: Top Up only", () => {
    const a = loopAlertsFor(IN_TERMS_FAILED);
    expect(a.loop_out).toBeNull();
    expect(a.loop_in).not.toBeNull();
  });

  it("Loop fully up: neither", () => {
    const a = loopAlertsFor(UP);
    expect(a.loop_out).toBeNull();
    expect(a.loop_in).toBeNull();
  });
});
