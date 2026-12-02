// The Auto-Buy page's two notices (powerlaw-dca): the PRICE notice, which is
// what B-degraded's "see the notice above" points at, and the R16 ENTITLEMENT
// notice, which tells a lapsed member why Auto-Buy is not buying.
//
// (The file keeps its name from before powerlaw-dca, when the notice was the
// valuation-error banner; the valuation read is gone and the price notice took
// its place as the pointer's referent.)
//
// ─── WHY THIS TEST RENDERS THE PAGE AND NOT THE TAB ─────────────────────────
// The pointer and its referent live on different components: the sentence is in
// StrategyTab's Missed-buys block, the notice is AutoBuy's. A check at the tab
// level cannot see the notice at all and would pass however the gate were set.
// So the page is rendered, switched to the Strategy tab, and BOTH strings are
// asserted on screen at once.
//
// ─── THE DEFECT THIS PINS ───────────────────────────────────────────────────
// At 254f96e the banner was gated `tab === "valuation"` while the block is
// specified for Strategy, so a member in the degraded state would have read a
// pointer to nothing. The gate is `valuation || strategy`.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";

const WEEK = 7 * 86400;
const NOW = 1789646400;

const MISSED_DEGRADED = {
  intervals: 11,
  base_unit_usd: 100,
  oldest_slot: NOW - 11 * WEEK,
  newest_slot: NOW - 1 * WEEK,
  multiplier: null,
  ratio: null,
  price_usd: null,
  estimated_usd: null,
  fits_now: null,
  remainder: null,
};

const ENTITLED = { entitled: true, scope: "full", expires_at: NOW * 1000 + 86_400_000 };

function statusWith(entitlement: unknown, missed: unknown = MISSED_DEGRADED) {
  return {
    config: {
      enabled: true,
      base_unit_usd: 100,
      frequency: "weekly",
      currency_preference: "usdc_preferred",
      withdraw_address: "bc1qstub",
      withdraw_address_whitelisted_at: NOW - 10 * WEEK,
      sweep_day_of_week: 0,
      consecutive_failures: 0,
      paused_reason: null,
      last_run_at: NOW - WEEK,
      next_run_at: NOW + WEEK,
      cap_warning: null,
    },
    entitlement,
    credentials: null,
    in_flight: [],
    recent: [],
    missed,
    missed_error: null,
  };
}

/** The served model; test figures, not the release's A and B. */
function model(spotUsable: boolean) {
  return {
    model: { a: 1, b: 1, genesis_date: "2009-01-03", days_per_year: 365.25, spot_max_age_minutes: 15 },
    tiers: [
      { from: 0, below: 0.5, multiplier: 3 },
      { from: 0.5, below: 0.7, multiplier: 2 },
      { from: 0.7, below: 1.4, multiplier: 1 },
      { from: 1.4, below: 2.0, multiplier: 0.5 },
      { from: 2.0, below: 3.0, multiplier: 0.25 },
      { from: 3.0, below: null, multiplier: 0 },
    ],
    today: {
      date_utc: "2026-12-02",
      fair_value_usd: 50_000,
      thresholds: [0.5, 0.7, 1.4, 2.0, 3.0].map((ratio) => ({ ratio, price_usd: ratio * 50_000 })),
      spot: spotUsable
        ? { usd: 42_500, fetched_at: NOW * 1000, age_ms: 60_000, usable: true }
        : { usd: 42_500, fetched_at: NOW * 1000 - 3_600_000, age_ms: 3_600_000, usable: false },
      ratio: spotUsable ? 0.85 : null,
      multiplier: spotUsable ? 1 : null,
      next_buy_usd: spotUsable ? 100 : null,
    },
  };
}

const stub = vi.hoisted(() => ({
  getAutoBuyStatus: vi.fn(),
  getAutoBuyModel: vi.fn(),
  getAutoBuyAlerts: vi.fn(async () => []),
  getAutoBuyAlertHistory: vi.fn(async () => []),
  getAutoBuyHistory: vi.fn(async () => ({ rows: [], total: 0, limit: 25, offset: 0 })),
}));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});

vi.mock("../components/autoBuy/CoinbaseCard", () => ({ default: () => React.createElement("div") }));
vi.mock("../components/autoBuy/HistoryTable", () => ({ default: () => React.createElement("div") }));

import AutoBuy from "./AutoBuy";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  stub.getAutoBuyStatus.mockResolvedValue(statusWith(ENTITLED));
  // No usable spot price — which is what makes the block degraded and the
  // price notice appear.
  stub.getAutoBuyModel.mockResolvedValue(model(false));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

async function renderPage(): Promise<void> {
  await act(async () => { root.render(React.createElement(AutoBuy)); });
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
}

