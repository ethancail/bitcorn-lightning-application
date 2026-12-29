// guards: money, integrity
// What a member's record says after Loop calls a swap failed: a swap Loop still
// works on is followed to its real end, and what a failed one cost is kept.
// Real poller, database and cost sums; Loop's list and LND's payments are stand-ins.

import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { receiptFor } from "./swapReceipt";

const TMP_DB = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-poller-failed-"));
process.env.DB_DIR = TMP_DB;
afterAll(() => fs.rmSync(TMP_DB, { recursive: true, force: true }));

const live = vi.hoisted(() => ({ swaps: [] as any[], payments: [] as any[], transactions: [] as any[], lndDown: false }));
vi.mock("../lightning/loop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lightning/loop")>()),
  listLoopSwaps: async () => live.swaps,
}));
vi.mock("../lightning/lnd", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lightning/lnd")>()),
  getLndPaymentsSince: async () => {
    if (live.lndDown) throw new Error("LND unreachable");
    return { payments: live.payments };
  },
  getLndChainTransactionsAfter: async () => {
    if (live.lndDown) throw new Error("LND unreachable");
    return { transactions: live.transactions };
  },
}));

const NODE = "02aa";
const AMOUNT = 500_000;
const PREPAY = 30_000;
const HTLC = "bcrt1phtlc";
const DAY = 86_400_000;
let db: typeof import("../db").db;
let poll: () => Promise<void>;
let costs: typeof import("../api/member-costs").getMemberCosts;
let limits: typeof import("./swapLimits").getMemberSwapLimits;

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  (await import("../db/migrate")).runMigrations();
  ({ db } = await import("../db"));
  ({ pollSwapStatuses: poll } = await import("./swapPoller"));
  ({ getMemberCosts: costs } = await import("../api/member-costs"));
  ({ getMemberSwapLimits: limits } = await import("./swapLimits"));
});

beforeEach(() => {
  for (const t of ["swap_events", "swap_executions", "swap_requests", "network_payments"]) db.prepare(`DELETE FROM ${t}`).run();
  Object.assign(live, { swaps: [], payments: [], transactions: [], lndDown: false });
});

function started(type: "loop_out" | "loop_in", o: { status?: string; reason?: string; at?: number } = {}) {
  const id = crypto.randomUUID();
  const at = o.at ?? Date.now();
  const status = o.status ?? "initiated";
  db.prepare(`
    INSERT INTO swap_requests (id, created_at, updated_at, node_pubkey, role, swap_type, direction, status, amount_sat, quoted_prepay_sat, failure_reason)
    VALUES (?, ?, ?, ?, 'member', ?, ?, ?, ?, ?, ?)
  `).run(id, at, at, NODE, type, type === "loop_out" ? "lightning_to_chain" : "chain_to_lightning", status, AMOUNT, type === "loop_out" ? PREPAY : null, o.reason ?? null);
  db.prepare(`
    INSERT INTO swap_executions (id, swap_request_id, provider, provider_swap_id, status, started_at) VALUES (?, ?, 'loop', ?, ?, ?)
  `).run(crypto.randomUUID(), id, id, status, at);
  return id;
}
const says = (id: string, state: string, failure_reason: string | null, cost: Partial<Record<"server" | "onchain" | "offchain", number>> = {}, endedMs = Date.now()) => {
  live.swaps = [{
    id, type: "", state, failure_reason, amount: AMOUNT, cost_server: cost.server ?? 0, cost_onchain: cost.onchain ?? 0,
    cost_offchain: cost.offchain ?? 0, initiation_time: 0, last_update_time: endedMs * 1e6, outgoing_channels: [], label: "", htlc_address: HTLC,
  }];
  return poll();
};
const row = (id: string) => db.prepare("SELECT status, failure_reason, actual_fee_sat FROM swap_requests WHERE id = ?").get(id);
const TEMPORARY = "FAILURE_REASON_TEMPORARY";

describe("a swap Loop calls failed but still works on", () => {
  it.each([
    ["loop_out", TEMPORARY],
    ["loop_in", TEMPORARY],
    ["loop_in", "FAILURE_REASON_INCORRECT_AMOUNT"],
  ] as const)("%s, %s: counts toward the daily limit, and the record becomes Loop's when it ends", async (type, reason) => {
    const left = async () => (await limits(NODE))[type].daily_remaining_sats;
    const before = await left();
    const id = started(type);
    await says(id, "FAILED", reason);
    expect(row(id)).toEqual({ status: "failed", failure_reason: reason, actual_fee_sat: null });
    expect(await left()).toBe(before - AMOUNT);
    await says(id, "SUCCESS", null, { server: 2_500, onchain: 1_500 });
    expect(row(id)).toEqual({ status: "completed", failure_reason: null, actual_fee_sat: 4_000 });
  });

  it("nothing new from Loop is not a change: the day until another may start keeps running", async () => {
    const id = started("loop_out");
    await says(id, "FAILED", TEMPORARY);
    db.prepare("UPDATE swap_requests SET updated_at = 1000").run();
    await poll();
    expect(db.prepare("SELECT updated_at FROM swap_requests WHERE id = ?").get(id)).toEqual({ updated_at: 1_000 });
  });

  it("an old record is put right too, dated when Loop finished it", async () => {
    const id = started("loop_out", { status: "failed", reason: TEMPORARY, at: Date.now() - 90 * DAY });
    await says(id, "SUCCESS", null, { server: 2_500 }, Date.now() - 80 * DAY);
    expect(row(id)).toEqual({ status: "completed", failure_reason: null, actual_fee_sat: 2_500 });
    expect(costs(NODE).withdraw_fees_sat).toBe(0);
  });
});

