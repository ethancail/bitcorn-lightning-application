// guards: money
// LOSS-CAP PIN — treasury Loop Out must hit the daily loss cap BEFORE any
// outflow.
//
// executeLoopOut() checks the quote's fees (swap + miner) against the cap after
// quoting and before it generates an address, opens an execution record or
// calls loopd. Until this file, nothing in the suite noticed if that check
// went away: mutating it out left all 1404 API tests green.
//
// The REAL loss-cap function runs here. Only its inputs are stubbed — the
// capital policy (the cap) and the db row it sums (today's spend) — along with
// LND, loopd and the ledger writes. No LND, no loopd, no database.
//
// The numbers are chosen so the test also pins WHAT is passed: today's spend
// (8,000) plus the quoted fees (3,000) crosses the cap (10,000), but today's
// spend alone does not. A call that passed 0, or nothing, would admit the swap.
// The 30,000 prepay is part of the amount swapped, not a fee: counted, it alone
// would refuse the admitted half, and it would overstate the recorded cost.

import { beforeEach, describe, expect, it, vi } from "vitest";

const CAP = 10_000;
const s = vi.hoisted(() => ({ dailyLossSats: 0 }));

vi.mock("./lnd", () => ({
  getLndChannels: vi.fn(async () => ({
    channels: [{ id: "842391119757312", is_active: true, capacity: 2_000_000, local_balance: 1_900_000 }],
  })),
  createLndChainAddress: vi.fn(async () => ({ address: "bc1qtestonly" })),
  // The pre-initiation route probe (loop-fee-ceilings), routable and cheap, so
  // the admitted half of this pin still reaches the swap.
  probeLoopOutPaymentRoute: vi.fn(async () => ({ routable: true, feeSat: 1 })),
}));
vi.mock("./loop", () => ({
  isLoopAvailable: vi.fn(),
  getLoopOutTerms: vi.fn(async () => ({ min_swap_amount: 250_000, max_swap_amount: 5_000_000 })),
  getLoopOutQuote: vi.fn(async () => ({
    swap_fee_sat: 2_000,
    miner_fee: 1_000,
    total_cost_sats: 3_000,
    prepay_amt_sat: 30_000,
    swap_payment_dest: "03" + "fb".repeat(32),
  })),
  routingFeeCeilingSat: (amountSat: number) => Math.floor(amountSat / 100),
  executeLoopOutSwap: vi.fn(async () => ({ id: "swap-1", swap_hash: "ab", server_message: "" })),
  listLoopSwaps: vi.fn(async () => []),
}));
vi.mock("../api/treasury-liquidity-health", () => ({ getLiquidityHealth: vi.fn() }));
vi.mock("../api/treasury-rebalance-executions", () => ({
  createRebalanceExecution: vi.fn(() => 1),
  updateRebalanceExecution: vi.fn(),
  getRebalanceExecutions: vi.fn(),
}));
vi.mock("../api/treasury-rebalance-costs", () => ({ insertRebalanceCost: vi.fn(), linkCostToSwap: vi.fn(), unconfirmedLoopOutCosts: () => [] }));
// The two inputs of the real assertDailyLossCapNotExceeded:
vi.mock("../api/treasury-capital-policy", () => ({
  getCapitalPolicy: () => ({ max_daily_loss_sats: CAP }),
}));
vi.mock("../db", () => ({
  db: { prepare: () => ({ get: () => ({ v: s.dailyLossSats }) }) },
}));

import { executeLoopOut } from "./rebalance-loop";
import { DailyLossCapError } from "../utils/loss-cap";
import { createLndChainAddress } from "./lnd";
import { executeLoopOutSwap, getLoopOutQuote } from "./loop";
import { createRebalanceExecution } from "../api/treasury-rebalance-executions";
import { insertRebalanceCost } from "../api/treasury-rebalance-costs";

// executeLoopOut takes the channel and the amount only since loop-fee-ceilings
// (spec §4 C1–C3): its ceilings come from its own in-call quote.
const request = {
  channel_id: "842391119757312",
  amount_sats: 500_000,
};

beforeEach(() => {
  vi.clearAllMocks();
  s.dailyLossSats = 0;
});

describe("treasury Loop Out: the daily loss cap binds before any outflow", () => {
  it("refuses a swap whose quoted cost would cross the cap, before any outflow — and admits one within it", async () => {
    // ANTI-VACUITY FIRST: within the cap, the same request is admitted and
    // reaches the swap. Without this half, a fixture that refused everything
    // would satisfy the refusal below.
    s.dailyLossSats = 0;
    const admitted = await executeLoopOut(request);
    expect(admitted.ok, "a swap within the cap must be admitted").toBe(true);
    expect(executeLoopOutSwap).toHaveBeenCalledTimes(1);
    expect(vi.mocked(insertRebalanceCost).mock.calls).toEqual([
      ["loop_out", 500_000, 3_000, request.channel_id, { label: expect.stringMatching(/^bitcorn-/), prepaySat: expect.any(Number) }],
    ]);

    vi.clearAllMocks();

    // 8,000 already spent + 3,000 quoted >= 10,000 cap.
    s.dailyLossSats = 8_000;
    const refused = await executeLoopOut(request).then(
      () => null,
      (e) => e
    );
    expect(refused, "a swap that would cross the daily loss cap must be refused").toBeInstanceOf(DailyLossCapError);
    // It got as far as quoting — so the refusal is the cap, not an earlier check…
    expect(getLoopOutQuote).toHaveBeenCalledTimes(1);
    // …and nothing after the cap ran: no address, no execution record, no swap.
    expect(createLndChainAddress).not.toHaveBeenCalled();
    expect(createRebalanceExecution).not.toHaveBeenCalled();
    expect(executeLoopOutSwap).not.toHaveBeenCalled();
  });
});
