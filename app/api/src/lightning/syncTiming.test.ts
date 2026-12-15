// guards: integrity
// createTickTimer wraps every step of the sync tick (sync.ts: getLndInfo,
// persistPeers, persistChannels, getLndChannels, persistNodeInfo, ...). Its
// timing output is diagnostic; what the tick's stored state depends on is that
// the wrapper is transparent: a step's throw still propagates, and its value
// comes back untouched.

import { describe, expect, it } from "vitest";
import { createTickTimer } from "./syncTiming";

describe("createTickTimer", () => {
  /** Deterministic clock: each read advances by `step`. */
  function clock(steps: number[]) {
    let i = 0;
    return () => steps[Math.min(i++, steps.length - 1)];
  }

  it("⚠ records a step that THREW, then rethrows", async () => {
    // The interesting tick is the one where a call hit its deadline. A timer
    // that only recorded successes would omit exactly that measurement.
    const t = createTickTimer(clock([0, 0, 3000, 3000]));
    await expect(
      t.time("getLndChainBalance", async () => {
        throw new Error("ETIMEDOUT: getLndChainBalance exceeded 3000ms deadline");
      }),
    ).rejects.toThrow(/ETIMEDOUT/);

    expect(t.samples()).toEqual([{ label: "getLndChainBalance", ms: 3000 }]);
  });

  it("passes the step's resolved value through untouched", async () => {
    const t = createTickTimer(clock([0, 0, 1, 1]));
    await expect(t.time("x", async () => ({ channels: [1, 2] }))).resolves.toEqual({
      channels: [1, 2],
    });
  });
});
