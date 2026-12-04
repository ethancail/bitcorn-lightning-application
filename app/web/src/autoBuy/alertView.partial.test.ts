// guards: consent-text
// powerlaw-dca R45: the partial-buy alert states what was bought and what was
// short — "bought $X of $Y; $Z short" — from the API's own figures, to the cent,
// on both exchanges. Only that money text is pinned; the title and the rest of
// the sentence are draft copy (R25).
import { describe, expect, it } from "vitest";
import type { AutoBuyAlert } from "../api/client";
import { summarizeAlert } from "./alertView";

function partial(context: Record<string, unknown>): AutoBuyAlert {
  return {
    id: 1, type: "AUTOBUY_PARTIAL_BUY", severity: "warning", status: "active", consecutive_count: 1, latest_run_id: 7,
    context, created_at: 1, updated_at: 1, resolved_at: null, dismissed_at: null,
  };
}

describe("AUTOBUY_PARTIAL_BUY money text (R45)", () => {
  it("Coinbase: bought $49.40 of $100.00; $50.60 short", () => {
    const s = summarizeAlert(partial({ intended_buy_usd: 100, ordered_usd: 49.4, short_usd: 50.6, available_usd: 50, currency: "USD", multiplier: 1 }));
    expect(s.message).toContain("bought $49.40 of $100.00; $50.60 short");
  });

  it("Kraken: bought $49.60 of $100.00; $50.40 short", () => {
    const s = summarizeAlert(partial({ intended_buy_usd: 100, ordered_usd: 49.6, short_usd: 50.4, available_usd: 50, currency: "USD", multiplier: 1, provider: "kraken" }));
    expect(s.message).toContain("bought $49.60 of $100.00; $50.40 short");
  });

  it("thousands and odd cents keep their digits: bought $1,234.56 of $3,000.00; $1,765.44 short", () => {
    const s = summarizeAlert(partial({ intended_buy_usd: 3000, ordered_usd: 1234.56, short_usd: 1765.44, available_usd: 1250, currency: "USDC" }));
    expect(s.message).toContain("bought $1,234.56 of $3,000.00; $1,765.44 short");
  });
});
