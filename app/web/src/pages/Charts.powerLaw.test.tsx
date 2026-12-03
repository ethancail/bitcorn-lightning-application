// powerlaw-dca R23: the Charts page reads the model for its trend and tier
// lines: the chart is handed the served model, and null when the model route
// fails. (Lean rule, 2026-12-03: the legend's labels and the notice's wording
// are not pinned.)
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

describe("the Charts page's power-law lines come from the served model", () => {
  it("the chart gets the served model", async () => {
    stub.getAutoBuyModel.mockResolvedValue(MODEL);
    await renderPage();
    expect(seen.models.at(-1)).toEqual(MODEL);
    expect(host.querySelector("[data-testid='power-law-unavailable']")).toBeNull();
  });

  it("the model route failing: the chart is handed no model", async () => {
    stub.getAutoBuyModel.mockRejectedValue(Object.assign(new Error("down"), { status: 500 }));
    await renderPage();
    expect(seen.models.at(-1)).toBeNull();
  });
});
