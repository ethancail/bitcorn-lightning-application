// guards: money, integrity
import { describe, it, expect } from "vitest";
import {
  attributePayment,
  computeNewPaidThrough,
  pricesForPayment,
  type SubscriptionPolicySnapshot,
} from "./paymentMath";

// Coverage for the subscription detector's *decision* logic, per the
// 2026-06-11 detector discrimination audit. paymentMath holds the pure
// half of the detector (attribution amount-floor + pro-rata extension,
// and the paid_through stacking rule); detector.test.ts covers the
// orchestration guards around it.
//
// Canonical policy (migration 036 defaults): 50,000 sats / 30 days /
// 95% underpay tolerance.
const POLICY: SubscriptionPolicySnapshot = {
  price_sats: 50_000,
  period_days: 30,
  underpay_tolerance_pct: 95,
};

const MS_PER_DAY = 24 * 60 * 60 * 1000;

describe("attributePayment — amount → credit vs pending (audit §3)", () => {
  it("case 1: exact price (50,000) credits a full 30-day period", () => {
    expect(attributePayment(50_000, POLICY)).toEqual({
      kind: "credit",
      period_extension_days: 30,
    });
  });

  it("case 2: underpayment below 95% tolerance (47,499) → pending bucket, not credited", () => {
    // tolerance floor is 47,500 sats (95% of 50,000); 47,499 is one sat under
    expect(attributePayment(47_499, POLICY).kind).toBe("pending_attribution");
  });

  it("case 3: exactly at tolerance (47,500 = 95%) credits 28 days (floor of 28.5)", () => {
    expect(attributePayment(47_500, POLICY)).toEqual({
      kind: "credit",
      period_extension_days: 28,
    });
  });

  it("case 4: overpayment (100,000 = 2×) credits 60 days, no cap", () => {
    expect(attributePayment(100_000, POLICY)).toEqual({
      kind: "credit",
      period_extension_days: 60,
    });
  });

  it("credits floor partial periods (75,000 = 1.5× → 45 days)", () => {
    expect(attributePayment(75_000, POLICY)).toEqual({
      kind: "credit",
      period_extension_days: 45,
    });
  });

  // Case 11 — DEFENSIVE GUARD, not a live scenario. LND never emits a
  // UTXO with a zero or negative value, so the detector never feeds such
  // an amount to attributePayment in practice. This test documents that
  // the guard exists and diverts to the pending bucket rather than
  // crediting nonsense, so a future edit can't silently weaken it.
  it("case 11 (defensive guard): zero / negative / non-finite amount → pending, never credit", () => {
    for (const bad of [0, -1, -50_000, NaN, Infinity, -Infinity]) {
      const out = attributePayment(bad, POLICY);
      expect(out.kind).toBe("pending_attribution");
    }
  });

  it("tolerance scales with policy (a 0% tolerance credits any positive amount)", () => {
    const lenient: SubscriptionPolicySnapshot = { ...POLICY, underpay_tolerance_pct: 0 };
    expect(attributePayment(1, lenient).kind).toBe("credit");
  });
});

