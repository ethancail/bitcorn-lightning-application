// Ethan's ruling, capture review item 2: the history table's Reason column
// reads words, with the stored code kept for the cell's tooltip. The codes are
// the API's own (app/api/src/autoBuy/caps.ts, entitlement.ts).
import { describe, it, expect } from "vitest";
import { runReasonText } from "./modelView";

describe("runReasonText", () => {
  it.each(["payment_scope", "no_token", "expired"])("%s → Membership inactive, the code kept", (code) => {
    expect(runReasonText(code)).toEqual({ text: "Membership inactive", raw: code });
  });

  it("single_buy_cap:A>B → the limit B, in the page's dollars", () => {
    expect(runReasonText("single_buy_cap:1500>1000")).toEqual({
      text: "Over the $1,000.00 single-buy limit",
      raw: "single_buy_cap:1500>1000",
    });
    expect(runReasonText("single_buy_cap:300.5>250.25").text).toBe("Over the $250.25 single-buy limit");
  });

  it("the 7-day and 30-day caps", () => {
    expect(runReasonText("7d_cap:1200.00>1000")).toEqual({ text: "Over the 7-day limit", raw: "7d_cap:1200.00>1000" });
    expect(runReasonText("30d_cap:4100.00>4000")).toEqual({ text: "Over the 30-day limit", raw: "30d_cap:4100.00>4000" });
  });

  it("FALLBACK — any other code is shown as it is, with no tooltip", () => {
    for (const code of ["insufficient_funds", "base_unit_cap:600>500", "paused:auth_failure", "single_buy_cap:garbled", "PAYMENT_SCOPE"]) {
      expect(runReasonText(code), code).toEqual({ text: code, raw: null });
    }
  });

  it("no code: empty", () => {
    expect(runReasonText(null)).toEqual({ text: "", raw: null });
    expect(runReasonText(undefined)).toEqual({ text: "", raw: null });
  });
});
