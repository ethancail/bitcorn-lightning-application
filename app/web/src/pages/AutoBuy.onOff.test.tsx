// guards: money, consent-text
// Catches: Enable starting purchases, or Execute Now making one, at a plan that isn't the
// one on the screen or that nobody could read, and a
// Pause whose answer was lost leaving the member with no word, or reading as paused.
//
// The page is rendered, not the card: the form and the switch stand in different places.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import { MemoryRouter } from "react-router-dom";

const NOW = 1789646400;

const stub = vi.hoisted(() => ({
  getAutoBuyStatus: vi.fn(),
  getAutoBuyModel: vi.fn(async () => { throw new Error("not in this test"); }),
  getAutoBuyAlerts: vi.fn(async () => []),
  enableAutoBuy: vi.fn(),
  pauseAutoBuy: vi.fn(),
  executeAutoBuyNow: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});
vi.mock("../components/autoBuy/CoinbaseCard", () => ({ default: () => React.createElement("div") }));
vi.mock("../components/autoBuy/HistoryTable", () => ({ default: () => React.createElement("div") }));

import AutoBuy from "./AutoBuy";

const UNSAVED = "You changed your plan but haven't saved it. Press Save Strategy first, then turn Auto-Buy on.";
const NO_ANSWER = "Your node didn't answer, so Auto-Buy may still be on. Check that your node is running, then press Pause again.";

/** What the stand-in node holds. */
let node: { enabled: boolean; paused_reason: string | null; base_unit_usd: number; frequency: string };

let host: HTMLDivElement;
let root: Root;

const text = () => host.textContent ?? "";
const btn = (label: string) =>
  Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
const amount = () => host.querySelector("input[type='number']") as HTMLInputElement;
const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function press(label: string): Promise<void> {
  const b = btn(label);
  expect(b, `the button "${label}"`).toBeDefined();
  expect(b!.disabled, `"${label}" can be pressed`).toBe(false);
  await act(async () => { b!.click(); });
  await settle();
}
async function type(value: string): Promise<void> {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { set.call(amount(), value); amount().dispatchEvent(new Event("input", { bubbles: true })); });
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  node = { enabled: false, paused_reason: "user_paused", base_unit_usd: 50, frequency: "weekly" };
  stub.getAutoBuyStatus.mockImplementation(async () => ({
    config: {
      currency_preference: "usd_only", withdraw_address: "bc1qstub", withdraw_address_whitelisted_at: NOW,
      sweep_day_of_week: 0, consecutive_failures: 0, last_run_at: null, next_run_at: null,
      cap_warning: null, provider: "coinbase", hold_seconds: 72 * 3600, ...node,
    },
    entitlement: { entitled: true, scope: "full", expires_at: NOW * 1000 },
    credentials: { key_name: "stub", connected_at: NOW, last_verified_at: NOW },
    kraken_credentials: null, in_flight: [], recent: [], missed: null, missed_error: null,
  }));
  stub.enableAutoBuy.mockImplementation(async () => { node = { ...node, enabled: true, paused_reason: null }; });
  stub.pauseAutoBuy.mockImplementation(async () => { node = { ...node, enabled: false, paused_reason: "user_paused" }; });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.useRealTimers();
});

async function open(): Promise<void> {
  await act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(AutoBuy))); });
  await settle();
  await press("DCA Strategy");
}

describe("Enable starts only the plan on the screen", () => {
  it("an unsaved change: nothing starts, and the page says to save first", async () => {
    await open();
    await type("200");
    await press("Enable");
    expect(stub.enableAutoBuy).not.toHaveBeenCalled();
    expect(text()).toContain(UNSAVED);
  });

  it("typed and set back to what the node holds: it starts (permitting control)", async () => {
    await open();
    await type("200");
    await type("50");
    await press("Enable");
    expect(stub.enableAutoBuy).toHaveBeenCalledTimes(1);
    expect(text()).not.toContain(UNSAVED);
  });

  it("the plan was changed elsewhere since the page last read it: nothing starts, and the screen shows the node's plan", async () => {
    await open();
    node = { ...node, base_unit_usd: 5000 };
    await press("Enable");
    expect(stub.enableAutoBuy).not.toHaveBeenCalled();
    expect(amount().value).toBe("5000");
  });
});

describe("Execute Now buys only by the plan on the screen", () => {
  beforeEach(() => {
    node = { ...node, enabled: true, paused_reason: null };
    vi.spyOn(window, "confirm").mockReturnValue(true);
  });
  afterEach(() => { vi.mocked(window.confirm).mockRestore(); });

  it("an unsaved change: nothing is bought or asked, and the page says to save first", async () => {
    await open();
    await type("200");
    await press("Execute Now");
    expect(stub.executeAutoBuyNow).not.toHaveBeenCalled();
    expect(window.confirm).not.toHaveBeenCalled();
    expect(text()).toContain("Press Save Strategy first, then press Execute Now again.");
  });

  it("the plan was changed elsewhere: nothing is bought, and the screen shows the node's plan", async () => {
    await open();
    node = { ...node, base_unit_usd: 5000 };
    await press("Execute Now");
    expect(stub.executeAutoBuyNow).not.toHaveBeenCalled();
    expect(text()).toMatch(/nothing was bought/i);
    expect(amount().value).toBe("5000");
  });

  it("the node can't be read: nothing is bought", async () => {
    await open();
    stub.getAutoBuyStatus.mockRejectedValue(new TypeError("Failed to fetch"));
    await press("Execute Now");
    expect(stub.executeAutoBuyNow).not.toHaveBeenCalled();
    expect(text()).toMatch(/nothing was bought/i);
  });

  it("the plan on the screen is the node's: it buys (permitting control)", async () => {
    await open();
    await type("200");
    await type("50");
    await press("Execute Now");
    expect(stub.executeAutoBuyNow).toHaveBeenCalledTimes(1);
  });
});

describe("a Pause whose answer is lost", () => {
  beforeEach(() => { node = { ...node, enabled: true, paused_reason: null }; });

  it("the node didn't pause: says it may still be on, never paused, and Pause can be pressed again", async () => {
    stub.pauseAutoBuy.mockImplementationOnce(() => new Promise(() => {})); // never answers
    await open();
    await press("Pause");
    await settle(29_000);
    expect(text()).toContain(NO_ANSWER);
    expect(text()).not.toMatch(/Auto-Buy paused|○ Paused/);
    await press("Pause");
    expect(text()).toContain("Auto-Buy paused.");
    expect(text()).not.toContain(NO_ANSWER);
  });

  it("the node did pause: says so (permitting control)", async () => {
    stub.pauseAutoBuy.mockImplementationOnce(async () => {
      node = { ...node, enabled: false, paused_reason: "user_paused" };
      throw new TypeError("Failed to fetch");
    });
    await open();
    await press("Pause");
    await settle(29_000);
    expect(text()).toContain("Auto-Buy paused.");
    expect(text()).not.toContain(NO_ANSWER);
  });
});
