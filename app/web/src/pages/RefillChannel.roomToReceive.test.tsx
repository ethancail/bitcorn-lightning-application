// guards: money
// Drive-mode P3, item 5 (BACKLOG §2, owned by drive-mode): Top Up's "more than
// your connection can take" check uses ROOM TO RECEIVE — the most the
// connection can take in — not local balance + amount against capacity, which
// counts the reserves, commitment fee and anchors as room.
//
// Backlog 70c5784668 and 48b0703c04: Get Quote and Max offered an amount the
// page itself says can't move, and the refusal blamed the wallet for any limit.
//
// Harness: RefillChannel.rule.test.tsx's.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import { MemoryRouter } from "react-router-dom";

const stub = vi.hoisted(() => ({
  getMemberStats: vi.fn(),
  getMemberLiquidityStatus: vi.fn(),
  getExchangeRate: vi.fn(),
  getNodeBalances: vi.fn(),
  getSwapHistory: vi.fn(),
  getSwapLimits: vi.fn(),
  getSwapLoopInQuote: vi.fn(),
}));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});

import RefillChannel from "./RefillChannel";

const BALANCE = 1_000_000;

function limits(over: { daily_remaining_sats?: number; available_now_sats?: number } = {}) {
  return {
    loop_available: true,
    loop_out: { min_sats: 250_000, max_sats: 2_000_000, daily_max_sats: 5_000_000, daily_remaining_sats: 5_000_000, available_now_sats: 0 },
    loop_in: {
      min_sats: 100_000, max_sats: 3_000_000, daily_max_sats: 5_000_000, daily_remaining_sats: 5_000_000,
      onchain_rule: {
        reserve_sats: 50_000, anchor_channels: 1, anchor_reserve_sats: 10_000,
        fee_rate_sat_per_vbyte: 10, htlc_tx_vbytes: 221, estimated_htlc_fee_sats: 2_210,
      },
      onchain_floor_sats: 162_210,
      available_now_sats: BALANCE - 62_210,
      ...over,
    },
  };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  stub.getMemberLiquidityStatus.mockResolvedValue(null);
  stub.getExchangeRate.mockResolvedValue({ usd: 60_000, source: "coinbase", fetched_at: Date.now(), age_ms: 0, state: "fresh" });
  stub.getSwapHistory.mockResolvedValue({ swaps: [] });
  stub.getNodeBalances.mockResolvedValue({ onchain_sats: BALANCE, lightning_sats: 0, total_sats: BALANCE });
  stub.getSwapLimits.mockResolvedValue(limits());
  stub.getSwapLoopInQuote.mockImplementation(() => new Promise(() => {}));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

const text = () => (host.textContent ?? "").replace(/\s+/g, " ");

// A 1,000,000 connection whose local side is 200,000. lnd's reserves and the
// commitment fee mean the remote side's room is far below capacity − local.
async function mountWith(roomToReceive: number) {
  stub.getMemberStats.mockResolvedValue({
    treasury_channel: {
      channel_id: "1", local_sats: 200_000, remote_sats: roomToReceive + 10_000, capacity_sats: 1_000_000, is_active: true,
      room_to_send_sats: 190_000, room_to_receive_sats: roomToReceive, local_reserve_sats: 10_000, remote_reserve_sats: 10_000,
      pending_outgoing_sats: 0, pending_incoming_sats: 0, commit_fee_sats: 1_532,
      freshness: { updated_at_ms: Date.now(), age_seconds: 0, staleness: "fresh" },
    },
  });
  await act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(RefillChannel))); });
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

const WARNING = "That's more than your connection can take right now. Try a smaller amount.";

describe("P3 — Top Up's 'can take' check reads room to receive", () => {
  it("amount (the 250,000 default) above room to receive (150,000) warns, though local + amount is well under capacity", async () => {
    await mountWith(150_000);
    expect(text()).toContain(WARNING);
  });

  // Catches: advice to try an amount the page refuses.
  it("room (60,000) under the minimum (100,000): it says so, and suggests no smaller amount", async () => {
    await mountWith(60_000);
    expect(text()).toMatch(/room for 60,000 sats/);
    expect(text()).not.toMatch(/smaller amount/);
  });

  it("amount within room to receive: no warning", async () => {
    await mountWith(700_000);
    expect(text()).not.toContain(WARNING);
  });
});

const button = (label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);

// Catches: a full wallet blamed, and a deposit asked for, when only the daily
// limit is short of the minimum.
describe("nothing fits: the page names what is short", () => {
  it("only the daily limit is short: it says so, and asks for no deposit", async () => {
    stub.getSwapLimits.mockResolvedValue(limits({ daily_remaining_sats: 60_000, available_now_sats: 60_000 }));
    await mountWith(700_000);
    expect(text()).toMatch(/daily limit/);
    expect(text()).not.toMatch(/Not enough in your Bitcoin balance|Deposit Bitcoin/);
    expect(button("Get Quote")!.disabled).toBe(true);
  });

  it("the wallet is short too: it says the wallet is", async () => {
    stub.getNodeBalances.mockResolvedValue({ onchain_sats: 90_000, lightning_sats: 0, total_sats: 90_000 });
    stub.getSwapLimits.mockResolvedValue(limits({ daily_remaining_sats: 60_000, available_now_sats: 27_790 }));
    await mountWith(700_000);
    expect(text()).toMatch(/Not enough in your Bitcoin balance/);
  });
});

describe("Top Up offers only an amount that can move", () => {
  it("room (60,000) under the minimum (100,000): Get Quote is disabled and Max is not offered", async () => {
    await mountWith(60_000);
    expect(button("Get Quote")!.disabled).toBe(true);
    expect(button("Max")).toBeUndefined();
  });

  it("room at exactly the minimum: Max is offered, and Get Quote asks for the quote", async () => {
    await mountWith(100_000);
    await act(async () => { button("Max")!.click(); });
    expect(button("Get Quote")!.disabled).toBe(false);
    await act(async () => { button("Get Quote")!.click(); });
    expect(stub.getSwapLoopInQuote).toHaveBeenCalledWith({ amount_sat: 100_000 });
  });

  // 937,790 can leave the wallet, so only the daily limit refuses 250,000.
  it("an amount over the daily limit is refused as that, not as the wallet", async () => {
    stub.getSwapLimits.mockResolvedValue(limits({ daily_remaining_sats: 200_000, available_now_sats: 200_000 }));
    await mountWith(700_000);
    await act(async () => { button("Get Quote")!.click(); });
    expect(text()).toMatch(/daily limit[^.]*200,000/);
    expect(text()).not.toMatch(/on-chain balance/);
    expect(stub.getSwapLoopInQuote).not.toHaveBeenCalled();
  });

  it("an amount over what the wallet can send is refused as the wallet", async () => {
    stub.getSwapLimits.mockResolvedValue(limits({ available_now_sats: 200_000 }));
    await mountWith(700_000);
    await act(async () => { button("Get Quote")!.click(); });
    expect(text()).toMatch(/on-chain balance/);
    expect(stub.getSwapLoopInQuote).not.toHaveBeenCalled();
  });
});
