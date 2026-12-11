// guards: money
// drive-mode P2 item 7: a failed swap's row reads the member-facing sentence
// for its failure_reason (components/loopFailureCopy.ts, whose own tests own
// the sentences). Withdraw's history lists every swap, so a row's sentence
// must follow the SWAP's direction, not the page's: a failed Top Up shown as
// a Withdraw would claim the wrong thing about where the money is.
//
// Harness: createRoot + act, vi.mock of the API client.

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
  getSwap: vi.fn(),
  getNodeAddress: vi.fn(),
  getSwapLimits: vi.fn(),
}));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});

import WithdrawBitcoin from "./WithdrawBitcoin";

const swap = (swap_type: "loop_out" | "loop_in", status: string, failure_reason: string | null) => ({
  id: "s1", created_at: 1_790_000_000_000, updated_at: 1_790_000_000_000, node_pubkey: "03" + "a".repeat(64),
  role: "member", swap_type, direction: swap_type === "loop_out" ? "out" : "in", status,
  amount_sat: 500_000, quoted_fee_sat: 2_000, quoted_swap_fee_sat: 1_000, quoted_prepay_sat: 30_000,
  quoted_miner_fee_sat: 1_000, actual_fee_sat: null, destination_address: "bcrt1qdest", channel_id: null,
  quote_expires_at: null, failure_reason, notes: null,
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  stub.getMemberStats.mockResolvedValue({ treasury_channel: null });
  stub.getMemberLiquidityStatus.mockResolvedValue(null);
  stub.getExchangeRate.mockResolvedValue({ usd: 60_000, source: "coinbase", fetched_at: Date.now(), age_ms: 0, state: "fresh" });
  stub.getNodeBalances.mockResolvedValue({ onchain_sats: 10_000_000, lightning_sats: 0, total_sats: 10_000_000 });
  stub.getNodeAddress.mockResolvedValue({ address: "bcrt1qtestaddress" });
  stub.getSwapLimits.mockResolvedValue(null);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

async function flush() {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

async function mount(C: React.ComponentType) {
  await act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(C))); });
  await flush();
}

/** The text outside every Technical details (Withdraw's history row,
 *  details.withdraw-row, is not one). */
function outsideDetails(): string {
  const clone = host.cloneNode(true) as HTMLElement;
  clone.querySelectorAll("details:not(.withdraw-row)").forEach((d) => d.remove());
  return (clone.textContent ?? "").replace(/\s+/g, " ");
}

// Withdraw's history lists every swap (getSwapHistory unfiltered; Top Up's
// keeps loop_in only), so a Withdraw row's sentence follows the SWAP's
// direction, not the page's.
describe("a Withdraw history row's sentence follows its own swap's direction", () => {
  it("a failed Top Up listed on the Withdraw page reads the Top Up sentence", async () => {
    const reason = "FAILURE_REASON_INSUFFICIENT_CONFIRMED_BALANCE";
    stub.getSwapHistory.mockResolvedValue({ swaps: [swap("loop_in", "failed", reason)] });
    stub.getSwap.mockResolvedValue({ swap_request: swap("loop_in", "failed", reason), execution: null, events: [] });
    await mount(WithdrawBitcoin);
    const row = [...host.querySelectorAll("tbody tr")][0];
    await act(async () => { row.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await flush();
    expect(outsideDetails()).toContain(
      "Your Bitcoin balance didn't have enough confirmed bitcoin to start the top-up, so nothing was sent.",
    );
    expect(outsideDetails()).not.toContain("didn't go through");
  });
});