// Catches: a payment at the old price set aside after a raise, or one let in at a
// price nobody can show was in force.
describe("pricesForPayment — which prices count, and what the amount buys", () => {
  const H = 60 * 60 * 1000;
  const START = 1_800_000_000_000; // the record begins
  const R = START + 100 * H; // the first raise
  /** Days bought by `sats` confirmed at `at`, or "set aside". The price now is the last one on record unless given. */
  const buys = (sats: number, at: number, history: Array<[number, number]>, now = history[history.length - 1]?.[0] ?? 60_000) => {
    const out = attributePayment(
      sats,
      { ...POLICY, price_sats: now },
      pricesForPayment(at, now, history.map(([price_sats, changed_at]) => ({ price_sats, changed_at }))),
    );
    return out.kind === "credit" ? out.period_extension_days : "set aside";
  };
  const RAISED: Array<[number, number]> = [[50_000, START], [60_000, R]];
  const TWICE: Array<[number, number]> = [...RAISED, [70_000, R + 24 * H]];

  it("raised once: the old price counts for 48 hours, by the block's time; the new price buys no extra days", () => {
    expect(buys(50_000, R - H, RAISED)).toBe(30); // confirmed before, noticed after
    expect(buys(50_000, R + 47 * H, RAISED)).toBe(30);
    expect(buys(50_000, R + 49 * H, RAISED)).toBe("set aside");
    expect(buys(60_000, R + H, RAISED)).toBe(30);
    expect(buys(40_000, R + H, RAISED)).toBe("set aside");
  });

  // Catches: the exact old price measured at 95% of a slightly higher one, 28 days for a full payment.
  it("a small raise: a price met in full comes before one met at 95%, and only while the old price counts", () => {
    const SMALL: Array<[number, number]> = [[50_000, START], [52_000, R]];
    expect(buys(50_000, R + 47 * H, SMALL)).toBe(30);
    expect(buys(52_000, R + H, SMALL)).toBe(30);
    // Nothing met in full: the new price at 95%, and no more days than that.
    expect(buys(49_500, R + H, SMALL)).toBe(28);
    expect(buys(50_000, R + 49 * H, SMALL)).toBe(28);
  });

  it("raised twice: each old price has its own 48 hours", () => {
    expect(buys(50_000, R + 36 * H, TWICE)).toBe(30);
    expect(buys(50_000, R + 60 * H, TWICE)).toBe("set aside");
    expect(buys(60_000, R + 60 * H, TWICE)).toBe(30);
  });

  it("lowered: either amount counts, as before", () => {
    const LOWERED: Array<[number, number]> = [[60_000, START], [50_000, R]];
    expect(buys(50_000, R + H, LOWERED)).toBe(30);
    expect(buys(60_000, R + H, LOWERED)).toBe(36);
  });

  it("a slip corrected within the hour never counts, and doesn't end the old price's 48 hours", () => {
    const SLIP: Array<[number, number]> = [[50_000, START], [1, R], [60_000, R + H / 2]];
    expect(buys(1_000, R + H / 4, SLIP)).toBe("set aside");
    expect(buys(1_000, R + H, SLIP)).toBe("set aside");
    expect(buys(50_000, R + H / 4, SLIP)).toBe(30);
  });

  it("nothing on record means today's price alone: before the record, no record, or one that doesn't end in today's price", () => {
    expect(buys(50_000, START - H, RAISED)).toBe("set aside");
    expect(buys(50_000, R + H, [])).toBe("set aside");
    expect(buys(50_000, R + H, [[50_000, START]], 60_000)).toBe("set aside");
    expect(buys(60_000, R + H, [[50_000, START]], 60_000)).toBe(30);
  });

  it("a raise within an hour of the update still leaves the old price its 48 hours", () => {
    expect(buys(50_000, START + 2 * H, [[50_000, START], [60_000, START + H / 2]])).toBe(30);
  });
});

describe("computeNewPaidThrough — stacking rule (audit §3 case 6)", () => {
  // Use fixed timestamps (no Date.now()): the function takes nowMs explicitly.
  const NOW = 1_800_000_000_000;

  it("case 6a: early payment (current paid_through in the FUTURE) stacks from current", () => {
    const future = NOW + 10 * MS_PER_DAY;
    // 30-day extension should append to the existing future date, not reset to now.
    expect(computeNewPaidThrough(future, 30, NOW)).toBe(future + 30 * MS_PER_DAY);
  });

  it("case 6b: late payment (current paid_through in the PAST) resets from now", () => {
    const past = NOW - 10 * MS_PER_DAY;
    expect(computeNewPaidThrough(past, 30, NOW)).toBe(NOW + 30 * MS_PER_DAY);
  });

  it("boundary: now exactly equal to current paid_through stacks from current", () => {
    expect(computeNewPaidThrough(NOW, 30, NOW)).toBe(NOW + 30 * MS_PER_DAY);
  });

  it("case 5 (math): two sequential credits to a paid-up member stack cumulatively", () => {
    // First payment while lapsed (past) resets from now → +30d.
    const afterFirst = computeNewPaidThrough(NOW - MS_PER_DAY, 30, NOW);
    expect(afterFirst).toBe(NOW + 30 * MS_PER_DAY);
    // Second payment shortly after, now within the paid window → stacks → +60d total.
    const afterSecond = computeNewPaidThrough(afterFirst, 30, NOW + MS_PER_DAY);
    expect(afterSecond).toBe(afterFirst + 30 * MS_PER_DAY);
    expect(afterSecond).toBe(NOW + 60 * MS_PER_DAY);
  });
});
