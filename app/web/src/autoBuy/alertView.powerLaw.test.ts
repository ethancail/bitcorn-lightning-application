// powerlaw-dca: the three new Auto-Buy alert types' copy, from their stored
// context. ⚠ R25: every string pinned here is DRAFT copy for Ethan's review.
import { describe, it, expect } from "vitest";
import type { AutoBuyAlert } from "../api/client";
import { summarizeAlert } from "./alertView";

function alert(type: string, context: Record<string, unknown> | null): AutoBuyAlert {
  return {
    id: 1, type, severity: "warning", status: "active", consecutive_count: 1, latest_run_id: null,
    context, created_at: 1, updated_at: 1, resolved_at: null, dismissed_at: null,
  } as unknown as AutoBuyAlert;
}

describe("AUTOBUY_NOT_ENTITLED", () => {
  it("payment_scope", () => {
    const s = summarizeAlert(alert("AUTOBUY_NOT_ENTITLED", { reason: "payment_scope", scope: "payment", expires_at: 1 }));
    // Capture review item 6: the page notice's title and body.
    expect(s.title).toBe("Auto-Buy paused: membership inactive");
    expect(s.message).toBe("Pay the monthly membership and buys resume within a few hours.");
    expect(s.icon).toBe("⚠");
  });
  it("no_token and expired name their own cause", () => {
    expect(summarizeAlert(alert("AUTOBUY_NOT_ENTITLED", { reason: "no_token" })).message).toBe(
      "This node hasn't received its membership yet. A new node gets it shortly after it starts; if this stays, check the node's membership on the treasury.",
    );
    expect(summarizeAlert(alert("AUTOBUY_NOT_ENTITLED", { reason: "expired" })).message).toBe(
      "This node couldn't renew its membership. It keeps trying; if this stays, check its connection to the treasury.",
    );
    expect(summarizeAlert(alert("AUTOBUY_NOT_ENTITLED", { reason: "expired" })).title).toBe("Auto-Buy paused: membership inactive");
  });
  it("a null context still reads as a sentence", () => {
    expect(summarizeAlert(alert("AUTOBUY_NOT_ENTITLED", null)).message).toBe("This node's membership is inactive, so a scheduled buy was skipped.");
  });
});

describe("AUTOBUY_PRICE_UNAVAILABLE", () => {
  it("words the limit from the context, and says the buy waits", () => {
    const s = summarizeAlert(alert("AUTOBUY_PRICE_UNAVAILABLE", { price_age_ms: 3_600_000, limit_ms: 900_000, due_at: 1, error: null }));
    expect(s.title).toBe("Buy waiting: no Bitcoin price");
    expect(s.message).toBe(
      "A scheduled buy is due, but no Bitcoin price has been fetched in the last 15 minutes. The buy waits and is tried again until a price arrives.",
    );
  });
  it("carries the fetch error when there is one", () => {
    const s = summarizeAlert(alert("AUTOBUY_PRICE_UNAVAILABLE", { limit_ms: 900_000, error: "HTTP 503" }));
    expect(s.message).toContain("in the last 15 minutes (last error: HTTP 503).");
  });
});

describe("AUTOBUY_CAP_HIT", () => {
  it("single", () => {
    const s = summarizeAlert(alert("AUTOBUY_CAP_HIT", { cap: "single", reason: "x", intended_buy_usd: 300, multiplier: 3 }));
    expect(s.title).toBe("Buy skipped: over a spending limit");
    expect(s.message).toBe(
      "A $300.00 buy at 3× was skipped because it is over the single-buy limit. A buy over a limit is skipped, not reduced. To stay under the limits, lower your base buy.",
    );
  });
  it("rolling", () => {
    const s = summarizeAlert(alert("AUTOBUY_CAP_HIT", { cap: "rolling", reason: "x", intended_buy_usd: 200, multiplier: 2 }));
    expect(s.message).toContain("A $200.00 buy at 2× was skipped because it would go over a 7-day or 30-day spending limit.");
  });
});

describe("no zone wording survives in any alert", () => {
  it("low funds and below-minimum speak of the tier", () => {
    const low = summarizeAlert(alert("AUTOBUY_LOW_FUNDS", { usd_available: 150, next_buy_usd: 100, buys_covered: 1 }));
    const min = summarizeAlert(alert("AUTOBUY_BUY_BELOW_MINIMUM", { intended_buy_usd: 5, minimum_usd: 9.99 }));
    for (const s of [low, min]) {
      expect(s.message).toContain("tier");
      expect(s.message).not.toContain("zone");
    }
  });
});
