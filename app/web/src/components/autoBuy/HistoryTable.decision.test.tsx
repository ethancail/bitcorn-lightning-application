// guards: consent-text
// powerlaw-dca R24: the history table shows each run's DECISION — the price,
// fair value, ratio and tier behind it. Rows written before the release carry
// NULLs there and show empty cells: nothing is computed after the fact. Lean
// rule (2026-12-03): headers, badges, layout and the mapped Reason wording are
// not pinned; the figures, the filter options and the Reason fallback are.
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
});

describe("statuses", () => {
  it("skipped_not_entitled has its own filter option", async () => {
    stub.getAutoBuyHistory.mockResolvedValue({
      rows: [run({ status: "skipped_not_entitled", filled_btc: null, filled_usd: null, filled_at: null })],
      total: 1, limit: 25, offset: 0,
    });
    await render();
    const values = Array.from(host.querySelectorAll("select option")).map((o) => (o as HTMLOptionElement).value);
    expect(values).toContain("skipped_not_entitled");
  });

  it("skipped_stale_data keeps its filter option, for history", async () => {
    stub.getAutoBuyHistory.mockResolvedValue({
      rows: [run({ status: "skipped_stale_data", filled_btc: null, filled_usd: null, filled_at: null })],
      total: 1, limit: 25, offset: 0,
    });
    await render();
    const values = Array.from(host.querySelectorAll("select option")).map((o) => (o as HTMLOptionElement).value);
    expect(values).toContain("skipped_stale_data");
  });
});

// Ethan's ruling from the capture review, item 2: the Reason column's words,
// with the code in the tooltip — its fallback.
describe("capture review: the Reason column", () => {
  const reasonCell = (): HTMLElement | null => host.querySelector("tbody td[data-col='reason']");

  it("FALLBACK — an unmapped code is shown as now, with no title", async () => {
    stub.getAutoBuyHistory.mockResolvedValue({
      rows: [run({ status: "failed_buy", error_code: "insufficient_funds", filled_btc: null, filled_usd: null })],
      total: 1, limit: 25, offset: 0,
    });
    await render();
    expect(reasonCell()?.textContent).toBe("insufficient_funds");
    expect(reasonCell()?.hasAttribute("title")).toBe(false);
  });
});
