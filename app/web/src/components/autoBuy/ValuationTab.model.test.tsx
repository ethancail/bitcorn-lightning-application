// powerlaw-dca S4: the model display renders from the SERVED model. Two
// different served models must render two different sets of figures — a
// display holding its own copy of the fair value, a threshold or a tier would
// render the same thing for both, and the second assertion of each pair goes
// red. The figures here are test figures, not the release's A and B.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import type { AutoBuyModel, AutoBuyStatus } from "../../api/client";
import ValuationTab, { NARROW_QUERY } from "./ValuationTab";

function model(fv: number, over: Partial<AutoBuyModel["today"]> = {}, tiers?: AutoBuyModel["tiers"]): AutoBuyModel {
  return {
    model: { a: 1, b: 1, genesis_date: "2009-01-03", days_per_year: 365.25, spot_max_age_minutes: 15 },
    tiers: tiers ?? [
      { from: 0, below: 0.5, multiplier: 3 },
      { from: 0.5, below: 0.7, multiplier: 2 },
      { from: 0.7, below: 1.4, multiplier: 1 },
      { from: 1.4, below: 2.0, multiplier: 0.5 },
      { from: 2.0, below: 3.0, multiplier: 0.25 },
      { from: 3.0, below: null, multiplier: 0 },
    ],
    today: {
      date_utc: "2026-12-02",
      fair_value_usd: fv,
      thresholds: [0.5, 0.7, 1.4, 2.0, 3.0].map((ratio) => ({ ratio, price_usd: ratio * fv })),
      spot: { usd: 0.85 * fv, fetched_at: 1, age_ms: 120_000, usable: true },
      ratio: 0.85,
      multiplier: 1,
      next_buy_usd: 100,
      ...over,
    },
  };
}

function status(over: Record<string, unknown> = {}): AutoBuyStatus {
  return {
    config: { base_unit_usd: 100, cap_warning: null, ...over },
    entitlement: { entitled: true, scope: "full", expires_at: 1 },
  } as unknown as AutoBuyStatus;
}

let host: HTMLDivElement;
let root: Root;

async function render(m: AutoBuyModel | null, s: AutoBuyStatus | null = status()): Promise<void> {
  await act(async () => { root.render(React.createElement(ValuationTab, { model: m, status: s })); });
}
const text = (): string => host.textContent ?? "";
const byId = (id: string): string => host.querySelector(`[data-testid='${id}']`)?.textContent ?? "";
const rows = (): string[] => Array.from(host.querySelectorAll("[data-testid='tier-table'] tbody tr")).map((r) => r.textContent ?? "");

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

describe("today's figures come from the served model", () => {
  it("spot, fair value, ratio, tier and this buy", async () => {
    await render(model(50_000));
    expect(byId("model-spot")).toBe("$42,500.00");
    expect(byId("model-fair-value")).toBe("$50,000.00");
    expect(byId("model-ratio")).toBe("85%");
    expect(byId("model-next-buy")).toBe("$100.00");
    expect(byId("model-sentence")).toBe("Bitcoin is at 85% of fair value. Each buy is 1× your base amount: $100.00.");
  });

  it("NEGATIVE CONTROL — a different served fair value renders different figures", async () => {
    await render(model(80_000, { next_buy_usd: 200, multiplier: 2, ratio: 0.6 }));
    expect(byId("model-fair-value")).toBe("$80,000.00");
    expect(byId("model-ratio")).toBe("60%");
    expect(byId("model-next-buy")).toBe("$200.00");
    expect(text()).not.toContain("$50,000.00");
  });

  it("the ratio is floored, so the percent never crosses a tier boundary the API did not", async () => {
    await render(model(50_000, { ratio: 0.6996, multiplier: 2, next_buy_usd: 200 }));
    expect(byId("model-ratio")).toBe("69%");
  });

  it("a 0× tier says it buys nothing", async () => {
    await render(model(50_000, { ratio: 3.2, multiplier: 0, next_buy_usd: 0 }));
    expect(byId("model-sentence")).toBe("Bitcoin is at 320% of fair value. At this tier Auto-Buy buys nothing.");
  });

  it("without a usable price: no spot, no ratio, no tier — the fair value and tiers stand", async () => {
    await render(model(50_000, {
      spot: { usd: 40_000, fetched_at: 1, age_ms: 3_600_000, usable: false },
      ratio: null, multiplier: null, next_buy_usd: null,
    }));
    expect(byId("model-spot")).toBe("—");
    expect(text()).toContain("No price in the last 15 minutes");
    expect(byId("model-fair-value")).toBe("$50,000.00");
    expect(host.querySelector("[data-testid='model-sentence']")).toBeNull();
    expect(rows()).toHaveLength(6);
  });

  it("no model: the tab says so and points at the page's notice", async () => {
    await render(null);
    expect(text()).toContain("The fair-value model isn't available right now — see the notice above.");
  });
});

