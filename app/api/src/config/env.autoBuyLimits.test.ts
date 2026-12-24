// guards: money
// F47, per site: each Auto-Buy limit reaches ENV through the real config
// module by the ruled rule (2026-11-17): unset or empty is the code default,
// a bad value is REJECTED (null), never a number and never the default. The
// grammar is tested once, in numberEnv.test.ts. No default number is pinned.

import { afterEach, describe, expect, it, vi } from "vitest";

const SITES = [
  ["AUTOBUY_MAX_SINGLE_BUY_USD", "autoBuyMaxSingleBuyUsd"],
  ["AUTOBUY_MAX_7D_USD", "autoBuyMax7dUsd"],
  ["AUTOBUY_MAX_30D_USD", "autoBuyMax30dUsd"],
  ["AUTOBUY_BASE_UNIT_MAX_USD", "autoBuyBaseUnitMaxUsd"],
  ["AUTOBUY_FAILURE_PAUSE_THRESHOLD", "autoBuyFailurePauseThreshold"],
] as const;

const ORIGINAL = Object.fromEntries(SITES.map(([name]) => [name, process.env[name]]));

afterEach(() => {
  for (const [name] of SITES) {
    if (ORIGINAL[name] === undefined) delete process.env[name];
    else process.env[name] = ORIGINAL[name];
  }
  vi.restoreAllMocks();
  vi.resetModules();
});

async function read(name: string, key: (typeof SITES)[number][1], value: string | undefined) {
  vi.resetModules();
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  vi.spyOn(console, "error").mockImplementation(() => {});
  return (await import("./env")).ENV[key];
}

describe.each(SITES)("%s", (name, key) => {
  it("empty → the same default as unset, a positive number", async () => {
    const unset = await read(name, key, undefined);
    expect(unset).toBeGreaterThan(0);
    expect(await read(name, key, "")).toBe(unset);
  });

  it("0 → rejected; a valid value reaches ENV", async () => {
    expect(await read(name, key, "0")).toBeNull();
    expect(await read(name, key, "123")).toBe(123);
  });
});
