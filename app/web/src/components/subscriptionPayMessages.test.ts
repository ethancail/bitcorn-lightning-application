// guards: consent-text
// The pay-from-node error sentences say whether money moved: nothing sent,
// already being sent, couldn't be sent.

import { describe, it, expect } from "vitest";
import { payErrorMessage, payMayBeOut } from "./subscriptionPayMessages";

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
      "Nothing was sent. Your node couldn't read your membership status; try again later.",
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

  it("a refusal before the send says that nothing was sent, in plain words, never LND's own", () => {
    const LND = '503 UnexpectedErrorGettingWalletFunds {"err":{"code":2,"details":"wallet locked"}}';
    for (const code of ["send_failed", "lnd_unavailable", "fee_estimate_failed", "fee_rate_too_low", "insufficient_funds"]) {
      expect(payErrorMessage(code, LND, {})).toMatch(/^Nothing was sent\. /);
      expect(payErrorMessage(code, LND, {})).not.toMatch(/Unexpected|wallet locked|503/);
    }
    // A code this page doesn't know proves nothing, and isn't shown raw either.
    expect(payErrorMessage("some_new_code", LND, {})).not.toMatch(/nothing was sent|Unexpected/i);
  });

  it("no answer, or the server's own failure, may have been sent; a refusal it named was not", () => {
    expect(payMayBeOut(new Error("Failed to fetch"))).toBe(true);
    expect(payMayBeOut({ status: 502, body: {} })).toBe(true); // a proxy's page
    expect(payMayBeOut({ status: 500, code: "database is locked", body: { error: "database is locked" } })).toBe(true);
    expect(payMayBeOut({ status: 502, code: "send_failed", body: { may_have_been_sent: true } })).toBe(true);
    expect(payMayBeOut({ status: 502, code: "send_failed", body: {} })).toBe(false);
    expect(payMayBeOut({ status: 503, code: "status_unavailable", body: {} })).toBe(false);
    expect(payMayBeOut({ status: 409, code: "fee_rate_too_low", body: {} })).toBe(false);
    expect(payMayBeOut({ status: 403, code: "member_required", body: {} })).toBe(false);
  });
});