// The tab's VISIBLE label, which is not its id.
const tabButton = (label: string): HTMLButtonElement | undefined =>
  Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim().startsWith(label)) as
    | HTMLButtonElement
    | undefined;

async function openTab(label: string): Promise<void> {
  const b = tabButton(label);
  expect(b, `${label} tab button not found`).toBeDefined();
  await act(async () => { b!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await act(async () => { await Promise.resolve(); });
}

const notice = (id: string): string => host.querySelector(`[data-testid='${id}']`)?.textContent ?? "";

describe("B-degraded's 'notice above' has a referent on the Strategy tab", () => {
  it("the pointer and the price notice are on screen TOGETHER", async () => {
    await renderPage();
    await openTab("DCA Strategy");
    const text = host.textContent ?? "";
    // The pointer…
    expect(text).toContain("The amount can't be calculated right now — see the notice above.");
    // …and the thing it points at.
    expect(notice("price-notice")).toContain("Bitcoin price unavailable");
    expect(notice("price-notice")).toContain("No Bitcoin price has been fetched in the last 15 minutes");
    // Ethan's ruling (copy follow-up, item 3): the clamp's missed slot is named.
    expect(notice("price-notice")).toContain(
      "If the price is still missing when the next buy is due, the waiting buy is recorded as missed, and you can buy it later from the missed-buys block.",
    );
  });

  it("the notice is still on the model tab — widening the gate did not move it", async () => {
    await renderPage();
    expect(notice("price-notice")).toContain("Bitcoin price unavailable");
  });

  it("a failed model route is a notice too, naming the model, not the price", async () => {
    stub.getAutoBuyModel.mockRejectedValue(Object.assign(new Error("down"), { status: 500 }));
    await renderPage();
    expect(notice("price-notice")).toContain("Fair-value model unavailable");
  });

  it("THE PERMITTING DIRECTION — a usable price shows no price notice", async () => {
    stub.getAutoBuyModel.mockResolvedValue(model(true));
    await renderPage();
    expect(host.querySelector("[data-testid='model-display']")).not.toBeNull();
    expect(host.querySelector("[data-testid='price-notice']")).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R16 — the entitlement gate's state, on the page, for each reason.
// ─────────────────────────────────────────────────────────────────────────────
describe("R16: the page says why Auto-Buy is not buying", () => {
  const cases: Array<[string, unknown, string]> = [
    ["payment_scope", { entitled: false, reason: "payment_scope", scope: "payment", expires_at: NOW * 1000 + 3_600_000 },
      "Pay the monthly membership and buys resume within a few hours."],
    ["no_token", { entitled: false, reason: "no_token", scope: null, expires_at: null },
      "This node hasn't received its membership yet. A new node gets it shortly after it starts; if this stays, check the node's membership on the treasury."],
    ["expired", { entitled: false, reason: "expired", scope: "full", expires_at: NOW * 1000 - 3_600_000 },
      "This node couldn't renew its membership. It keeps trying; if this stays, check its connection to the treasury."],
  ];
  // Capture review item 6: one title for every reason.
  const TITLE = "Auto-Buy paused: membership inactive";

  for (const [reason, entitlement, body] of cases) {
    it(`${reason}: the notice names it, on the model tab`, async () => {
      stub.getAutoBuyStatus.mockResolvedValue(statusWith(entitlement));
      stub.getAutoBuyModel.mockResolvedValue(model(true));
      await renderPage();
      expect(notice("entitlement-notice")).toBe(`⚠${TITLE}${body}`);
      expect(notice("entitlement-notice")).not.toMatch(/subscription token|not paid/);
    });
  }

  it("the notice is on every tab, Strategy and Alerts included", async () => {
    stub.getAutoBuyStatus.mockResolvedValue(statusWith(cases[0][1]));
    await renderPage();
    await openTab("DCA Strategy");
    expect(notice("entitlement-notice")).toContain(TITLE);
    await openTab("Alerts");
    expect(notice("entitlement-notice")).toContain(TITLE);
  });

  it("THE PERMITTING DIRECTION — an entitled node shows no entitlement notice", async () => {
    stub.getAutoBuyStatus.mockResolvedValue(statusWith(ENTITLED));
    stub.getAutoBuyModel.mockResolvedValue(model(true));
    await renderPage();
    // Paired with a positive: the page did render.
    expect(host.querySelector("[data-testid='model-display']")).not.toBeNull();
    expect(host.querySelector("[data-testid='entitlement-notice']")).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Ethan's ruling, capture review item 5: an alert banner that repeats a page
// notice on screen is hidden while that notice shows. It stays in the Alerts
// tab (and its badge).
// ─────────────────────────────────────────────────────────────────────────────
describe("item 5: no alert banner repeats a notice on screen", () => {
  const activeAlert = (id: number, type: string, context: Record<string, unknown>) => ({
    id, type, severity: "warning", status: "active", consecutive_count: 1, latest_run_id: null,
    context, created_at: NOW, updated_at: NOW, resolved_at: null, dismissed_at: null,
  });
  const NOT_ENTITLED = activeAlert(1, "AUTOBUY_NOT_ENTITLED", { reason: "payment_scope" });
  const PRICE = activeAlert(2, "AUTOBUY_PRICE_UNAVAILABLE", { price_age_ms: 3_600_000, limit_ms: 900_000, due_at: NOW, error: null });
  const LAPSED = { entitled: false, reason: "payment_scope", scope: "payment", expires_at: NOW * 1000 + 3_600_000 };

  /** Every `.alert-type` heading on the page, notices and alert banners alike. */
  const headings = (): string[] => Array.from(host.querySelectorAll(".alert-type")).map((e) => e.textContent ?? "");
  const count = (title: string): number => headings().filter((h) => h === title).length;
  const badge = (): string => tabButton("Alerts")?.querySelector(".badge")?.textContent ?? "";

  it("membership: the notice shows, its alert banner does not; the Alerts badge still counts it", async () => {
    stub.getAutoBuyStatus.mockResolvedValue(statusWith(LAPSED));
    stub.getAutoBuyModel.mockResolvedValue(model(true));
    stub.getAutoBuyAlerts.mockResolvedValue([NOT_ENTITLED] as never);
    await renderPage();
    expect(notice("entitlement-notice")).toContain("Auto-Buy paused: membership inactive");
    expect(count("Auto-Buy paused: membership inactive")).toBe(1);
    expect(badge()).toBe("1");
  });

  it("NEGATIVE CONTROL — membership: with no notice on screen, the alert banner shows", async () => {
    stub.getAutoBuyStatus.mockResolvedValue(statusWith(ENTITLED));
    stub.getAutoBuyModel.mockResolvedValue(model(true));
    stub.getAutoBuyAlerts.mockResolvedValue([NOT_ENTITLED] as never);
    await renderPage();
    expect(host.querySelector("[data-testid='entitlement-notice']")).toBeNull();
    expect(count("Auto-Buy paused: membership inactive")).toBe(1);
  });

  it("price: hidden while the price notice shows; back on the Alerts tab, where the notice is not", async () => {
    stub.getAutoBuyAlerts.mockResolvedValue([PRICE] as never);
    await renderPage();
    expect(notice("price-notice")).toContain("Bitcoin price unavailable");
    expect(count("Buy waiting: no Bitcoin price")).toBe(0);
    await openTab("DCA Strategy");
    expect(count("Buy waiting: no Bitcoin price")).toBe(0);
    await openTab("Alerts");
    expect(host.querySelector("[data-testid='price-notice']")).toBeNull();
    expect(count("Buy waiting: no Bitcoin price")).toBe(1);
  });

  it("NEGATIVE CONTROL — price: a usable price, no notice, the alert banner shows", async () => {
    stub.getAutoBuyModel.mockResolvedValue(model(true));
    stub.getAutoBuyAlerts.mockResolvedValue([PRICE] as never);
    await renderPage();
    expect(host.querySelector("[data-testid='price-notice']")).toBeNull();
    expect(count("Buy waiting: no Bitcoin price")).toBe(1);
  });

  it("a failed model is not the price notice: the price alert still shows beside it", async () => {
    stub.getAutoBuyModel.mockRejectedValue(Object.assign(new Error("down"), { status: 500 }));
    stub.getAutoBuyAlerts.mockResolvedValue([PRICE] as never);
    await renderPage();
    expect(notice("price-notice")).toContain("Fair-value model unavailable");
    expect(count("Buy waiting: no Bitcoin price")).toBe(1);
  });

  it("only the matching type is hidden: other alerts still show beside the notices", async () => {
    stub.getAutoBuyStatus.mockResolvedValue(statusWith(LAPSED));
    stub.getAutoBuyAlerts.mockResolvedValue([NOT_ENTITLED, PRICE, activeAlert(3, "AUTOBUY_LOW_FUNDS", { usd_available: 50, next_buy_usd: 100, buys_covered: 0 })] as never);
    await renderPage();
    expect(count("Auto-Buy paused: membership inactive")).toBe(1);
    expect(count("Buy waiting: no Bitcoin price")).toBe(0);
    expect(headings().some((h) => h.startsWith("Low funds on"))).toBe(true);
  });
});
