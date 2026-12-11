// guards: money, consent-text
import { describe, it, expect } from "vitest";
import { summarizeAlert } from "./alertView";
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
  it("is null-safe with missing context", () => {
    const s = summarizeAlert(alert({ type: "AUTOBUY_INSUFFICIENT_FUNDS", context: null }));
    expect(s.message).toContain("the intended amount");
    expect(s.message).toContain("your selected currency");
  });
});
