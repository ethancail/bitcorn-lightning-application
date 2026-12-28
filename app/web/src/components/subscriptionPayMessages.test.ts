// guards: consent-text
// The pay-from-node error sentences say whether money moved: nothing sent,
// already being sent, couldn't be sent.

import { describe, it, expect } from "vitest";
import { payErrorMessage } from "./subscriptionPayMessages";

describe("payErrorMessage", () => {
  it("maps every known pay-from-node error code to a clear sentence", () => {
    expect(payErrorMessage("insufficient_funds")).toMatch(/doesn't have enough/i);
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

  it("a payment that may be out never reads as not sent, whatever its code", () => {
    for (const code of ["insufficient_funds", "lnd_unavailable", "send_failed"]) {
      const text = payErrorMessage(code, "14 Connection dropped", { may_have_been_sent: true, shortfall_sats: null });
      expect(text).toMatch(/may have been sent/);
      expect(text).not.toMatch(/nothing was sent|couldn't be sent|try again/i);
    }
  });

  it("names what the wallet is short of, with the bitcoin it must keep back", () => {
    const text = payErrorMessage("insufficient_funds", "", { shortfall_sats: 1652, reserve_sats: 20_000 });
    expect(text).toMatch(/^Nothing was sent\..*1,652 sats.*20,000/);
  });

  it("includes the raw detail for send_failed", () => {
    expect(payErrorMessage("send_failed", "chain backend rejected tx")).toContain("chain backend rejected tx");
    expect(payErrorMessage("send_failed")).toMatch(/couldn't be sent/i);
  });
});
