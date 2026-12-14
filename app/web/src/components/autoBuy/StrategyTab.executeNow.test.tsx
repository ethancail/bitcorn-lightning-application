// guards: consent-text, trust
// kraken-unknown-outcome (rulings 2026-12-14, decision 7): what the member
// agrees to when pressing Execute Now. The route makes the scheduled buy due
// NOW (it moves the schedule cursor to now and runs a tick), so the confirm
// text must say a buy is placed now and the schedule restarts from it. It used
// to say the opposite ("will only place a buy if the schedule is due"). And a
// declined confirm sends nothing.
//
// Harness: StrategyTab.krakenCopy.test.tsx's (createRoot inside act(), the API
// stubbed; the web's network guard fails any real request).

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import type { AutoBuyStatus } from "../../api/client";

const stub = vi.hoisted(() => ({
  executeAutoBuyNow: vi.fn(async () => ({ ok: true as const })),
  getAutoBuyHistory: vi.fn(async () => ({ rows: [], total: 0, limit: 25, offset: 0 })),
  getAutoBuyCredentialsStatus: vi.fn(async () => null),
}));

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});

vi.mock("./CoinbaseCard", () => ({ default: () => React.createElement("div", null, "coinbase-card-stub") }));
vi.mock("./KrakenCard", () => ({ default: () => React.createElement("div", null, "kraken-card-stub") }));
vi.mock("./ProviderChoice", () => ({ default: () => React.createElement("div", null, "provider-choice-stub") }));
vi.mock("./HistoryTable", () => ({ default: () => React.createElement("div", null, "history-stub") }));

import StrategyTab from "./StrategyTab";

const NOW = 1789646400;
const status = {
  config: {
    enabled: true, base_unit_usd: 100, frequency: "weekly", currency_preference: "usd_only",
    withdraw_address: "bc1qstub", withdraw_address_whitelisted_at: NOW - 86400, sweep_day_of_week: 0,
    consecutive_failures: 0, paused_reason: null, last_run_at: NOW - 86400, next_run_at: NOW + 6 * 86400,
    cap_warning: null, provider: "kraken", hold_seconds: 7 * 86400,
  },
  entitlement: { entitled: true, scope: "full", expires_at: NOW * 1000 + 86_400_000 },
  credentials: null, in_flight: [], recent: [], missed: null, missed_error: null,
} as unknown as AutoBuyStatus;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  stub.executeAutoBuyNow.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

async function pressExecuteNow(answer: boolean): Promise<string> {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(answer);
  await act(async () => { root.render(React.createElement(StrategyTab, { status, onRefresh: async () => {} })); });
  const button = Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Execute Now");
  expect(button).toBeDefined();
  await act(async () => { button!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  expect(confirm).toHaveBeenCalledTimes(1);
  return String(confirm.mock.calls[0][0]);
}

describe("Execute Now's confirm text", () => {
  it("says a buy is placed now and the schedule restarts from it, never that it buys only if the schedule is due", async () => {
    const text = await pressExecuteNow(false);
    expect(text).toMatch(/places your next scheduled buy now/i);
    expect(text).toMatch(/schedule restarts from now/i);
    expect(text).not.toMatch(/only .*if the schedule is due/i);
  });

  it("declined: nothing is sent", async () => {
    await pressExecuteNow(false);
    expect(stub.executeAutoBuyNow).not.toHaveBeenCalled();
  });

  it("accepted: the request is sent once (permitting control)", async () => {
    await pressExecuteNow(true);
    expect(stub.executeAutoBuyNow).toHaveBeenCalledTimes(1);
  });
});