describe("the tier table comes from the served tiers and thresholds", () => {
  it("six rows: ranges in % of fair value, today's dollar bounds, the multiplier", async () => {
    await render(model(50_000));
    const r = rows();
    expect(r).toHaveLength(6);
    expect(r[0]).toContain("Below 50%");
    expect(r[0]).toContain("Below $25,000");
    expect(r[0]).toContain("3×");
    expect(r[2]).toContain("70% to 140%");
    expect(r[2]).toContain("$35,000 to $70,000");
    expect(r[5]).toContain("300% and above");
    expect(r[5]).toContain("$150,000 and above");
    expect(r[5]).toContain("0×");
  });

  it("today's tier is marked, and only it", async () => {
    await render(model(50_000));
    const current = host.querySelectorAll("[data-testid='tier-table'] tr[aria-current='true']");
    expect(current).toHaveLength(1);
    expect(current[0].textContent).toContain("70% to 140%");
    expect(current[0].textContent).toContain("TODAY");
  });

  it("NEGATIVE CONTROL — served thresholds and a served tier table are what render", async () => {
    // Different dollars at each boundary, and a different top multiplier: a
    // display with its own table would still say $25,000.00 and 3×.
    await render(model(80_000, {}, [
      { from: 0, below: 0.5, multiplier: 4 },
      { from: 0.5, below: null, multiplier: 1 },
    ]));
    const r = rows();
    expect(r).toHaveLength(2);
    expect(r[0]).toContain("Below $40,000");
    expect(r[0]).toContain("4×");
    expect(text()).not.toContain("$25,000");
    // The largest-tier warning follows the served table too.
    expect(byId("largest-tier-warning")).toContain("Plan for long stretches at 4×");
  });
});

