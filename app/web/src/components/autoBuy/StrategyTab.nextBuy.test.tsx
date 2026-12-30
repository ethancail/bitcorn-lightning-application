// guards: consent-text
// The Strategy tab's next-buy line (Ethan's ruling, copy follow-up item 4):
// worded from the served model, in three states — a buy, no usable price, and
// the 0× tier. Nothing renders before the model loads (the page's notice
// covers a failed model).
//
// Negative controls (run by hand, each restored): a fixed 1× instead of the
// served `today.multiplier` → the buy state goes red; no 0× branch → the 0×
// state goes red; no waiting branch → the no-price state goes red.
//
// Harness as in StrategyTab.save.test.tsx; the API is stubbed.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import type { AutoBuyModel, AutoBuyStatus } from "../../api/client";

const stub = vi.hoisted(() => ({
  getAutoBuyHistory: vi.fn(async () => ({ rows: [], total: 0, limit: 25, offset: 0 })),
}));

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});
vi.mock("./CoinbaseCard", () => ({ default: () => React.createElement("div") }));
vi.mock("./HistoryTable", () => ({ default: () => React.createElement("div") }));

import StrategyTab from "./strategyTab.testutil";

const STATUS = {
  config: {
    enabled: false, base_unit_usd: 100, frequency: "weekly", currency_preference: "usd_only",
    withdraw_address: "bc1qstub", withdraw_address_whitelisted_at: 1, sweep_day_of_week: 0,
    consecutive_failures: 0, paused_reason: null, last_run_at: null, next_run_at: null,
    provider: "coinbase", cap_warning: null,
  },
  entitlement: { entitled: true, scope: "full", expires_at: 1 },
  credentials: { key_name: "k", connected_at: 1, last_verified_at: 1 }, kraken_credentials: null, balance_snapshot: null, funds: null,
  in_flight: [], recent: [], missed: null, missed_error: null,
} as unknown as AutoBuyStatus;

/** A served model; the numbers are the fixture's, not the release's. */
function model(today: Partial<AutoBuyModel["today"]>): AutoBuyModel {
  return {
    model: { a: 1, b: 1, genesis_date: "2009-01-03", days_per_year: 365.25, spot_max_age_minutes: 15 },
    tiers: [],
    today: {
      date_utc: "2026-12-02",
      fair_value_usd: 150_000,
      thresholds: [],
      spot: { usd: 90_000, fetched_at: 1, age_ms: 30_000, usable: true },
      ratio: 0.6,
      multiplier: 2,
      next_buy_usd: 200,
      ...today,
    },
  };
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function render(m: AutoBuyModel | null, status: AutoBuyStatus = STATUS): Promise<string | null> {
  await act(async () => { root.render(React.createElement(StrategyTab, { status, onRefresh: async () => {}, model: m })); });
  await act(async () => { await Promise.resolve(); });
  return host.querySelector('[data-testid="next-buy-line"]')?.textContent ?? null;
}

describe("the next-buy line (copy follow-up item 4)", () => {
  it("a buy: amount, the served tier, and the % of fair value", async () => {
    expect(await render(model({}))).toBe("Next buy: $200.00 — 2× your base amount, Bitcoin at 60% of fair value.");
  });

  it("no usable price: waiting for a Bitcoin price", async () => {
    const m = model({ spot: { usd: 90_000, fetched_at: 1, age_ms: 16 * 60_000, usable: false }, ratio: null, multiplier: null, next_buy_usd: null });
    expect(await render(m)).toBe("Next buy: waiting for a Bitcoin price.");
  });

  it("the 0× tier: none", async () => {
    expect(await render(model({ ratio: 3.2, multiplier: 0, next_buy_usd: 0 }))).toBe("Next buy: none — at this price the tier is 0×.");
  });

  it("before the model loads: no line", async () => {
    expect(await render(null)).toBeNull();
  });
});

// Catches: an amount promised for a buy that can't happen, because the chosen
// exchange has no key (4622eaa3f4). The first test above is the permit case.
describe("the next-buy line before the chosen exchange has a key", () => {
  it("Kraken chosen with only a Coinbase key: no amount", async () => {
    const kraken = { ...STATUS, config: { ...STATUS.config, provider: "kraken" } } as unknown as AutoBuyStatus;
    expect(await render(model({}), kraken)).toBe("Next buy: none until you connect Kraken.");
  });
});

// Ethan's ruling, capture review item 3: an inactive membership pauses the line.
describe("the next-buy line when the membership is inactive (capture review item 3)", () => {
  const LAPSED = { ...STATUS, entitlement: { entitled: false, reason: "payment_scope", scope: "payment", expires_at: 1 } } as unknown as AutoBuyStatus;

  it("not entitled: paused — membership inactive", async () => {
    expect(await render(model({}), LAPSED)).toBe("Next buy: paused — membership inactive.");
  });

  it("a token out of date says nothing about the membership: the buy waits, and nobody paid up reads that it is inactive", async () => {
    const unread = { ...STATUS, entitlement: { entitled: false, reason: "expired", scope: "full", expires_at: 1 } } as unknown as AutoBuyStatus;
    const line = await render(model({}), unread);
    expect(line).toMatch(/waits/);
    expect(line).not.toMatch(/inactive|paused/);
  });

  it("not entitled wins over the 0× tier and over a missing model", async () => {
    expect(await render(model({ ratio: 3.2, multiplier: 0, next_buy_usd: 0 }), LAPSED)).toBe("Next buy: paused — membership inactive.");
    expect(await render(null, LAPSED)).toBe("Next buy: paused — membership inactive.");
  });
});
