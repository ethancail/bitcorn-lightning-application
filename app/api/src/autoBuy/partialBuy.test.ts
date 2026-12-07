// guards: money
// powerlaw-dca R32 follow-up: decideFundedBuy, the rule that sizes a due buy
// from the balances (R34–R37, R45, R49, R50). Pure; no exchange, no DB.
import { describe, expect, it } from "vitest";
import { decideFundedBuy, floorToCent, neededWithFeeRoom, orderableUsd, shortUsd } from "./partialBuy";

const KRAKEN_FEE = 0.008; // the figure krakenProvider.policy carries
const base = { intendedUsd: 100, preference: "usd_only" as const, usdBalance: 0, usdcBalance: 0, feeRoom: KRAKEN_FEE, minimumUsd: 10 };

describe("decideFundedBuy", () => {
  it("P1 a balance that covers base × tier plus the fee buys exactly base × tier, never more (R45)", () => {
    expect(decideFundedBuy({ ...base, usdBalance: 100.8 })).toEqual({ kind: "full", usd: 100, currency: "USD" });
    expect(decideFundedBuy({ ...base, usdBalance: 10_000 })).toEqual({ kind: "full", usd: 100, currency: "USD" });
  });

  it("P2 a balance equal to base × tier is a partial under an on-top fee: the latent Kraken refusal (R35)", () => {
    // 100 ÷ 1.008 = 99.206…: an order for 100 would cost 100.80 and be refused.
    expect(decideFundedBuy({ ...base, usdBalance: 100 })).toEqual({ kind: "partial", usd: 99.2, currency: "USD", availableUsd: 100 });
    // A cent short of the full-buy line is a partial too.
    expect(decideFundedBuy({ ...base, usdBalance: 100.79 })).toMatchObject({ kind: "partial", usd: 99.99 });
  });

  it("P3 with no fee room, a balance equal to base × tier is a full buy", () => {
    expect(decideFundedBuy({ ...base, feeRoom: 0, usdBalance: 100 })).toEqual({ kind: "full", usd: 100, currency: "USD" });
  });

  it("P4 a partial is floored to the cent, never rounded up", () => {
    // 12.4444 ÷ 1.008 = 12.3456…: rounding would give 12.35.
    expect(decideFundedBuy({ ...base, usdBalance: 12.4444 })).toMatchObject({ kind: "partial", usd: 12.34 });
  });

  it("P5 a partial below the minimum is skipped, not rounded up to it (R32)", () => {
    expect(decideFundedBuy({ ...base, usdBalance: 5 })).toEqual({ kind: "skip", reason: "below_minimum", orderableUsd: 4.96, minimumUsd: 10 });
    // At the minimum exactly, it buys.
    expect(decideFundedBuy({ ...base, usdBalance: 10.08 })).toMatchObject({ kind: "partial", usd: 10 });
  });

  it("P6 nothing available is no order, even against a zero minimum (the > 0 check, R36)", () => {
    expect(decideFundedBuy({ ...base, usdBalance: 0, minimumUsd: 0 })).toEqual({ kind: "skip", reason: "below_minimum", orderableUsd: 0, minimumUsd: 0 });
    expect(decideFundedBuy({ ...base, usdBalance: 0.005, minimumUsd: 0 })).toMatchObject({ kind: "skip", reason: "below_minimum" });
  });

  it("P7 an unreadable minimum stops a partial (R50) but not a full buy (today's behaviour)", () => {
    expect(decideFundedBuy({ ...base, usdBalance: 50, minimumUsd: null })).toEqual({ kind: "skip", reason: "minimum_unreadable", orderableUsd: 49.6, minimumUsd: null });
    expect(decideFundedBuy({ ...base, usdBalance: 500, minimumUsd: null })).toEqual({ kind: "full", usd: 100, currency: "USD" });
  });

  it("P8 under *_preferred a partial pays from the larger allowed balance; a tie goes to the preferred (R37)", () => {
    expect(decideFundedBuy({ ...base, preference: "usd_preferred", usdBalance: 40, usdcBalance: 60 })).toMatchObject({ kind: "partial", currency: "USDC", availableUsd: 60 });
    expect(decideFundedBuy({ ...base, preference: "usdc_preferred", usdBalance: 60, usdcBalance: 40 })).toMatchObject({ kind: "partial", currency: "USD", availableUsd: 60 });
    expect(decideFundedBuy({ ...base, preference: "usd_preferred", usdBalance: 50, usdcBalance: 50 })).toMatchObject({ currency: "USD" });
    expect(decideFundedBuy({ ...base, preference: "usdc_preferred", usdBalance: 50, usdcBalance: 50 })).toMatchObject({ currency: "USDC" });
  });

  it("P9 a single-currency preference never spends the other balance", () => {
    expect(decideFundedBuy({ ...base, preference: "usd_only", usdBalance: 50, usdcBalance: 10_000 })).toMatchObject({ kind: "partial", currency: "USD", availableUsd: 50 });
    expect(decideFundedBuy({ ...base, preference: "usdc_only", usdBalance: 10_000, usdcBalance: 0 })).toMatchObject({ kind: "skip" });
  });

  it("P10 a full buy keeps the existing currency order, weighed after the fee room", () => {
    expect(decideFundedBuy({ ...base, preference: "usd_preferred", usdBalance: 200, usdcBalance: 200 })).toEqual({ kind: "full", usd: 100, currency: "USD" });
    // USD covers base × tier but not the fee; USDC covers both: full, in USDC.
    expect(decideFundedBuy({ ...base, preference: "usd_preferred", usdBalance: 100, usdcBalance: 200 })).toEqual({ kind: "full", usd: 100, currency: "USDC" });
  });
});

describe("the cent arithmetic", () => {
  it("C1 floorToCent absorbs float dust and floors everything else", () => {
    expect(orderableUsd(100.8, 0.008)).toBe(100); // 100.8 ÷ 1.008 is 99.99999999999999 in binary
    expect(floorToCent(1.239)).toBe(1.23);
    expect(floorToCent(-5)).toBe(0);
    expect(floorToCent(Number.NaN)).toBe(0);
  });

  it("C3 neededWithFeeRoom rounds UP, and what it names is always enough (R53)", () => {
    expect(neededWithFeeRoom(200, 0.008)).toBe(201.6);
    expect(neededWithFeeRoom(200, 0.012)).toBe(202.4);
    expect(neededWithFeeRoom(33.33, 0.012)).toBe(33.73); // 33.72996 → up, not to the nearest
    for (const [usd, fee] of [[200, 0.008], [33.33, 0.012], [0.01, 0.012], [999.99, 0.008]]) {
      expect(orderableUsd(neededWithFeeRoom(usd, fee), fee)).toBeGreaterThanOrEqual(usd);
    }
  });

  it("C2 shortUsd is Y − X to the cent (R45)", () => {
    expect(shortUsd(100, 99.2)).toBe(0.8);
    expect(shortUsd(300, 123.45)).toBe(176.55);
  });
});
