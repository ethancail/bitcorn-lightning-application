// guards: logic
// catches: a full small connection's farmer told to withdraw when they can't, or not told when they can.
//
// GET /api/liquidity/status asks the Withdraw page's own answer
// (swaps/swapOptions.ts), so the two never disagree.
//
// Harness: real migrations in a temp-dir DB; loopd, lnd's wallet, node info
// and the cached rate stubbed.

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP_DB = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-withdraw-instead-"));
process.env.DB_DIR = TMP_DB;
const HUB = "02b759b1552f6471599420c9aa8b7fb52c0a343ecc8a06157b452b5a3b107a1bca";
process.env.TREASURY_PUBKEY = HUB;
const ME = "02" + "11".repeat(32);

vi.mock("../lightning/loop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lightning/loop")>()),
  isLoopAvailable: vi.fn(async () => ({ available: true })),
  getLoopOutTerms: vi.fn(async () => ({ min_swap_amount: 250_000, max_swap_amount: 2_000_000 })),
  getLoopInTerms: vi.fn(async () => ({ min_swap_amount: 100_000, max_swap_amount: 3_000_000 })),
  getLoopOutQuote: vi.fn(async () => ({
    swap_fee_sat: 2_000, prepay_amt_sat: 30_000, miner_fee: 1_000, total_cost_sats: 0, conf_target: 6, swap_payment_dest: "",
  })),
}));
vi.mock("../lightning/lnd", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lightning/lnd")>()),
  getLndChainBalance: vi.fn(async () => ({ chain_balance: 0 })),
  getLndChainFeeRate: vi.fn(async () => ({ tokens_per_vbyte: 2 })),
}));
vi.mock("../api/read", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/read")>()),
  getNodeInfo: () => ({ pubkey: ME, node_role: "member", membership_status: "active_member" }),
}));
vi.mock("../price/btcUsdCache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../price/btcUsdCache")>()),
  getBtcUsd: () => ({ usd: 76_848.88, source: "coinbase", fetched_at: 1, age_ms: 0, state: "fresh" }),
}));

const { runMigrations } = await import("../db/migrate");
runMigrations();
const { db } = await import("../db");
const { getLiquidityStatus } = await import("./liquidityAdvisorRoutes");

afterAll(() => fs.rmSync(TMP_DB, { recursive: true, force: true }));

/** A 400,000 connection, under the farmer's 406,055, with 380,000 on the farmer's side. */
beforeEach(() => {
  db.prepare("UPDATE member_liquidity_advisor_config SET channel_role = 'farmer' WHERE id = 1").run();
  db.prepare("DELETE FROM swap_requests").run();
  db.prepare("DELETE FROM lnd_channels").run();
  db.prepare(`
    INSERT INTO lnd_channels (channel_id, peer_pubkey, capacity_sat, local_balance_sat, remote_balance_sat,
      active, private, updated_at, local_reserve_sat, remote_reserve_sat, commit_fee_sat, commitment_type, is_initiator)
    VALUES ('800000x1x0', ?, 400000, 380000, 20000, 1, 0, ?, 4000, 4000, 872, 'anchor', 0)
  `).run(HUB, Date.now());
});

const recommendation = async () => (await getLiquidityStatus()).recommendation!;

describe("a farmer whose small connection is full", () => {
  it("is told to withdraw when a withdrawal is possible now", async () => {
    const r = await recommendation();
    expect(r.action).toBe("channel_upgrade");
    expect(r.withdrawNow).toBe(true);
  });

  it("is not when today's withdrawal limit is used up", async () => {
    db.prepare(`
      INSERT INTO swap_requests (id, created_at, updated_at, node_pubkey, role, swap_type, direction, status, amount_sat)
      VALUES ('used', ?, ?, ?, 'member', 'loop_out', 'lightning_to_chain', 'succeeded', 5000000)
    `).run(Date.now(), Date.now(), ME);
    const r = await recommendation();
    expect(r.action).toBe("channel_upgrade");
    expect(r.withdrawNow).toBe(false);
  });
});
