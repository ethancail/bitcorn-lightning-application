// guards: consent-text
// powerlaw-dca: the new Auto-Buy alert types, from their stored context. Lean
// rule (Ethan, 2026-12-03): only the money text and the null-context fallback
// are pinned here; titles and wording are not.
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
  it("a null context still reads as a sentence", () => {
    expect(summarizeAlert(alert("AUTOBUY_NOT_ENTITLED", null)).message).toBe("This node's membership is inactive, so a scheduled buy was skipped.");
  });
});

describe("AUTOBUY_CAP_HIT", () => {
  it("single", () => {
    const s = summarizeAlert(alert("AUTOBUY_CAP_HIT", { cap: "single", reason: "x", intended_buy_usd: 300, multiplier: 3 }));
    expect(s.message).toBe(
      "A $300.00 buy at 3× was skipped because it is over the single-buy limit. A buy over a limit is skipped, not reduced. To stay under the limits, lower your base buy.",
    );
  });
  it("rolling", () => {
    const s = summarizeAlert(alert("AUTOBUY_CAP_HIT", { cap: "rolling", reason: "x", intended_buy_usd: 200, multiplier: 2 }));
    expect(s.message).toContain("A $200.00 buy at 2× was skipped because it would go over a 7-day or 30-day spending limit.");
  });
});
