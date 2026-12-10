// guards: consent-text
// The auto-pay history's labels for the pay-from-node and treasury-price-trust
// guard types, pinned as literals: each says what auto-pay did with the
// member's money (G3 ruling R6, 2026-11-06). The history renders
// autoPayLabel(alert.type), so these are the words a member reads there, never
// the raw type name.

import { describe, expect, it } from "vitest";
import { autoPayLabel } from "./AutoPaySection";

describe("autoPayLabel, pay-from-node guard types", () => {
  it("settlement overdue: the history says the payment is held", () => {
    expect(autoPayLabel("AUTOPAY_SETTLEMENT_OVERDUE")).toBe("Held: earlier payment not credited");
  });

  it("price not acknowledged: unchanged", () => {
    expect(autoPayLabel("AUTOPAY_PRICE_NOT_ACKNOWLEDGED")).toBe("Price not accepted");
  });

  // Merged from AutoPaySection.history.test.tsx (app-test-cull W2).
  it("status unverified: auto-pay paused, the price not confirmed as BitCorn's", () => {
    expect(autoPayLabel("AUTOPAY_STATUS_UNVERIFIED")).toBe("Auto-pay paused: couldn't confirm the price came from BitCorn");
  });

  it("pay target refused: auto-pay paused, the payment held", () => {
    expect(autoPayLabel("AUTOPAY_PAY_TARGET_REFUSED")).toBe("Auto-pay paused: payment held for safety");
  });
});
