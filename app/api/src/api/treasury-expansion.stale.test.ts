// guards: money, integrity
// A channel opening or close left unfinished for an hour is written off, and its
// fee taken out of the loss record, only when LND says it never happened: a wrong
// write-off loosens the daily limits.

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-stale-open-"));
process.env.DB_DIR = TMP;
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const lnd = vi.hoisted(() => ({ pending: [] as any[], closed: [] as any[], transactions: [] as any[], down: false }));
vi.mock("../lightning/lnd", () => ({
  getLndPendingChannels: async () => {
    if (lnd.down) throw new Error("ETIMEDOUT");
    return { pending_channels: lnd.pending };
  },
  getLndClosedChannels: async () => {
    if (lnd.down) throw new Error("ETIMEDOUT");
    return { channels: lnd.closed };
  },
  getLndChainTransactions: async () => ({ transactions: lnd.transactions }),
}));

(await import("../db/migrate")).runMigrations();
const { db } = await import("../db");
const { createExpansionExecution, settleStaleExpansions } = await import("./treasury-expansion");
const { createRotationExecution, settleStaleRotations } = await import("./treasury-rotation");
const { chargeDailyLoss } = await import("../utils/loss-cap");

const HOUR = 3_600_000;
const PEER = "02" + "ab".repeat(32);
const START = Date.now() - 2 * HOUR;
const stuck = (at = START) =>
  db.prepare("INSERT INTO treasury_expansion_executions (peer_pubkey, requested_capacity_sats, status, created_at) VALUES (?, 1000000, 'requested', ?)").run(PEER, at);
const channel = (transaction_id: string, more: object = {}) =>
  ({ partner_public_key: PEER, capacity: 1_000_000, is_partner_initiated: false, transaction_id, ...more }) as any;
const sent = (id: string, at: number) => ({ id, created_at: new Date(at).toISOString() });
const rows = () => db.prepare("SELECT status, funding_txid FROM treasury_expansion_executions ORDER BY id").all();

beforeEach(() => {
  db.prepare("DELETE FROM treasury_expansion_executions").run();
  db.exec("DELETE FROM treasury_rotation_executions; DELETE FROM treasury_rebalance_costs");
  Object.assign(lnd, { pending: [], closed: [], transactions: [], down: false });
});

it("is recorded as opened when LND has the channel, open or still opening, each transaction once", async () => {
  stuck();
  stuck();
  lnd.pending = [channel("new-1", { is_opening: true })];
  lnd.transactions = [sent("new-1", START + 1_000), sent("new-2", START + 2_000)];
  await settleStaleExpansions([channel("new-2")]);
  expect(rows()).toEqual([
    { status: "succeeded", funding_txid: "new-1" },
    { status: "succeeded", funding_txid: "new-2" },
  ]);
});

it("is written off when LND has no such channel: an older one, or the peer's own, is not it", async () => {
  stuck();
  lnd.transactions = [sent("old", START - 30 * 24 * HOUR)];
  await settleStaleExpansions([channel("old"), channel("theirs", { is_partner_initiated: true })]);
  expect(rows()).toEqual([{ status: "failed", funding_txid: null }]);
});

it("stays as it is while LND doesn't answer, or before the hour is over", async () => {
  stuck();
  lnd.down = true;
  await expect(settleStaleExpansions([])).rejects.toThrow("ETIMEDOUT");
  expect(rows()).toEqual([{ status: "requested", funding_txid: null }]);
  lnd.down = false;
  db.prepare("DELETE FROM treasury_expansion_executions").run();
  stuck(Date.now() - HOUR / 2);
  await settleStaleExpansions([]);
  expect(rows()).toEqual([{ status: "requested", funding_txid: null }]);
});

describe("the fee charged before it was sent", () => {
  const FEE = 4_950;
  const costs = () => db.prepare("SELECT fee_paid_sats, chain_txid FROM treasury_rebalance_costs").all();
  const status = (table: string) => (db.prepare(`SELECT status FROM ${table}`).get() as { status: string }).status;
  const longAgo = (table: string) => db.prepare(`UPDATE ${table} SET created_at = ?`).run(START);
  /** As the app leaves it when it stops between the charge and LND's answer. */
  const interruptedOpen = () => {
    createExpansionExecution(PEER, 1_000_000, chargeDailyLoss("channel_open", 1_000_000, FEE, null));
    longAgo("treasury_expansion_executions");
  };
  const interruptedClose = () => {
    createRotationExecution("1x1x1", PEER, 1_000_000, 5, 0, "r", false, chargeDailyLoss("channel_close", 1_000_000, FEE, "1x1x1"));
    longAgo("treasury_rotation_executions");
  };
  const isOpen = (more: object = {}) => channel("f", { id: "1x1x1", is_active: true, ...more });

  it("goes with an opening that never happened, and stays while LND doesn't answer", async () => {
    interruptedOpen();
    lnd.down = true;
    await expect(settleStaleExpansions([])).rejects.toThrow("ETIMEDOUT");
    expect(costs()).toEqual([{ fee_paid_sats: FEE, chain_txid: null }]);
    lnd.down = false;
    await settleStaleExpansions([]);
    expect(costs()).toEqual([]);
  });

  it("stays with an opening that did happen, closed again meanwhile or not, under its transaction", async () => {
    interruptedOpen();
    lnd.closed = [channel("f")];
    lnd.transactions = [sent("f", START + 1_000)];
    await settleStaleExpansions([]);
    expect(status("treasury_expansion_executions")).toBe("succeeded");
    expect(costs()).toEqual([{ fee_paid_sats: FEE, chain_txid: "f" }]);
  });

  it("goes with a close that never started: the channel still works", async () => {
    interruptedClose();
    await settleStaleRotations([isOpen()]);
    expect(status("treasury_rotation_executions")).toBe("failed");
    expect(costs()).toEqual([]);
  });

  it("stays with a close that did, or may still: closed, closing, or open but not working", async () => {
    interruptedClose();
    await settleStaleRotations([isOpen({ is_active: false })]);
    expect(status("treasury_rotation_executions")).toBe("requested");
    lnd.closed = [{ id: "1x1x1", close_transaction_id: "c" }];
    await settleStaleRotations([]);
    expect(status("treasury_rotation_executions")).toBe("submitted");
    expect(costs()).toEqual([{ fee_paid_sats: FEE, chain_txid: "c" }]);
  });

  it("stays with a close this run of the app may still be waiting for", async () => {
    interruptedClose();
    vi.spyOn(process, "uptime").mockReturnValue((3 * HOUR) / 1000);
    await settleStaleRotations([isOpen()]);
    vi.restoreAllMocks();
    expect(status("treasury_rotation_executions")).toBe("requested");
    expect(costs()).toHaveLength(1);
  });
});
