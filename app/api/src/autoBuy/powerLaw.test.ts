// guards: money
// powerlaw-dca spec §2 and §9 item 1: Cael's five vectors, the check value
// and the five tier boundaries, each asserted exactly.
//
// Negative controls (run by hand, each restored): B → 5.633 and A → 0.0125
// turn the 2021-11-08 vector red (ratio crosses 3.0); genesis → 2009-01-04
// turns the check value red; local-date arithmetic turns the UTC test red;
// any `<` → `<=` in the tier walk turns the boundary test red.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  POWER_LAW_A,
  POWER_LAW_B,
  SPOT_MAX_AGE_MS,
  TIERS,
  daysSinceGenesis,
  decide,
  fairValueUsd,
  tierForRatio,
  usableSpotUsd,
} from "./powerLaw";

const at = (isoDate: string, time = "12:00:00") => Date.parse(`${isoDate}T${time}Z`);

describe("power-law constants (pinned per release, R2)", () => {
  it("A and B are Cael's 2026 pair", () => {
    expect(POWER_LAW_A).toBe(0.012756);
    expect(POWER_LAW_B).toBe(5.6413);
  });

  it("the tier table is the fixed one (Q4)", () => {
    expect(TIERS.map((t) => [t.from, t.below, t.multiplier])).toEqual([
      [0, 0.5, 3],
      [0.5, 0.7, 2],
      [0.7, 1.4, 1],
      [1.4, 2.0, 0.5],
      [2.0, 3.0, 0.25],
      [3.0, null, 0],
    ]);
  });
});

describe("Cael's five vectors (spec §2)", () => {
  const vectors: Array<[string, number, number]> = [
    ["2026-12-01", 59_423.99, 3],
    ["2026-10-09", 82_542.26, 2],
    ["2025-10-06", 124_824.0, 1],
    ["2021-11-08", 67_542.0, 0.25],
    ["2022-11-21", 15_778.0, 3],
  ];
  for (const [date, spot, mult] of vectors) {
    it(`${date} at $${spot} → ${mult}`, () => {
      expect(decide(spot, at(date)).multiplier).toBe(mult);
    });
  }

  it("2021-11-08 sits just under 3.0 (the sensitive control for A and B)", () => {
    const r = decide(67_542.0, at("2021-11-08")).ratio;
    expect(r).toBeGreaterThan(2.9);
    expect(r).toBeLessThan(3.0);
  });
});

describe("the check value (spec §2)", () => {
  it("2026-12-01: fair value $149,475 to the dollar, ratio 0.398 at $59,423.99", () => {
    const d = decide(59_423.99, at("2026-12-01"));
    expect(Math.round(d.fair_value_usd)).toBe(149_475);
    expect(Math.round(d.ratio * 1000) / 1000).toBe(0.398);
    expect(d.model_a).toBe(POWER_LAW_A);
    expect(d.model_b).toBe(POWER_LAW_B);
    expect(d.decision_price_usd).toBe(59_423.99);
  });

  it("counts whole UTC calendar days from 2009-01-03", () => {
    expect(daysSinceGenesis(at("2009-01-03", "00:00:00"))).toBe(0);
    expect(daysSinceGenesis(at("2009-01-03", "23:59:59"))).toBe(0);
    expect(daysSinceGenesis(at("2009-01-04", "00:00:00"))).toBe(1);
    expect(daysSinceGenesis(at("2026-12-01"))).toBe(6541);
  });
});

describe("the UTC date, not the node's local date (Cael, 2026-12-01)", () => {
  const savedTz = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = "America/Chicago";
  });
  afterAll(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });

  it("05:30 UTC on 2 Dec (23:30 on 1 Dec in UTC−6) uses 2 Dec", () => {
    expect(new Date(at("2026-12-02", "05:30:00")).getDate()).toBe(1); // precondition: local date differs
    expect(fairValueUsd(at("2026-12-02", "05:30:00"))).toBe(fairValueUsd(at("2026-12-02", "18:00:00")));
    expect(fairValueUsd(at("2026-12-02", "05:30:00"))).not.toBe(fairValueUsd(at("2026-12-01")));
  });
});

describe("tier boundaries: each lower bound is inclusive (spec §2)", () => {
  it.each([
    [0.4999, 3],
    [0.5, 2],
    [0.6999, 2],
    [0.7, 1],
    [1.3999, 1],
    [1.4, 0.5],
    [1.9999, 0.5],
    [2.0, 0.25],
    [2.9999, 0.25],
    [3.0, 0],
    [10, 0],
    [0, 3],
  ])("ratio %s → %s", (ratio, mult) => {
    expect(tierForRatio(ratio)).toBe(mult);
  });
});

describe("usableSpotUsd: fetched at most 15 minutes before the decision (R6)", () => {
  it("accepts 14:59 and exactly 15:00", () => {
    expect(usableSpotUsd({ usd: 90_000, age_ms: 14 * 60_000 + 59_000 })).toBe(90_000);
    expect(usableSpotUsd({ usd: 90_000, age_ms: SPOT_MAX_AGE_MS })).toBe(90_000);
  });

  it("refuses 15:00.001, a price the cache still calls stale rather than none", () => {
    expect(usableSpotUsd({ usd: 90_000, age_ms: SPOT_MAX_AGE_MS + 1 })).toBeNull();
  });

  it("is not the cache's own 10-minute 'fresh': 12 minutes is usable", () => {
    expect(usableSpotUsd({ usd: 90_000, age_ms: 12 * 60_000 })).toBe(90_000);
  });

  it("refuses no rate, no age, zero and non-finite prices", () => {
    expect(usableSpotUsd({ usd: null, age_ms: 1000 })).toBeNull();
    expect(usableSpotUsd({ usd: 90_000, age_ms: null })).toBeNull();
    expect(usableSpotUsd({ usd: 0, age_ms: 1000 })).toBeNull();
    expect(usableSpotUsd({ usd: Number.NaN, age_ms: 1000 })).toBeNull();
  });
});
