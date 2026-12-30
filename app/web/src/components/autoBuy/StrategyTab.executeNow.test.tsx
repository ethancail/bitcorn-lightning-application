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
  executeAutoBuyNow: vi.fn(async (_shown: number | null) => ({ ok: true as const })),
  getAutoBuyStatus: vi.fn(),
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

import StrategyTab from "./strategyTab.testutil";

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
  stub.getAutoBuyStatus.mockReset().mockResolvedValue(status);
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

  it("accepted: the request is sent once, for the scheduled buy the page shows (permitting control)", async () => {
    await pressExecuteNow(true);
    expect(stub.executeAutoBuyNow.mock.calls).toEqual([[status.config!.next_run_at]]);
  });
});

// Catches: the page saying a buy was placed when nothing was bought. The route
// answers ok either way (d2b53ecc08).
describe("what Execute Now did", () => {
  const OLD_BUY = { id: 7, status: "buy_placed", intended_buy_usd: 100, error_code: null };
  const withRuns = (...recent: object[]) => ({ ...status, recent }) as unknown as AutoBuyStatus;
  const outcome = async (after: AutoBuyStatus): Promise<string> => {
    stub.getAutoBuyStatus.mockResolvedValueOnce(withRuns(OLD_BUY)).mockResolvedValueOnce(after);
    await pressExecuteNow(true);
    return host.textContent ?? "";
  };

  it("a skipped buy: nothing was bought, and why, even with a missed interval recorded after it", async () => {
    const text = await outcome(withRuns(
      { id: 9, status: "skipped_missed_interval", intended_buy_usd: null, error_code: null },
      { id: 8, status: "skipped_cap_hit", intended_buy_usd: 100, error_code: "7d_cap:450+100>500" },
      OLD_BUY,
    ));
    expect(text).toContain("Nothing was bought: over the 7-day limit.");
    expect(text).not.toContain("Order placed");
  });

  it("no new run: the last buy is not taken for this one", async () => {
    const text = await outcome(withRuns(OLD_BUY));
    expect(text).toContain("Nothing was bought yet.");
    expect(text).not.toContain("Order placed");
  });

  it("a placed buy: its amount (permitting control)", async () => {
    expect(await outcome(withRuns({ ...OLD_BUY, id: 8 }, OLD_BUY))).toContain("Order placed for $100.00.");
  });
});

// Catches: a second buy. The node bought, its answer never reached the page, and the
// button worked again at once (bug hunt 3, finding 3).
describe("the answer to Execute Now never arrives", () => {
  const OLD_BUY = { id: 7, status: "buy_placed", intended_buy_usd: 100, error_code: null };
  const read = (over: object, ...recent: object[]) => ({ ...status, config: { ...status.config, ...over }, recent }) as unknown as AutoBuyStatus;
  const button = () => Array.from(document.body.querySelectorAll("button")).find((b) => /Execute Now|…/.test(b.textContent ?? ""))!;
  const next = () => act(async () => { await vi.advanceTimersByTimeAsync(3000); });

  beforeEach(() => {
    vi.useFakeTimers();
    stub.executeAutoBuyNow.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  });
  afterEach(() => { vi.useRealTimers(); });

  it("the button stays locked until the node can be read and has finished, and then the page says what was bought", async () => {
    stub.getAutoBuyStatus
      .mockResolvedValueOnce(read({}, OLD_BUY))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(read({ tick_in_flight: true, next_run_at: NOW }, OLD_BUY))
      .mockResolvedValueOnce(read({ next_run_at: NOW + 7 * 86400 }, { ...OLD_BUY, id: 8 }, OLD_BUY));
    await pressExecuteNow(true);
    expect(button().disabled).toBe(true);
    await next();
    expect(button().disabled).toBe(true);
    await next();
    expect(button().disabled).toBe(false);
    expect(host.textContent).toContain("Order placed for $100.00.");
  });

  it("the press never reached the node: says that nothing was bought", async () => {
    stub.getAutoBuyStatus.mockResolvedValue(read({}, OLD_BUY));
    await pressExecuteNow(true);
    expect(button().disabled).toBe(false);
    expect(host.textContent).toContain("Nothing was bought");
    expect(host.textContent).not.toContain("tries again");
  });
});
