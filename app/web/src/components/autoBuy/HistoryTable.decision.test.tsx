// powerlaw-dca R24: the history table shows each run's DECISION — the price,
// fair value, ratio and tier behind it — and no zone or Z-score. Rows written
// before the release carry NULLs there and show empty cells: nothing is
// computed after the fact.
//
// Harness as in HistoryTable.holdEnd.test.tsx; the API is stubbed.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import type { AutoBuyRun } from "../../api/client";

const stub = vi.hoisted(() => ({
  getAutoBuyHistory: vi.fn(),
}));

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});

import HistoryTable from "./HistoryTable";

function run(over: Partial<AutoBuyRun> = {}): AutoBuyRun {
  return {
    id: 7,
    scheduled_for: 1894017000,
    multiplier: 1,
    decision_price_usd: 42500,
    model_a: 1,
    model_b: 1,
    fair_value_usd: 50000,
    ratio: 0.85,
    base_unit_usd: 100,
    intended_buy_usd: 100,
    status: "buy_filled",
    filled_btc: 0.00235,
    filled_usd: 100,
    filled_at: 1894017600,
    provider: "coinbase",
    hold_ends_at: null,
    ...over,
  };
}

let host: HTMLDivElement;
let root: Root;

async function render(): Promise<void> {
  await act(async () => { root.render(React.createElement(HistoryTable, {})); });
  await act(async () => { await Promise.resolve(); });
}

const headers = (): string[] => Array.from(host.querySelectorAll("thead th")).map((th) => th.textContent?.trim() ?? "");
const cell = (col: string): string | null => host.querySelector(`tbody td[data-col='${col}']`)?.textContent ?? null;

beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

describe("the decision columns", () => {
  it("headers: price, fair value, % of fair value and tier — no zone, no Z-score", async () => {
    stub.getAutoBuyHistory.mockResolvedValue({ rows: [run()], total: 1, limit: 25, offset: 0 });
    await render();
    const h = headers();
    expect(h).toEqual(expect.arrayContaining(["Price", "Fair value", "% of fair value", "Tier"]));
    expect(h).not.toContain("Zone");
    expect(h).not.toContain("Z-Score");
  });

  it("a run with a decision shows its figures", async () => {
    stub.getAutoBuyHistory.mockResolvedValue({ rows: [run()], total: 1, limit: 25, offset: 0 });
    await render();
    expect(cell("price")).toBe("$42,500.00");
    expect(cell("fair-value")).toBe("$50,000.00");
    expect(cell("ratio")).toBe("85%");
    expect(cell("tier")).toBe("1×");
  });

  it("a pre-release row's NULLs are EMPTY cells — and the row still renders", async () => {
    stub.getAutoBuyHistory.mockResolvedValue({
      rows: [run({ decision_price_usd: null, model_a: null, model_b: null, fair_value_usd: null, ratio: null, multiplier: 2 })],
      total: 1, limit: 25, offset: 0,
    });
    await render();
    // Paired with a positive, so an empty render cannot pass.
    expect(host.querySelector("tbody .badge")?.textContent).toBe("FILLED");
    expect(cell("price")).toBe("");
    expect(cell("fair-value")).toBe("");
    expect(cell("ratio")).toBe("");
    // The stored multiplier is still shown: it is a fact of the row.
    expect(cell("tier")).toBe("2×");
  });

  it("the one-cell rows span every column", async () => {
    stub.getAutoBuyHistory.mockResolvedValue({ rows: [], total: 0, limit: 25, offset: 0 });
    await render();
    const td = host.querySelector("tbody td");
    expect(td?.textContent).toBe("No runs yet.");
    expect(Number(td?.getAttribute("colspan"))).toBe(headers().length);
  });
});

describe("statuses", () => {
  it("skipped_not_entitled has its own badge and filter option", async () => {
    stub.getAutoBuyHistory.mockResolvedValue({
      rows: [run({ status: "skipped_not_entitled", filled_btc: null, filled_usd: null, filled_at: null })],
      total: 1, limit: 25, offset: 0,
    });
    await render();
    expect(host.querySelector("tbody .badge")?.textContent).toBe("MEMBERSHIP INACTIVE");
    const values = Array.from(host.querySelectorAll("select option")).map((o) => (o as HTMLOptionElement).value);
    expect(values).toContain("skipped_not_entitled");
  });

  it("skipped_stale_data keeps its option and badge, for history", async () => {
    stub.getAutoBuyHistory.mockResolvedValue({
      rows: [run({ status: "skipped_stale_data", filled_btc: null, filled_usd: null, filled_at: null })],
      total: 1, limit: 25, offset: 0,
    });
    await render();
    expect(host.querySelector("tbody .badge")?.textContent).toBe("SKIPPED");
    const values = Array.from(host.querySelectorAll("select option")).map((o) => (o as HTMLOptionElement).value);
    expect(values).toContain("skipped_stale_data");
  });
});

// Ethan's rulings from the capture review: item 2, the Reason column's words
// with the code in the tooltip; item 4, money cells in the page's dollars.
describe("capture review: the Reason column and the money cells", () => {
  const reasonCell = (): HTMLElement | null => host.querySelector("tbody td[data-col='reason']");

  it("a mapped code reads words, the raw code in the title", async () => {
    stub.getAutoBuyHistory.mockResolvedValue({
      rows: [run({ status: "skipped_cap_hit", error_code: "single_buy_cap:1500>1000", filled_btc: null, filled_usd: null })],
      total: 1, limit: 25, offset: 0,
    });
    await render();
    expect(reasonCell()?.textContent).toBe("Over the $1,000.00 single-buy limit");
    expect(reasonCell()?.getAttribute("title")).toBe("single_buy_cap:1500>1000");
  });

  it("membership: Membership inactive, code in the title", async () => {
    stub.getAutoBuyHistory.mockResolvedValue({
      rows: [run({ status: "skipped_not_entitled", error_code: "payment_scope", filled_btc: null, filled_usd: null })],
      total: 1, limit: 25, offset: 0,
    });
    await render();
    expect(reasonCell()?.textContent).toBe("Membership inactive");
    expect(reasonCell()?.getAttribute("title")).toBe("payment_scope");
  });

  it("FALLBACK — an unmapped code is shown as now, with no title", async () => {
    stub.getAutoBuyHistory.mockResolvedValue({
      rows: [run({ status: "failed_buy", error_code: "insufficient_funds", filled_btc: null, filled_usd: null })],
      total: 1, limit: 25, offset: 0,
    });
    await render();
    expect(reasonCell()?.textContent).toBe("insufficient_funds");
    expect(reasonCell()?.hasAttribute("title")).toBe(false);
  });

  it("item 4: Intended and Filled USD with commas", async () => {
    stub.getAutoBuyHistory.mockResolvedValue({
      rows: [run({ intended_buy_usd: 1234.5, filled_usd: 1234.5 })],
      total: 1, limit: 25, offset: 0,
    });
    await render();
    expect(cell("intended-usd")).toBe("$1,234.50");
    expect(cell("filled-usd")).toBe("$1,234.50");
  });
});
