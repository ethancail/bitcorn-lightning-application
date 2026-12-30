// guards: integrity, money
import { describe, it, expect } from "vitest";
import {
  classifyAutoPayError,
  SEND_FAILURE_TYPES,
  priceCauseKey,
  overdueCauseKey,
  currentPriceCauseKey,
  type AutoPayAlertType,
} from "./autoPayAlerts";

describe("classifyAutoPayError", () => {
  it("maps the four send-phase errors to their alert types", () => {
    expect(classifyAutoPayError("insufficient_funds")).toBe("AUTOPAY_INSUFFICIENT_FUNDS");
    expect(classifyAutoPayError("lnd_unavailable")).toBe("AUTOPAY_LND_UNAVAILABLE");
    expect(classifyAutoPayError("send_failed")).toBe("AUTOPAY_PAYMENT_FAILED");
    expect(classifyAutoPayError("fee_estimate_failed")).toBe("AUTOPAY_FEE_ESTIMATE_FAILED");
  });

  it("returns null (silent defer) for status_unavailable and payment_in_flight", () => {
    expect(classifyAutoPayError("status_unavailable")).toBeNull();
    expect(classifyAutoPayError("payment_in_flight")).toBeNull();
  });

  // pay-from-node, ruled 2026-11-05.
  it("settlement_pending is a silent defer; settlement_overdue alerts", () => {
    expect(classifyAutoPayError("settlement_pending")).toBeNull();
    expect(classifyAutoPayError("settlement_overdue")).toBe("AUTOPAY_SETTLEMENT_OVERDUE");
  });

  it("both price-ceiling refusals map to AUTOPAY_PRICE_NOT_ACKNOWLEDGED (context.reason tells them apart)", () => {
    expect(classifyAutoPayError("price_above_acknowledged")).toBe("AUTOPAY_PRICE_NOT_ACKNOWLEDGED");
    expect(classifyAutoPayError("price_unacknowledged")).toBe("AUTOPAY_PRICE_NOT_ACKNOWLEDGED");
  });

  it("the manual-only refusals raise nothing on the auto path", () => {
    expect(classifyAutoPayError("pay_target_changed")).toBeNull();
    expect(classifyAutoPayError("repeat_unacknowledged")).toBeNull();
  });
});

describe("the guard alerts' causes (pay-from-node §4.3, ruled 2026-11-05)", () => {
  it("the price cause key is (reason, current price, acknowledged price)", () => {
    expect(priceCauseKey("price_above_acknowledged", 60_000, 50_000)).toBe("price_above_acknowledged|60000|50000");
    expect(priceCauseKey("no_acknowledged_price", 60_000, null)).toBe("no_acknowledged_price|60000|null");
    expect(overdueCauseKey(7)).toBe("marker:7");
  });

  it("the live price cause: none at or below the acknowledged price", () => {
    expect(currentPriceCauseKey(50_000, 50_000)).toBeNull();
    expect(currentPriceCauseKey(40_000, 50_000)).toBeNull();
    expect(currentPriceCauseKey(60_000, 50_000)).toBe("price_above_acknowledged|60000|50000");
    expect(currentPriceCauseKey(60_000, null)).toBe("no_acknowledged_price|60000|null");
  });
});

describe("SEND_FAILURE_TYPES (the types resolveOnSuccess clears)", () => {
  it("holds the three warning types of a failed try (clear on next successful pay)", () => {
    expect(SEND_FAILURE_TYPES.includes("AUTOPAY_INSUFFICIENT_FUNDS")).toBe(true);
    expect(SEND_FAILURE_TYPES.includes("AUTOPAY_LND_UNAVAILABLE")).toBe(true);
    expect(SEND_FAILURE_TYPES.includes("AUTOPAY_PAYMENT_FAILED")).toBe(true);
    // Not a failed try: the renewal waits for a rate and must not slow down (2026-12-29).
    expect(SEND_FAILURE_TYPES.includes("AUTOPAY_FEE_ESTIMATE_FAILED")).toBe(false);
  });
});

