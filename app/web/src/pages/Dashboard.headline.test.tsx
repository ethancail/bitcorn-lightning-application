// guards: money, logic
// catches: "All systems healthy" shown after a failed read, or while Lightning is unsynced, or no channel is active
// PR 6 on the treasury dashboard:
//   H2 — the headline numbers are the treasury's own money: 24-hour net,
//        total capital (the balances' total), capital deployed. Before
//        anything loads each reads "—", never 0.
//   J7 — Revenue Yield shows revenue_per_1m_sats_deployed, not the
//        revenue_yield fraction it used to round to 0.
//   signs — a negative net or yield keeps its minus sign, and the 24-hour
//        rebalance cost reads as a cost: 0 is "0", anything else is negative.
//
// Harness: createRoot + act, vi.mock of the API client; the chart is a stub.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import { MemoryRouter } from "react-router-dom";

const stub = vi.hoisted(() => ({
  getAlerts: vi.fn(),
  getTreasuryMetrics: vi.fn(),
  getNodeBalances: vi.fn(),
  getNode: vi.fn(),
  getExchangeRate: vi.fn(async () => ({ usd: 60_000, state: "fresh" })),
}));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});
vi.mock("../components/BitcoinPriceGraph", () => ({ default: () => null }));
vi.mock("../components/SubscriptionRevenuePanel", () => ({ default: () => null }));
vi.mock("../components/RailFeeRevenuePanel", () => ({ default: () => null }));

import Dashboard from "./Dashboard";

const period = (net: number, rebalance = 0) => ({
  inbound_sats: 0, outbound_sats: 0, outbound_fees_sats: 0, forwarded_fees_sats: 0,
  rebalance_costs_sats: rebalance, net_sats: net,
});

const metrics = (o: { per1m?: number; fraction?: number; deployed?: number; net24?: number; rebalance24?: number; active?: number } = {}) => ({
  as_of: 0,
  all_time: period(9_000),
  last_24h: period(o.net24 ?? 1_234, o.rebalance24 ?? 0),
  liquidity: {
    channels_total: { local_sats: 0, remote_sats: 0, capacity_sats: 0, active_count: o.active ?? 2, total_count: 3 },
    treasury_channel: null,
  },
  capital_efficiency: {
    capital_deployed_sats: o.deployed ?? 7_500_000,
    revenue_yield: o.fraction ?? 0.001234,
    revenue_per_1m_sats_deployed: o.per1m ?? 1_234,
    runway_days: null,
  },
});

const balances = { onchain_sats: 2_000_000, lightning_sats: 7_000_000, total_sats: 9_000_000 };

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  stub.getNodeBalances.mockResolvedValue(balances);
  stub.getNode.mockResolvedValue({ synced_to_chain: 1 });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function renderWith(m: unknown, alerts: unknown[] = []) {
  stub.getTreasuryMetrics.mockResolvedValue(m);
  stub.getAlerts.mockResolvedValue(alerts);
  await act(async () => {
    root.render(React.createElement(MemoryRouter, null, React.createElement(Dashboard)));
  });
  for (let i = 0; i < 3; i++) await act(async () => { await Promise.resolve(); });
}

const nums = () => [...host.querySelectorAll(".headline .hl-num")].map((e) => e.textContent);

describe("H2: the treasury's headline numbers", () => {
  it("show the user's own money: 24h net, the balances' total, capital deployed", async () => {
    await renderWith(metrics());
    expect(nums()).toEqual(["+1,234", "9,000,000", "7,500,000"]);
  });

  it("before anything loads, each reads \"—\", never 0", async () => {
    stub.getNodeBalances.mockImplementation(() => new Promise(() => {}));
    stub.getTreasuryMetrics.mockImplementation(() => new Promise(() => {}));
    stub.getAlerts.mockImplementation(() => new Promise(() => {}));
    await act(async () => {
      root.render(React.createElement(MemoryRouter, null, React.createElement(Dashboard)));
    });
    expect(nums()).toEqual(["—", "—", "—"]);
  });
});

describe("J7: Revenue Yield", () => {
  const yieldText = () =>
    [...host.querySelectorAll(".figure")].find((f) => f.textContent?.includes("Revenue yield"))!
      .querySelector(".figure-value")!.textContent;

  it("shows sats per 1M deployed (revenue_per_1m_sats_deployed)", async () => {
    await renderWith(metrics({ per1m: 1_234, fraction: 0.001234 }));
    expect(yieldText()).toBe("1,234");
  });

  it("is not the revenue_yield fraction, which rounds to 0", async () => {
    await renderWith(metrics({ per1m: 56, fraction: 0.000056 }));
    expect(yieldText()).toBe("56");
  });
});

// Ruling 3 (2026-12-09): moved from Dashboard.negative.test.tsx, whose subject
// (D3: negative numbers in --text, not red) is cut as colour. These were its
// only checks of the signed figures. Net Sats subtracts rebalance costs, so a
// cost must never read as a gain.
describe("signed figures: a loss or a cost never reads as a gain", () => {
  const rebalanceCost = () => {
    const row = [...host.querySelectorAll(".kv")].find((c) => c.textContent?.includes("Swap and channel costs"));
    expect(row, "the costs row renders").toBeDefined();
    return row!.querySelector(".kv-value")!.textContent;
  };
  const yieldText = () =>
    [...host.querySelectorAll(".figure")].find((f) => f.textContent?.includes("Revenue yield"))!
      .querySelector(".figure-value")!.textContent;

  it("a negative 24-hour net keeps its minus sign", async () => {
    await renderWith(metrics({ net24: -500 }));
    expect(nums()[0]).toBe("−500");
  });

  it("a negative Revenue Yield keeps its minus sign", async () => {
    await renderWith(metrics({ per1m: -20 }));
    expect(yieldText()).toBe("-20");
  });

  it("the 24-hour rebalance cost: 0 reads 0; 1,234 reads −1,234", async () => {
    await renderWith(metrics({ rebalance24: 0 }));
    expect(rebalanceCost()).toBe("0sats");
    await act(async () => root.unmount());
    root = createRoot(host);
    await renderWith(metrics({ rebalance24: 1_234 }));
    expect(rebalanceCost()).toBe("−1,234sats");
  });
});

describe("the all-clear is shown only when it is known", () => {
  const allClear = () => host.textContent!.includes("All systems healthy");

  it("shows when the alerts loaded empty, Lightning is synced and a channel is active", async () => {
    await renderWith(metrics());
    expect(allClear()).toBe(true);
  });

  it.each<[string, () => void]>([
    ["Lightning is not synced", () => stub.getNode.mockResolvedValue({ synced_to_chain: 0 })],
    ["no channel is active", () => stub.getTreasuryMetrics.mockResolvedValue(metrics({ active: 0 }))],
    ["the alerts could not be read", () => stub.getAlerts.mockRejectedValue(new Error("down"))],
    ["the node could not be read", () => stub.getNode.mockRejectedValue(new Error("down"))],
  ])("goes away at the next poll when %s", async (_name, breakIt) => {
    vi.useFakeTimers();
    try {
      await renderWith(metrics());
      expect(allClear()).toBe(true);
      breakIt();
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(allClear()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
