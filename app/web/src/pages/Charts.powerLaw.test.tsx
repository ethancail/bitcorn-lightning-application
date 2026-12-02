// powerlaw-dca R23: the Charts page reads the model for its trend and tier
// lines. The legend follows the served tiers; when the model route fails, the
// price history still draws and the page says the lines are missing.
//
// The chart components are stubbed (recharts draws nothing at jsdom's zero
// size); the PowerLawChart stub records the model it is handed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";

const seen = vi.hoisted(() => ({ models: [] as unknown[] }));
const stub = vi.hoisted(() => ({ getAutoBuyModel: vi.fn() }));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});
vi.mock("../components/PowerLawChart", () => ({
  default: (p: { model: unknown }) => { seen.models.push(p.model); return null; },
}));
vi.mock("../components/MovingAveragesChart", () => ({ default: () => null }));
vi.mock("../components/CornBitcoinChart", () => ({ default: () => null }));
vi.mock("../components/CornMovingAveragesChart", () => ({ default: () => null }));
vi.mock("../components/CommodityPricesPanel", () => ({ default: () => null }));

import Charts from "./Charts";

const MODEL = {
  model: { a: 1, b: 1, genesis_date: "2009-01-03", days_per_year: 365.25, spot_max_age_minutes: 15 },
  tiers: [
    { from: 0, below: 0.5, multiplier: 3 },
    { from: 0.5, below: 0.7, multiplier: 2 },
    { from: 0.7, below: 1.4, multiplier: 1 },
    { from: 1.4, below: 2.0, multiplier: 0.5 },
    { from: 2.0, below: 3.0, multiplier: 0.25 },
    { from: 3.0, below: null, multiplier: 0 },
  ],
  today: {},
};

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.clearAllMocks();
  seen.models = [];
  // Coinbase spot/historic settle at once, so the chart (not LOADING…) renders.
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("offline"))));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.unstubAllGlobals();
});

async function renderPage(): Promise<void> {
  await act(async () => { root.render(React.createElement(Charts)); });
  for (let i = 0; i < 3; i++) await act(async () => { await Promise.resolve(); });
}

const text = (): string => host.textContent ?? "";
const legend = (): string => host.querySelector("[data-testid='power-law-legend']")?.textContent ?? "";

describe("the Charts page's power-law lines come from the served model", () => {
  it("the legend names the trend and each served tier boundary; the chart gets the model", async () => {
    stub.getAutoBuyModel.mockResolvedValue(MODEL);
    await renderPage();
    for (const l of ["BTC Price", "Fair value (power law)", "300% of fair value", "200% of fair value", "140% of fair value", "70% of fair value", "50% of fair value"]) {
      expect(legend(), l).toContain(l);
    }
    expect(legend()).not.toContain("Pctl");
    expect(seen.models.at(-1)).toEqual(MODEL);
    expect(host.querySelector("[data-testid='power-law-unavailable']")).toBeNull();
  });

  it("NEGATIVE CONTROL — different served tiers, a different legend", async () => {
    stub.getAutoBuyModel.mockResolvedValue({ ...MODEL, tiers: [{ from: 0, below: 0.6, multiplier: 4 }, { from: 0.6, below: null, multiplier: 1 }] });
    await renderPage();
    expect(legend()).toContain("60% of fair value");
    expect(legend()).not.toContain("300% of fair value");
  });

  it("the model route failing: the price history draws alone, and the page says why", async () => {
    stub.getAutoBuyModel.mockRejectedValue(Object.assign(new Error("down"), { status: 500 }));
    await renderPage();
    expect(host.querySelector("[data-testid='power-law-unavailable']")?.textContent).toContain(
      "The power-law trend and tier lines aren't shown: this node couldn't load the model.",
    );
    expect(legend()).toBe("BTC Price");
    expect(seen.models.at(-1)).toBeNull();
  });
});
