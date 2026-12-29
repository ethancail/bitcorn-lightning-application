// guards: money, integrity
// The network fee of a channel the treasury opens or closes is in the loss
// record once: charged as an estimate before anything is sent, then corrected
// to what the transaction really paid.

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-channel-fees-"));
process.env.DB_DIR = TMP;
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const lnd = vi.hoisted(() => ({ transactions: [] as any[], reads: 0 }));
vi.mock("../lightning/lnd", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lightning/lnd")>()),
  getLndChainTransactionsAfter: async () => { lnd.reads++; return { transactions: lnd.transactions }; },
}));

(await import("../db/migrate")).runMigrations();
const { db } = await import("../db");
const { chargeDailyLoss, settleChannelFees } = await import("./loss-cap");
const { linkCostToTransaction } = await import("../api/treasury-rebalance-costs");

// Made with bitcoinjs-lib. Two outputs, 1,200,000 and 798,656 sats, with a
// witness; and one output of 1,999,000 without. Both spend a 2,000,000 sat channel.
const CLOSE_TWO_OUTPUTS =
  "0200000000010107070707070707070707070707070707070707070707070707070707070707070100000000ffffffff02804f1200000000001600140101010101010101010101010101010101010101c02f0c0000000000225120020202020202020202020202020202020202020202020202020202020202020204004703030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303034804040404040404040404040404040404040404040404040404040404040404040404040404040404040404040404040404040404040404040404040404040404040404040404040447050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050500000000";
const CLOSE_ONE_OUTPUT =
  "020000000107070707070707070707070707070707070707070707070707070707070707070100000000ffffffff0198801e0000000000160014010101010101010101010101010101010101010100000000";

const rows = () => db.prepare("SELECT type, fee_paid_sats, chain_txid FROM treasury_rebalance_costs ORDER BY id").all();
const charge = (type: "channel_open" | "channel_close", fee: number, txid: string) =>
  linkCostToTransaction(chargeDailyLoss(type, 2_000_000, fee, null), txid);

beforeEach(() => {
  db.prepare("DELETE FROM treasury_rebalance_costs").run();
  lnd.transactions = [];
  lnd.reads = 0;
});

it("an estimate becomes the real fee once LND lists the transaction, and stays one row", async () => {
  charge("channel_open", 1_500, "aa");
  charge("channel_close", 1_600, "bb");
  charge("channel_close", 1_600, "cc");
  await settleChannelFees();
  expect(rows()).toEqual([
    { type: "channel_open", fee_paid_sats: 1_500, chain_txid: "aa" },
    { type: "channel_close", fee_paid_sats: 1_600, chain_txid: "bb" },
    { type: "channel_close", fee_paid_sats: 1_600, chain_txid: "cc" },
  ]);

  // LND knows the fee of an opening, all its own coins, but gives none for a close.
  lnd.transactions = [
    { id: "aa", fee: 1_412 },
    { id: "bb", transaction: CLOSE_TWO_OUTPUTS },
    { id: "cc", transaction: CLOSE_ONE_OUTPUT },
  ];
  await settleChannelFees();
  expect(rows()).toEqual([
    { type: "channel_open", fee_paid_sats: 1_412, chain_txid: null },
    { type: "channel_close", fee_paid_sats: 1_344, chain_txid: null },
    { type: "channel_close", fee_paid_sats: 1_000, chain_txid: null },
  ]);

  await settleChannelFees();
  expect(lnd.reads).toBe(2); // nothing left to look for
});