describe("the warnings", () => {
  it("the largest-tier warning: months below half of fair value, and 3× the base per buy", async () => {
    await render(model(50_000));
    expect(byId("largest-tier-warning")).toContain(
      "Bitcoin can stay below 50% of fair value for many months, and every buy in that time is 3× your base amount. Keep up to 3× your base amount ($300.00) available on your exchange for each buy.",
    );
  });

  it("the cap warning renders the API's figures when present", async () => {
    await render(model(50_000), status({
      cap_warning: { multiplier: 3, exceeded: [
        { cap: "single", cap_usd: 250, spend_usd: 300, buys: 1 },
        { cap: "30d", cap_usd: 1000, spend_usd: 1500, buys: 5 },
      ] },
    }));
    const w = byId("cap-warning");
    expect(w).toContain("Your settings can go over a spending limit");
    expect(w).toContain("At 3×, one buy would be $300.00, over the $250.00 single-buy limit.");
    expect(w).toContain("At 3×, 5 buys in 30 days would total $1,500.00, over the $1,000.00 30-day limit.");
  });

  it("no cap warning when the API sends null", async () => {
    await render(model(50_000));
    expect(byId("model-fair-value")).toBe("$50,000.00");
    expect(host.querySelector("[data-testid='cap-warning']")).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Ethan's rulings from the capture review (items 1, 3, 7, 8).
// ─────────────────────────────────────────────────────────────────────────────

/** Stub matchMedia: `NARROW_QUERY` matches when `narrow`; nothing else does. */
function viewport(narrow: boolean): void {
  vi.stubGlobal("matchMedia", (q: string) => ({
    matches: narrow && q === NARROW_QUERY,
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

describe("item 1: at 480 px or narrower, each tier is one row, multiplier first", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const listRows = (): Element[] => Array.from(host.querySelectorAll("[data-testid='tier-list'] li"));

  it("narrow: one row per tier, worded multiplier · range · today's prices, TODAY kept", async () => {
    viewport(true);
    await render(model(149_604.8));
    expect(host.querySelector("[data-testid='tier-table']")).toBeNull();
    const r = listRows().map((li) => li.textContent);
    expect(r).toEqual([
      "3× · below 50% · below $74,802",
      "2× · 50% to 70% · $74,802 to $104,723",
      "1× · 70% to 140% · $104,723 to $209,447TODAY",
      "0.5× · 140% to 200% · $209,447 to $299,210",
      "0.25× · 200% to 300% · $299,210 to $448,814",
      "0× · 300% and above · $448,814 and above",
    ]);
    const current = host.querySelectorAll("[data-testid='tier-list'] li[aria-current='true']");
    expect(current).toHaveLength(1);
    expect(current[0].querySelector(".badge")?.textContent).toBe("TODAY");
  });

  it("NEGATIVE CONTROL — wide: the table, unchanged, and no one-row list", async () => {
    viewport(false);
    await render(model(149_604.8));
    expect(host.querySelector("[data-testid='tier-list']")).toBeNull();
    expect(rows()).toHaveLength(6);
    expect(rows()[0]).toBe("Below 50%Below $74,8023×");
  });
});

describe("item 8: tier prices in whole dollars; the fair-value card keeps its cents", () => {
  it("$74,802.40 reads $74,802 in the table, the card keeps cents", async () => {
    await render(model(149_604.8));
    expect(rows()[0]).toContain("Below $74,802");
    expect(text()).not.toContain("$74,802.40");
    expect(byId("model-fair-value")).toBe("$149,604.80");
  });
});

describe("item 3: an inactive membership pauses the This-buy card", () => {
  const LAPSED = { entitled: false, reason: "payment_scope", scope: "payment", expires_at: 1 };

  it("not entitled: Paused / Membership inactive", async () => {
    await render(model(50_000), { ...status(), entitlement: LAPSED } as unknown as AutoBuyStatus);
    expect(byId("model-next-buy")).toBe("Paused");
    expect(byId("model-next-buy-sub")).toBe("Membership inactive");
  });

  it("not entitled wins over the 0× tier too", async () => {
    await render(model(50_000, { ratio: 3.2, multiplier: 0, next_buy_usd: 0 }), { ...status(), entitlement: LAPSED } as unknown as AutoBuyStatus);
    expect(byId("model-next-buy")).toBe("Paused");
  });

  it("not entitled: no buy amount in the model sentence or the This-buy card", async () => {
    await render(model(50_000, { next_buy_usd: 1234 }), { ...status(), entitlement: LAPSED } as unknown as AutoBuyStatus);
    const sentence = byId("model-sentence");
    expect(sentence).toContain("Auto-Buy is paused while the membership is inactive.");
    for (const shown of [sentence, byId("model-next-buy"), byId("model-next-buy-sub")]) {
      expect(shown).not.toContain("$");
      expect(shown).not.toContain("1,234");
      expect(shown).not.toContain("base amount");
    }
  });

  it("NEGATIVE CONTROL — entitled: the served amount and tier", async () => {
    await render(model(50_000));
    expect(byId("model-next-buy")).toBe("$100.00");
    expect(byId("model-next-buy-sub")).toBe("1× your base amount");
  });
});

describe("item 7: at 0×, the This-buy card says no buy, above the served bound", () => {
  it("0×: No buy / Bitcoin is above 300% of fair value", async () => {
    await render(model(50_000, { ratio: 3.2, multiplier: 0, next_buy_usd: 0 }));
    expect(byId("model-next-buy")).toBe("No buy");
    expect(byId("model-next-buy-sub")).toBe("Bitcoin is above 300% of fair value");
  });

  it("NEGATIVE CONTROL — a different served 0× bound, a different sentence", async () => {
    await render(model(50_000, { ratio: 2.6, multiplier: 0, next_buy_usd: 0 }, [
      { from: 0, below: 2.5, multiplier: 1 },
      { from: 2.5, below: null, multiplier: 0 },
    ]));
    expect(byId("model-next-buy-sub")).toBe("Bitcoin is above 250% of fair value");
  });
});
