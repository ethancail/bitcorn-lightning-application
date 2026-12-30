// guards: money
// Catches: a field of the plan that Enable doesn't compare, so purchases start at a
// value the screen doesn't show.

import { describe, it, expect } from "vitest";
import type { AutoBuyStatus } from "../api/client";
import { planOf, samePlan } from "./planDraft";

const config = (over: object = {}) =>
  ({ base_unit_usd: 50, frequency: "weekly", currency_preference: "usd_only", provider: "coinbase", ...over }) as unknown as NonNullable<AutoBuyStatus["config"]>;

describe("samePlan", () => {
  it("each field of the plan counts, and so does the exchange", () => {
    const shown = planOf(config());
    for (const other of [
      { base_unit_usd: 200 }, { frequency: "monthly" }, { currency_preference: "usdc_only" }, { provider: "kraken" },
    ]) expect(samePlan(shown, config(other)), JSON.stringify(other)).toBe(false);
    expect(samePlan({ ...shown, baseUnit: "" }, config()), "an empty amount").toBe(false);
  });

  it("the same amount written another way is the same plan; on Kraken the currency isn't offered and doesn't count", () => {
    expect(samePlan({ ...planOf(config()), baseUnit: "50.00" }, config())).toBe(true);
    const kraken = config({ provider: "kraken" });
    expect(samePlan({ ...planOf(kraken), currencyPref: "usdc_only" }, kraken)).toBe(true);
  });
});
