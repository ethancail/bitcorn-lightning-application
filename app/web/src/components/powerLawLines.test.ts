// powerlaw-dca R23: the Charts trend and tier lines are computed from the
// SERVED A and B, per UTC date, with the API's formula. The figures here are
// test figures, not the release's A and B.
import { describe, it, expect, afterEach } from "vitest";
import type { AutoBuyModel } from "../api/client";
import { fairValueOn, powerLawLabel, powerLawSeries, powerLawValues } from "./powerLawLines";

const TIERS: AutoBuyModel["tiers"] = [
  { from: 0, below: 0.5, multiplier: 3 },
  { from: 0.5, below: 0.7, multiplier: 2 },
  { from: 0.7, below: 1.4, multiplier: 1 },
  { from: 1.4, below: 2.0, multiplier: 0.5 },
  { from: 2.0, below: 3.0, multiplier: 0.25 },
  { from: 3.0, below: null, multiplier: 0 },
];

function model(a: number, b: number, tiers = TIERS): AutoBuyModel {
  return {
    model: { a, b, genesis_date: "2009-01-03", days_per_year: 365.25, spot_max_age_minutes: 15 },
    tiers,
    today: {} as AutoBuyModel["today"],
  };
}

const TZ = process.env.TZ;
afterEach(() => { process.env.TZ = TZ; });

describe("fairValueOn: A × t^B, t in whole UTC days since genesis ÷ 365.25", () => {
  it("computes from the served A and B", () => {
    // 2010-01-03 is 365 days after 2009-01-03.
    expect(fairValueOn("2010-01-03", model(2, 1).model)).toBeCloseTo(2 * (365 / 365.25), 12);
    // A later date, its whole days counted between UTC midnights.
    const days = Math.round((Date.UTC(2019, 0, 3) - Date.UTC(2009, 0, 3)) / 86_400_000);
    expect(fairValueOn("2019-01-03", model(0.5, 3).model)).toBeCloseTo(0.5 * Math.pow(days / 365.25, 3), 9);
  });

  it("NEGATIVE CONTROL — a different served A and B give a different line", () => {
    const one = fairValueOn("2026-12-02", model(0.01, 5.6).model)!;
    const two = fairValueOn("2026-12-02", model(0.02, 5.6).model)!;
    expect(two / one).toBeCloseTo(2, 12);
    expect(fairValueOn("2026-12-02", model(0.01, 5.0).model)).not.toBeCloseTo(one, 0);
  });

  it("is a UTC calendar date: the browser's time zone does not move it", () => {
    const base = fairValueOn("2026-12-02", model(0.01, 5.6).model);
    for (const tz of ["Pacific/Honolulu", "Asia/Tokyo", "America/Chicago"]) {
      process.env.TZ = tz;
      expect(fairValueOn("2026-12-02", model(0.01, 5.6).model), tz).toBe(base);
    }
  });

  it("nothing on or before genesis", () => {
    expect(fairValueOn("2009-01-03", model(1, 1).model)).toBeNull();
    expect(fairValueOn("2008-12-31", model(1, 1).model)).toBeNull();
  });
});

describe("powerLawSeries: the trend and one line per served tier boundary", () => {
  it("five boundaries and the trend, highest first, labelled in % of fair value", () => {
    const s = powerLawSeries(model(1, 1));
    expect(s.map((x) => x.key)).toEqual(["fv_300", "fv_200", "fv_140", "trend", "fv_70", "fv_50"]);
    expect(s.map((x) => x.label)).toEqual([
      "300% of fair value", "200% of fair value", "140% of fair value",
      "Fair value (power law)",
      "70% of fair value", "50% of fair value",
    ]);
    expect(s.find((x) => x.key === "trend")).toMatchObject({ ratio: 1, dashed: false, color: "var(--chart-green)" });
    expect(s.filter((x) => x.dashed)).toHaveLength(5);
  });

  it("NEGATIVE CONTROL — different served boundaries draw different lines", () => {
    const s = powerLawSeries(model(1, 1, [
      { from: 0, below: 0.6, multiplier: 4 },
      { from: 0.6, below: null, multiplier: 1 },
    ]));
    expect(s.map((x) => x.key)).toEqual(["trend", "fv_60"]);
  });

  it("no model, no lines", () => {
    expect(powerLawSeries(null)).toEqual([]);
    expect(powerLawValues("2026-12-02", null, [])).toEqual({});
  });

  it("each line's value is its multiple of the day's fair value", () => {
    const m = model(0.01, 5.6);
    const v = powerLawValues("2026-12-02", m, powerLawSeries(m));
    const fv = fairValueOn("2026-12-02", m.model)!;
    expect(v.trend).toBe(fv);
    expect(v.fv_50).toBeCloseTo(fv * 0.5, 9);
    expect(v.fv_300).toBeCloseTo(fv * 3, 9);
  });

  it("keys carry no dot (recharts reads a dot as a path) and every key has a label", () => {
    for (const s of powerLawSeries(model(1, 1))) {
      expect(s.key).not.toContain(".");
      expect(powerLawLabel(s.key)).toBe(s.label);
    }
    expect(powerLawLabel("btc")).toBeNull();
  });
});
