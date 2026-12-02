// powerlaw-dca R13: the Strategy form saves the base amount, the schedule and
// the currency preference — and NO multipliers. The API refuses a body that
// carries zone_multipliers (400 multipliers_fixed), so a form that still sent
// them could never save at all.
//
// R4/R21: the save response's cap warning is shown.
//
// Harness as in StrategyTab.missedBlock.test.tsx; the API is stubbed.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import type { AutoBuyStatus } from "../../api/client";

const stub = vi.hoisted(() => ({
  patchAutoBuyConfig: vi.fn(),
  getAutoBuyHistory: vi.fn(async () => ({ rows: [], total: 0, limit: 25, offset: 0 })),
}));

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});
vi.mock("./CoinbaseCard", () => ({ default: () => React.createElement("div") }));
vi.mock("./HistoryTable", () => ({ default: () => React.createElement("div") }));

import StrategyTab from "./StrategyTab";

function status(over: Record<string, unknown> = {}): AutoBuyStatus {
  return {
    config: {
      enabled: false,
      base_unit_usd: 100,
      frequency: "weekly",
      currency_preference: "usd_only",
      withdraw_address: "bc1qstub",
      withdraw_address_whitelisted_at: 1,
      sweep_day_of_week: 0,
      consecutive_failures: 0,
      paused_reason: null,
      last_run_at: null,
      next_run_at: null,
      provider: "coinbase",
      cap_warning: null,
      ...over,
    },
    entitlement: { entitled: true, scope: "full", expires_at: 1 },
    credentials: null,
    kraken_credentials: null,
    balance_snapshot: null,
    funds: null,
    in_flight: [],
    recent: [],
    missed: null,
    missed_error: null,
  } as unknown as AutoBuyStatus;
}

let host: HTMLDivElement;
let root: Root;

async function render(s: AutoBuyStatus): Promise<void> {
  await act(async () => { root.render(React.createElement(StrategyTab, { status: s, onRefresh: async () => {} })); });
  await act(async () => { await Promise.resolve(); });
}
const btn = (label: string): HTMLButtonElement | undefined =>
  Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
async function save(): Promise<void> {
  await act(async () => { btn("Save Strategy")!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await act(async () => { await Promise.resolve(); });
}
async function setValue(el: HTMLInputElement | HTMLSelectElement, value: string): Promise<void> {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}
const strategyPanel = (): Element | undefined =>
  Array.from(host.querySelectorAll(".panel")).find((p) => p.querySelector(".panel-header")?.textContent?.trim() === "Strategy");

beforeEach(() => {
  vi.clearAllMocks();
  stub.patchAutoBuyConfig.mockResolvedValue({ ok: true, config: {}, cap_warning: null });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

describe("R13: the Strategy save sends no multipliers", () => {
  it("sends exactly base, frequency and currency preference — and the edited values", async () => {
    await render(status());
    const panel = strategyPanel()!;
    await setValue(panel.querySelector("input[type='number']") as HTMLInputElement, "150");
    await setValue(panel.querySelectorAll("select")[0] as HTMLSelectElement, "daily");
    await save();

    expect(stub.patchAutoBuyConfig).toHaveBeenCalledTimes(1);
    const body = stub.patchAutoBuyConfig.mock.calls[0][0] as Record<string, unknown>;
    // Permitting: the save went out with the member's values…
    expect(body).toEqual({ base_unit_usd: 150, frequency: "daily", currency_preference: "usd_only" });
    // …and none of the keys the API refuses.
    for (const k of ["zone_multipliers", "multipliers", "tiers"]) expect(body, k).not.toHaveProperty(k);
    expect(host.textContent).toContain("Saved.");
  });

  it("the form has no multiplier inputs: one number input, the base", async () => {
    await render(status());
    const panel = strategyPanel()!;
    expect(panel.querySelectorAll("input[type='number']")).toHaveLength(1);
    expect(panel.textContent).not.toContain("Multipliers");
    expect(panel.textContent).toContain("the tiers are fixed");
  });
});

describe("R4/R21: the cap warning", () => {
  it("shows the save response's warning", async () => {
    stub.patchAutoBuyConfig.mockResolvedValue({
      ok: true, config: {},
      cap_warning: { multiplier: 3, exceeded: [{ cap: "7d", cap_usd: 500, spend_usd: 2100, buys: 7 }] },
    });
    await render(status({ frequency: "daily" }));
    expect(strategyPanel()!.querySelector("[data-testid='cap-warning']")).toBeNull();
    await save();
    const w = strategyPanel()!.querySelector("[data-testid='cap-warning']")?.textContent ?? "";
    expect(w).toContain("At 3×, 7 buys in 7 days would total $2,100.00, over the $500.00 7-day limit.");
  });

  it("shows the status's standing warning before any save", async () => {
    await render(status({ cap_warning: { multiplier: 3, exceeded: [{ cap: "single", cap_usd: 250, spend_usd: 300, buys: 1 }] } }));
    expect(strategyPanel()!.querySelector("[data-testid='cap-warning']")?.textContent).toContain(
      "At 3×, one buy would be $300.00, over the $250.00 single-buy limit.",
    );
  });

  it("a save that clears the warning removes it", async () => {
    await render(status({ cap_warning: { multiplier: 3, exceeded: [{ cap: "single", cap_usd: 250, spend_usd: 300, buys: 1 }] } }));
    await save();
    expect(host.textContent).toContain("Saved.");
    expect(strategyPanel()!.querySelector("[data-testid='cap-warning']")).toBeNull();
  });
});
