// guards: money, trust, consent-text
// The simplified Withdraw (member-first-run-ui slice 3; the ruled design,
// 2026-11-13 §2; Ethan's "recs" to R1–R8, relayed 2026-11-17).
//
//   limits         an amount past the most, or under the minimum, is an error
//                  naming the limit
//   R5             no control sets the over-fee-limit amount without the
//                  "Allow it this once" tick; even the minimum over the limit
//                  leaves the box empty
//   history        a failed read says so: no count, no "No withdrawals yet"
//   R6             the rate: no usable price → sats only, and the no-price
//                  sentence exactly once; stale → "Price as of", dollars kept
//
// The below-minimum variants are WithdrawBitcoin.nothingMovable.test.tsx's.
// Harness: optionCards.pages.test.tsx's.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import { MemoryRouter } from "react-router-dom";

const stub = vi.hoisted(() => ({
  getMemberStats: vi.fn(),
  getMemberLiquidityStatus: vi.fn(),
  getExchangeRate: vi.fn(),
  getSwapHistory: vi.fn(),
  getNodeAddress: vi.fn(),
  getSwapLimits: vi.fn(),
  getSwapLoopOutQuote: vi.fn(),
  initiateSwapLoopOut: vi.fn(),
  getSwap: vi.fn(),
  getSwapOptions: vi.fn(),
}));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  const { getSwapOptions, ...rest } = stub;
  return {
    ...actual,
    api: { ...(actual as any).api, ...rest },
    transfersApi: { ...(actual as any).transfersApi, getSwapOptions },
  };
});

import WithdrawBitcoin from "./WithdrawBitcoin";

const channel = (local = 600_000, isActive = true) => ({
  channel_id: "1", local_sats: local, remote_sats: 1_000_000 - local, capacity_sats: 1_000_000, is_active: isActive,
  room_to_send_sats: local - 10_000, room_to_receive_sats: 1_000_000 - local - 10_000, local_reserve_sats: 10_000, remote_reserve_sats: 10_000,
  pending_outgoing_sats: 0, pending_incoming_sats: 0, commit_fee_sats: 872,
  freshness: { updated_at_ms: Date.now(), age_seconds: 0, staleness: "fresh" },
});

const ALWAYS = { total_sats: 60_000, reserve_sats: 10_000, fee_headroom_sats: 0, swap_buffer_sats: 50_000 };
const limits = (o: { availableNow?: number; daily?: number } = {}) => ({
  loop_available: true,
  loop_out: {
    min_sats: 250_000, max_sats: 2_000_000, daily_max_sats: 5_000_000, daily_remaining_sats: o.daily ?? 5_000_000,
    available_now_sats: o.availableNow ?? 540_000, always_stays: ALWAYS,
  },
  loop_in: { min_sats: 100_000, max_sats: 3_000_000, daily_max_sats: 5_000_000, daily_remaining_sats: 5_000_000, onchain_rule: null, onchain_floor_sats: null, available_now_sats: null },
});

type Reason = "room_low" | "fees_low" | "fees_high" | "over_fee_limit" | "bigger_share" | "keep_room_open";
const WAIT_REASONS: Reason[] = ["fees_high", "bigger_share", "over_fee_limit"];

const OUT = (o: { reason?: Reason; over?: boolean; quote?: "ok" | "unavailable"; nowAmount?: number; limitChecked?: boolean } = {}) => {
  const reason = o.reason ?? (o.over ? "over_fee_limit" : "bigger_share");
  const waitRec = WAIT_REASONS.includes(reason);
  const unq = o.quote === "unavailable";
  return {
    direction: "loop_out", state: "ok", strategy: "save", floor_sats: 70_000, room_sats: 380_000, calm: "unknown",
    min_sats: 250_000, trigger_sats: null, quote_state: o.quote ?? "ok", fee_limit_checked: o.limitChecked ?? true, reason,
    cards: [
      { key: "now", amount_sats: unq ? 540_000 : o.nowAmount ?? 531_600, fee_sats: unq ? null : 8_316, over_fee_limit: !!o.over, recommended: !waitRec },
      { key: "wait_bigger", amount_sats: 850_000, fee_sats: null, over_fee_limit: false, recommended: waitRec },
    ],
  };
};

