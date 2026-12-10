// guards: consent-text
// The pay-from-node error sentences say whether money moved: nothing sent,
// already being sent, couldn't be sent.

import { describe, it, expect } from "vitest";
import { payErrorMessage } from "./subscriptionPayMessages";

describe("payErrorMessage", () => {
  it("maps every known pay-from-node error code to a clear sentence", () => {
    expect(payErrorMessage("insufficient_funds")).toMatch(/not enough/i);
    expect(payErrorMessage("fee_estimate_failed")).toMatch(/fee/i);
    expect(payErrorMessage("lnd_unavailable")).toMatch(/unavailable/i);
    expect(payErrorMessage("payment_in_flight")).toMatch(/already being sent/i);
    expect(payErrorMessage("member_required")).toMatch(/member nodes/i);
  });

  it("status_incomplete reads exactly as ruled 2026-11-09", () => {
    expect(payErrorMessage("status_incomplete", "treasury status has no numeric paid_through")).toBe(
      "Nothing was sent. Your node couldn't read your subscription status; try again later.",
    );
  });

  it("includes the raw detail for send_failed", () => {
    expect(payErrorMessage("send_failed", "chain backend rejected tx")).toContain("chain backend rejected tx");
    expect(payErrorMessage("send_failed")).toMatch(/couldn't be sent/i);
  });
});
