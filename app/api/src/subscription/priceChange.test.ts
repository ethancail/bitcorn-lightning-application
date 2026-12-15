// guards: trust
import { describe, it, expect } from "vitest";
import { priceChangePending } from "./priceChange";

describe("priceChangePending", () => {
  it("is false when current price matches the last acknowledged price", () => {
    expect(
      priceChangePending({
        applicable: true,
        autoPayEnabled: true,
        currentPriceSats: 50000,
        lastAcknowledgedPrice: 50000,
      }),
    ).toBe(false);
  });

  it("is true when current price is above the last acknowledged price", () => {
    expect(
      priceChangePending({
        applicable: true,
        autoPayEnabled: true,
        currentPriceSats: 60000,
        lastAcknowledgedPrice: 50000,
      }),
    ).toBe(true);
  });

  // Ruling M, 2026-11-05: a fall shows no banner. The acknowledge route keeps
  // the higher of stored and acknowledged (ruling C), so a banner shown for a
  // fall could never clear.
  it("is false when current price has fallen below the last acknowledged price", () => {
    expect(
      priceChangePending({
        applicable: true,
        autoPayEnabled: true,
        currentPriceSats: 40000,
        lastAcknowledgedPrice: 50000,
      }),
    ).toBe(false);
  });

  it("treats a null acknowledged price while enabled as pending", () => {
    expect(
      priceChangePending({
        applicable: true,
        autoPayEnabled: true,
        currentPriceSats: 50000,
        lastAcknowledgedPrice: null,
      }),
    ).toBe(true);
  });

  it("is false when auto-pay is disabled (opting out clears the banner)", () => {
    expect(
      priceChangePending({
        applicable: true,
        autoPayEnabled: false,
        currentPriceSats: 60000,
        lastAcknowledgedPrice: 50000,
      }),
    ).toBe(false);
  });

  it("is false when the subscription status is not applicable", () => {
    expect(
      priceChangePending({
        applicable: false,
        autoPayEnabled: true,
        currentPriceSats: 60000,
        lastAcknowledgedPrice: 50000,
      }),
    ).toBe(false);
  });
});
