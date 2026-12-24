// guards: money
// Each scheduler takes its interval from ENV, so a malformed value reaches
// setInterval as that scheduler's default, never as a 1 ms delay. Node sets
// any delay outside [1, 2147483647], NaN included, to 1 ms, and overlapping
// ticks can act twice on money (Ethan's A5 ruling 2, 2026-12-14). Before
// code-audit-2's fix, "abc" made each of these a 1 ms hot loop. The parser's
// grammar and range are numberEnv.test.ts's and env.loopMoney.test.ts's; this
// pins only that each scheduler reads the guarded value.

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, afterEach, describe, expect, it, vi, type MockInstance } from "vitest";

const TMP_DB = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-timers-env-"));
process.env.DB_DIR = TMP_DB;
afterAll(() => fs.rmSync(TMP_DB, { recursive: true, force: true }));

type Scheduler = {
  env: string;
  def: number;
  /** Starts the scheduler from a fresh module graph; returns its stop, if any. */
  start: () => Promise<(() => void) | undefined>;
};

let intervalSpy: MockInstance<typeof setInterval> | null = null;

/** Run start() under fake timers, so no tick ever fires, recording setInterval. */
function startTimed(start: () => void, stop?: () => void) {
  vi.useFakeTimers();
  intervalSpy = vi.spyOn(globalThis, "setInterval");
  start();
  return stop;
}

const SCHEDULERS: Scheduler[] = [
  {
    env: "REBALANCE_SCHEDULER_INTERVAL_MS",
    def: 60_000,
    start: async () => {
      process.env.REBALANCE_SCHEDULER_ENABLED = "true";
      const m = await import("../lightning/rebalance-scheduler");
      return startTimed(() => m.startRebalanceScheduler());
    },
  },
  {
    env: "AUTOPAY_POLL_INTERVAL_MS",
    def: 60_000,
    start: async () => {
      const m = await import("../subscription/autoPayScheduler");
      return startTimed(() => m.startAutoPayScheduler(), m.stopAutoPayScheduler);
    },
  },
  {
    env: "SUBSCRIPTION_TIER3_INTERVAL_MS",
    def: 300_000,
    start: async () => {
      const m = await import("../subscription/tier3Scheduler");
      return startTimed(() => m.startTier3Scheduler(), m.stopTier3Scheduler);
    },
  },
];

afterEach(() => {
  for (const s of SCHEDULERS) delete process.env[s.env];
  delete process.env.REBALANCE_SCHEDULER_ENABLED;
  vi.clearAllTimers();
  vi.useRealTimers();
  intervalSpy = null;
  vi.restoreAllMocks();
});

describe("a malformed scheduler interval reaches setInterval as the default", () => {
  it.each(SCHEDULERS.map((s) => [s.env, s] as const))('%s="abc" → the default, not 1 ms', async (_name, s) => {
    vi.resetModules();
    process.env[s.env] = "abc";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const stop = await s.start();
    stop?.();
    expect(intervalSpy!).toHaveBeenCalledTimes(1);
    expect(intervalSpy!.mock.calls[0][1]).toBe(s.def);
  });
});