describe("what a failed swap cost", () => {
  it("a top-up that timed out keeps both network fees, and the 30 days count them", async () => {
    const id = started("loop_in");
    await says(id, "FAILED", "FAILURE_REASON_TIMEOUT", { onchain: 5_400 });
    expect(row(id)).toMatchObject({ status: "failed", actual_fee_sat: 5_400 });
    expect(costs(NODE)).toMatchObject({ topup_fees_sat: 5_400, total_sat: 5_400 });
  });

  const lostPrepay = (id: string) => {
    const e = db.prepare("SELECT event_json FROM swap_events WHERE swap_request_id = ? ORDER BY rowid DESC LIMIT 1").get(id) as { event_json: string };
    return JSON.parse(e.event_json).lost_prepay_sat;
  };
  const failOut = (id: string) => says(id, "FAILED", "FAILURE_REASON_OFFCHAIN", { offchain: 12 });

  it("a withdrawal whose prepay LND paid: the prepay is part of the cost", async () => {
    live.payments = [{ id: "aa", tokens: PREPAY, is_confirmed: true }];
    const id = started("loop_out");
    await failOut(id);
    expect(row(id)).toMatchObject({ actual_fee_sat: PREPAY + 12 });
    expect(lostPrepay(id)).toBe(PREPAY);
  });

  it("the member's own payment of the same amount is not the prepay", async () => {
    live.payments = [{ id: "aa", tokens: PREPAY, is_confirmed: true }];
    db.prepare("INSERT INTO network_payments (payment_hash, direction, status, amount_sats, created_at) VALUES ('aa', 'send', 'succeeded', ?, 1)").run(PREPAY);
    const id = started("loop_out");
    await failOut(id);
    expect(row(id)).toMatchObject({ actual_fee_sat: 12 });
    expect(lostPrepay(id)).toBe(0);
  });

  it("LND can't say yet: the failure shows, no cost is claimed, and the next tick asks again", async () => {
    live.lndDown = true;
    live.payments = [{ id: "aa", tokens: PREPAY, is_confirmed: true }];
    const id = started("loop_out");
    await failOut(id);
    expect(row(id)).toEqual({ status: "failed", failure_reason: "FAILURE_REASON_OFFCHAIN", actual_fee_sat: null });
    live.lndDown = false;
    await poll();
    expect(row(id)).toMatchObject({ actual_fee_sat: PREPAY + 12 });
  });
});

// Loop works out a top-up's network fee from the size of the finished transaction;
// LND paid for its estimate, about 1 vB more (loop v0.33 loopin.go, getTxFee).
// The figures are those of the Polar gate, 25 sats/vB.
describe("what a top-up paid the network", () => {
  const sent = { id: "f1", is_outgoing: true, fee: 3_875, tokens: AMOUNT + 3_875, output_addresses: ["bcrt1qchange", HTLC], inputs: [{ is_local: true, transaction_id: "e0", transaction_vout: 0 }] };
  const refund = { id: "f2", is_outgoing: false, tokens: AMOUNT - 3_781, output_addresses: ["bcrt1qback"], inputs: [{ is_local: false, transaction_id: "f1", transaction_vout: 1 }] };
  /** A later payment out of the change, in the same list. */
  const other = { id: "f3", is_outgoing: true, fee: 200, tokens: 9_000, output_addresses: ["bcrt1qshop"], inputs: [{ is_local: true, transaction_id: "f1", transaction_vout: 0 }] };

  it("finished: the fee of the node's own transaction, in the record and in its parts", async () => {
    live.transactions = [other, sent];
    const id = started("loop_in");
    await says(id, "SUCCESS", null, { server: 171, onchain: 3_850 });
    expect(row(id)).toMatchObject({ status: "completed", actual_fee_sat: 171 + 3_875 });
    const events = db.prepare("SELECT event_type, event_json FROM swap_events WHERE swap_request_id = ?").all(id) as any[];
    expect(receiptFor({ status: "completed" }, events)).toMatchObject({ total_sat: 171 + 3_875, network_fee_sat: 3_875 });
  });

  it("refunded: both transactions' fees", async () => {
    live.transactions = [other, refund, sent];
    const id = started("loop_in");
    await says(id, "FAILED", "FAILURE_REASON_TIMEOUT", { onchain: 7_631 });
    expect(row(id)).toMatchObject({ status: "failed", actual_fee_sat: 7_656 });
  });

  it.each([
    ["finished", "SUCCESS", null, "completed", 171 + 3_875],
    ["refunded", "FAILED", "FAILURE_REASON_TIMEOUT", "failed", 171 + 7_656],
  ])("%s while LND can't be read: the end shows, no cost is claimed, and the next tick asks again", async (_, state, reason, status, fee) => {
    live.lndDown = true;
    live.transactions = [refund, sent];
    const id = started("loop_in");
    const parts = () => receiptFor({ status }, db.prepare("SELECT event_type, event_json FROM swap_events WHERE swap_request_id = ? ORDER BY rowid").all(id) as any[]);
    await says(id, state, reason, { server: 171, onchain: 3_850 });
    expect(row(id)).toMatchObject({ status, actual_fee_sat: null });
    expect(parts()).toBeNull();
    live.lndDown = false;
    await poll();
    expect(row(id)).toMatchObject({ status, actual_fee_sat: fee });
    expect(parts()?.total_sat ?? fee).toBe(fee);
  });

  it("the refund isn't in LND's list: Loop's figure stands, never a smaller one", async () => {
    live.transactions = [sent];
    const id = started("loop_in");
    await says(id, "FAILED", "FAILURE_REASON_TIMEOUT", { onchain: 7_631 });
    expect(row(id)).toMatchObject({ status: "failed", actual_fee_sat: 7_631 });
  });
});