const FRESH = { usd: 100_000, source: "coinbase", fetched_at: Date.now(), age_ms: 0, state: "fresh" };

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  stub.getMemberStats.mockResolvedValue({ treasury_channel: channel() });
  stub.getMemberLiquidityStatus.mockResolvedValue(null);
  stub.getExchangeRate.mockResolvedValue(FRESH);
  stub.getSwapHistory.mockResolvedValue({ swaps: [] });
  stub.getNodeAddress.mockResolvedValue({ address: "bcrt1qtestaddress" });
  stub.getSwapLimits.mockResolvedValue(limits());
  stub.getSwapOptions.mockResolvedValue(OUT());
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

async function mount() {
  await act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(WithdrawBitcoin))); });
  for (let i = 0; i < 8; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function remount() {
  await act(async () => { root.unmount(); });
  root = createRoot(host);
  await mount();
}

const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ");
const text = () => norm(host.textContent);
const amountValue = () => (host.querySelector('input[aria-label="Amount"]') as HTMLInputElement | null)?.value.replace(/[^0-9]/g, "") ?? "";
const button = (label: string) => [...host.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === label) as HTMLButtonElement | undefined;
async function typeAmount(value: string) {
  const input = host.querySelector('input[aria-label="Amount"]') as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

// ─── Limits ─────────────────────────────────────────────────────────────────
describe("the limits", () => {
  it("errors only past a limit: over the most, under the minimum", async () => {
    await mount();
    await typeAmount("600000");
    expect(text()).toContain("The most you can withdraw right now is 540,000 sats.");
    await typeAmount("200000");
    expect(text()).toContain("Withdrawal must be at least 250,000 sats.");
    await typeAmount("300000");
    expect(host.querySelector(".withdraw-error")).toBeNull();
  });
});

// ─── R6: the rate (Ethan's W5 rulings (1) and (3), 2026-12-11) ────────────────
// Restored from 2fc33b6. The sentence is pinned here as text: the component
// test that once owned its copy was cut in W3.
describe("R6 — the rate's states", () => {
  const NO_PRICE = "The bitcoin price isn't available right now, so amounts are shown in sats.";
  const sentences = () => text().split(NO_PRICE).length - 1;
  const upToLines = () => [...host.querySelectorAll("[data-testid='withdraw-answer'] [data-line]")].map((e) => e.getAttribute("data-line"));

  for (const [name, setup] of [
    ["the read failed (null)", () => stub.getExchangeRate.mockRejectedValue(new Error("down"))],
    ["state none", () => stub.getExchangeRate.mockResolvedValue({ usd: null, source: "coinbase", fetched_at: null, age_ms: null, state: "none" })],
    ["no usd", () => stub.getExchangeRate.mockResolvedValue({ ...FRESH, usd: null })],
  ] as const) {
    it(`no price, ${name}: sats only, and the sentence exactly once`, async () => {
      setup();
      await mount();
      expect(sentences()).toBe(1);
      expect(upToLines()).toEqual(["sats"]);
      expect(host.querySelector("[data-testid='withdraw-answer']")?.textContent).not.toContain("$");
      expect(text()).not.toContain("Price as of");
    });
  }

  it("stale: 'Price as of …' by the lead, dollars shown, no sentence", async () => {
    stub.getExchangeRate.mockResolvedValue({ ...FRESH, state: "stale", fetched_at: Date.now() - 2 * 3600_000 });
    await mount();
    expect(text()).toContain("Price as of");
    expect(sentences()).toBe(0);
    expect(upToLines()).toEqual(["usd", "sats"]);
  });
});

// ─── R5: no over-limit amount without the tick ──────────────────────────────
describe("R5 — no control sets the over-limit amount without 'Allow it this once'", () => {
  // The most (500,000) is over the fee limit and equals a preset, so a preset
  // that reached it would bypass the tick.
  beforeEach(() => {
    stub.getSwapOptions.mockResolvedValue(OUT({ over: true, nowAmount: 500_000 }));
  });

  it("there is no Max button", async () => {
    await mount();
    expect(button("Max")).toBeUndefined();
  });

  it("every other control leaves the amount short of the most", async () => {
    await mount();
    const controls = [
      ...[...host.querySelectorAll("button")].filter((b) => (b.textContent ?? "").trim() !== "Use the most"),
      ...host.querySelectorAll(".withdraw-presets input"),
    ] as HTMLElement[];
    expect(controls.length, "the scan sees the page's controls").toBeGreaterThan(3);
    for (const c of controls) {
      if ((c as HTMLButtonElement).disabled) continue;
      const label = (c.textContent || (c as HTMLInputElement).value || "").trim();
      if (label === "Review withdrawal") continue; // fetches a quote; changes no amount
      if (label === "Copy") continue; // the clipboard, which jsdom lacks; changes no amount
      await act(async () => { c.click(); });
      expect(amountValue(), `after ${label}`).not.toBe("500000");
    }
  });

  it("'Use the most' is off until the tick, then sets the most", async () => {
    await mount();
    expect(button("Use the most")!.disabled).toBe(true);
    await act(async () => { button("Use the most")!.click(); });
    expect(amountValue()).not.toBe("500000");
    const tick = host.querySelector("[data-testid='row-most-now'] input[type='checkbox']") as HTMLInputElement;
    await act(async () => { tick.click(); });
    expect(button("Use the most")!.disabled).toBe(false);
    await act(async () => { button("Use the most")!.click(); });
    expect(amountValue()).toBe("500000");
  });

  // The edge (Ethan's "recs", 2026-11-17): even the minimum is over the fee
  // limit — the over-limit most IS the minimum — so the default (the minimum)
  // would set it with no tick. The box starts empty instead.
  it("even the minimum over the limit: the box starts empty; only 'Withdraw the most now', ticked, reaches it", async () => {
    stub.getSwapOptions.mockResolvedValue(OUT({ over: true, nowAmount: 250_000 }));
    await remount();
    expect(amountValue(), "no default amount").toBe("");
    expect(host.querySelectorAll(".withdraw-presets input").length, "no preset reaches it").toBe(0);
    expect(button("Use the most")!.disabled).toBe(true);
    await act(async () => { (host.querySelector("[data-testid='row-most-now'] input[type='checkbox']") as HTMLInputElement).click(); });
    await act(async () => { button("Use the most")!.click(); });
    expect(amountValue()).toBe("250000");
  });

  it("the advisor's ?amount= at the over-limit most is not kept as a default either", async () => {
    stub.getSwapOptions.mockResolvedValue(OUT({ over: true, nowAmount: 500_000 }));
    await act(async () => { root.unmount(); });
    root = createRoot(host);
    await act(async () => {
      root.render(React.createElement(MemoryRouter, { initialEntries: ["/withdraw?amount=500000"] }, React.createElement(WithdrawBitcoin)));
    });
    for (let i = 0; i < 8; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(amountValue()).toBe("");
  });

  it("over the limit, but the minimum is below the most: the minimum stays the default", async () => {
    // beforeEach: the most is 500,000, over the limit; the minimum 250,000 is not it.
    await mount();
    expect(amountValue()).toBe("250000");
  });

  it("not over the limit, the most at the minimum: the minimum stays the default", async () => {
    stub.getSwapOptions.mockResolvedValue(OUT({ nowAmount: 250_000 }));
    await remount();
    expect(amountValue()).toBe("250000");
  });

  it("not over the limit: the preset at the most is offered", async () => {
    stub.getSwapOptions.mockResolvedValue(OUT({ nowAmount: 500_000 }));
    await remount();
    expect(host.querySelector('.withdraw-presets input[value="500000"]')).not.toBeNull();
  });
});

// ─── History (ruling 3, and the ruled "unknown is not empty or 0") ──────────
// Moved from the cut fact inventory, which held its only check, and made
// two-sided: a history that failed to load must not read as no withdrawals.
describe("the history: a failed read is not an empty history", () => {
  const summary = () => host.querySelector("[data-testid='row-history'] summary")?.textContent;

  it("the read failed: it says so, with no count and no 'No withdrawals yet'", async () => {
    stub.getSwapHistory.mockRejectedValue(new Error("fetch failed"));
    await mount();
    expect(text()).toContain("Couldn't load your withdrawal history.");
    expect(text()).not.toContain("No withdrawals yet");
    expect(summary()).toBe("Recent withdrawals");
  });

  it("permitting: a successful empty read is 'No withdrawals yet', counted 0", async () => {
    await mount();
    expect(text()).toContain("No withdrawals yet");
    expect(text()).not.toContain("Couldn't load your withdrawal history.");
    expect(summary()).toBe("Recent withdrawals (0)");
  });
});
