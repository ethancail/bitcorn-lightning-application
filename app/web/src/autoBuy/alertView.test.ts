// guards: money, consent-text
import { describe, it, expect } from "vitest";
import { foldNotices, summarizeAlert } from "./alertView";
import type { AutoBuyAlert } from "../api/client";

// A1 pure-logic unit tests for the Auto-Buy alert view helpers (spec §7): the
// alert sentences that say what happened to the member's money.

function alert(p: Partial<AutoBuyAlert> & { type: string }): AutoBuyAlert {
  return {
    id: p.id ?? 1,
    type: p.type,
    severity: p.severity ?? "warning",
    status: p.status ?? "active",
    consecutive_count: p.consecutive_count ?? 1,
    latest_run_id: p.latest_run_id ?? null,
    context: p.context ?? null,
    created_at: p.created_at ?? 1000,
    updated_at: p.updated_at ?? 1000,
    resolved_at: p.resolved_at ?? null,
    dismissed_at: p.dismissed_at ?? null,
  };
}

describe("summarizeAlert — the money sentences", () => {
  it("insufficient-funds folds in the amount and the currencies checked", () => {
    const s = summarizeAlert(
      alert({
        type: "AUTOBUY_INSUFFICIENT_FUNDS",
        severity: "warning",
        context: { intended_buy_usd: 25, currencies_checked: "USD,USDC" },
      }),
    );
    expect(s.title).toMatch(/insufficient funds/i);
    expect(s.message).toContain("$25");
    expect(s.message).toContain("USD,USDC");
  });
  it("sweep-failed surfaces BTC amount and error", () => {
    const s = summarizeAlert(
      alert({ type: "AUTOBUY_SWEEP_FAILED", severity: "critical", context: { btc_amount: 0.0123, error_code: "address_not_whitelisted" } }),
    );
    expect(s.message).toContain("0.0123 BTC");
    expect(s.message).toContain("address_not_whitelisted");
  });
  it("not enough bitcoin: waiting says that nothing was sent and what is there; given up never says that it is still at Coinbase", () => {
    const waits = summarizeAlert(alert({ type: "AUTOBUY_NOT_ENOUGH_BTC", context: { btc_amount: 0.05, btc_available: 0.0000005 } }));
    expect(waits.message).toContain("0.05 BTC");
    expect(waits.message).toContain("only 0.0000005 BTC");
    expect(waits.message).toContain("Nothing was sent");
    const givenUp = summarizeAlert(alert({ type: "AUTOBUY_SWEEP_FAILED", context: { btc_amount: 0.05, error_code: "not_enough_bitcoin" } }));
    expect(givenUp.title).not.toContain("still at Coinbase");
    expect(givenUp.message).toContain("0.05 BTC");
  });
  it("each failed withdrawal says its own day, the day it was sent", () => {
    const day = (sec: number) => new Date(sec * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
    const [a, b] = [1_894_017_600, 1_894_017_600 + 7 * 86400].map((sent_at) =>
      summarizeAlert(alert({ type: "AUTOBUY_SWEEP_FAILED", context: { btc_amount: 0.05, sent_at, error_code: "http_500" }, created_at: 1_895_000_000 })).message);
    expect(a).toContain(day(1_894_017_600));
    expect(b).toContain(day(1_894_017_600 + 7 * 86400));
  });
  it("of several failed withdrawals none is hidden without being counted, with its bitcoin", () => {
    const five = [0.05, 0.002, 0.001, 0.0004, 0.0006].map((btc_amount, i) => alert({ id: i, type: "AUTOBUY_SWEEP_FAILED", context: { btc_amount } }));
    const shown = foldNotices([...five, alert({ id: 9, type: "AUTOBUY_LOW_FUNDS" })]);
    expect(shown.map((s) => [s.alert.id, s.older?.label ?? null])).toEqual([[0, "4 more withdrawals to check (0.004 BTC)"], [9, null]]);
    expect(shown[0].older!.alerts.map((a) => a.id)).toEqual([1, 2, 3, 4]);
  });
  it("a low Coinbase balance counts and names only the currencies a buy may use", () => {
    const low = (currency: string) =>
      summarizeAlert(alert({ type: "AUTOBUY_LOW_FUNDS", context: { currency, next_buy_usd: 100, usd_available: 60, usdc_available: 70, buys_covered: 0 } })).message;
    expect(low("USD,USDC")).toContain("$60.00 USD and $70.00 USDC don't cover");
    expect(low("USDC")).toMatch(/^\$70\.00 USDC doesn't cover .*Add USDC/);
  });

  it("is null-safe with missing context", () => {
    const s = summarizeAlert(alert({ type: "AUTOBUY_INSUFFICIENT_FUNDS", context: null }));
    expect(s.message).toContain("the intended amount");
    expect(s.message).toContain("your selected currency");
  });
});
