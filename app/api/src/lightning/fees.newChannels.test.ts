// guards: money, integrity
// catches: a new channel left on LND's own fee, a fee set on a channel or a node that
// wasn't to get one, the same fee sent to LND again and again, and an old fee winning
// over a newer save.
//
// Real database, real sync round; LND is a double that remembers what it was told.

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";

const TMP_DB = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-new-channel-fee-"));
const TREASURY = "02" + "aa".repeat(32);
const PEER = "03" + "bb".repeat(32);
process.env.DB_DIR = TMP_DB;
process.env.TREASURY_PUBKEY = TREASURY;
process.env.LND_SYNC_TIMING_LEVEL = "off";
afterAll(() => fs.rmSync(TMP_DB, { recursive: true, force: true }));

type Chan = { fee: string; cltv: number; active: boolean };
const LND_OWN = "1000/1";
const lnd = vi.hoisted(() => ({
  self: "",
  chans: {} as Record<string, any>,
  reads: 0,
  sets: [] as string[],
  onSet: null as null | ((id: string) => Promise<void> | void),
}));
const open = (cltv = 80, active = true): Chan => ({ fee: LND_OWN, cltv, active });
const listed = () =>
  Object.entries(lnd.chans).map(([id, c]) => ({
    id, partner_public_key: PEER, transaction_id: id, transaction_vout: 0,
    capacity: 9, local_balance: 5, remote_balance: 4, is_active: c.active,
  }));
vi.mock("ln-service", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  getChannels: async () => ({ channels: listed() }),
  getChannel: async ({ id }: { id: string }) => {
    lnd.reads++;
    const c = lnd.chans[id];
    const [base, rate] = c.fee.split("/");
    return { policies: [
      { public_key: PEER, cltv_delta: 99, base_fee_mtokens: "0", fee_rate: 0 },
      { public_key: TREASURY, cltv_delta: c.cltv, base_fee_mtokens: base, fee_rate: Number(rate) },
    ] };
  },
  updateRoutingFees: async (a: any) => {
    lnd.sets.push(`${a.transaction_id} ${a.base_fee_mtokens}/${a.fee_rate}`);
    await lnd.onSet?.(a.transaction_id);
    Object.assign(lnd.chans[a.transaction_id], { fee: `${a.base_fee_mtokens}/${a.fee_rate}`, cltv: a.cltv_delta });
    return { failures: [] };
  },
}));
vi.mock("./lnd", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lnd")>()),
  isLndAvailable: () => true,
  getLndClient: () => ({ lnd: {} }),
  getLndInfo: async () => ({ public_key: lnd.self, synced_to_chain: true, block_height: 1 }),
  getLndPeers: async () => ({ peers: [] }),
  getLndChannels: async () => ({ channels: listed() }),
  getLndInvoices: async () => ({ invoices: [] }),
  getLndForwards: async () => ({ forwards: [] }),
}));

(await import("../db/migrate")).runMigrations();
const { db } = await import("../db");
const { syncLndState } = await import("./sync");
const { applyTreasuryFeePolicy } = await import("./fees");
const { setTreasuryFeePolicy, markTreasuryFeePolicyApplied, feePolicyWaitingAlert } = await import("../api/treasury-fee-policy");

/** What POST /api/treasury/fee-policy does. */
const save = async (base: number, rate: number) => {
  setTreasuryFeePolicy(base, rate);
  const notApplied = await applyTreasuryFeePolicy(base, rate);
  markTreasuryFeePolicyApplied();
  return notApplied;
};
const fees = () => Object.fromEntries(Object.entries(lnd.chans).map(([id, c]) => [id, `${c.fee} lock ${c.cltv}`]));

beforeEach(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  Object.assign(lnd, { self: TREASURY, chans: {}, onSet: null });
  await syncLndState(); // the last test's channels are closed
  db.prepare("UPDATE treasury_fee_policy SET base_fee_msat = 0, fee_rate_ppm = 0, last_applied_at = NULL").run();
  Object.assign(lnd, { reads: 0, sets: [] });
});

it("a channel opened after the save gets the saved fee with its own time lock, and LND is asked about it once", async () => {
  lnd.chans = { a: open() };
  await syncLndState();
  await save(2_000, 700);
  lnd.chans.b = open(40);
  Object.assign(lnd, { reads: 0, sets: [] });
  for (let i = 0; i < 3; i++) await syncLndState();
  expect(fees()).toEqual({ a: "2000/700 lock 80", b: "2000/700 lock 40" });
  expect(lnd.sets).toEqual(["b 2000/700"]);
  expect(lnd.reads).toBe(1);
});

it("nothing is asked or set on a member's node, nor on a treasury that never saved a fee", async () => {
  lnd.chans = { a: open() };
  await syncLndState();
  db.prepare("UPDATE treasury_fee_policy SET base_fee_msat = 2000, fee_rate_ppm = 700, last_applied_at = 1").run();
  lnd.self = "02" + "cc".repeat(32);
  await syncLndState();
  expect([lnd.sets, lnd.reads]).toEqual([[], 0]);
});

it("a channel that isn't active yet waits, a failed set is tried again, and one LND did without saying so isn't sent twice", async () => {
  await save(2_000, 700);
  lnd.chans = { a: open(80, false) };
  await syncLndState();
  expect(lnd.reads).toBe(0);
  lnd.chans.a.active = true;
  lnd.onSet = () => { throw [503, "UnexpectedErrorUpdatingRoutingFees"]; };
  await syncLndState();
  expect(fees()).toEqual({ a: "1000/1 lock 80" });
  lnd.onSet = (id) => { lnd.chans[id].fee = "2000/700"; throw new Error("ETIMEDOUT"); };
  await syncLndState();
  await syncLndState();
  await syncLndState();
  expect(fees()).toEqual({ a: "2000/700 lock 80" });
  expect(lnd.sets).toHaveLength(2);
  expect(lnd.reads).toBe(3);
});

it("a channel the save couldn't reach gets the fee in the next round", async () => {
  lnd.chans = { a: open(), b: open() };
  await syncLndState();
  await save(5_000, 100);
  lnd.onSet = (id) => { if (id === "b") throw new Error("ETIMEDOUT"); };
  expect(await save(2_000, 700)).toEqual([{ channel_id: "b", error: "ETIMEDOUT" }]);
  Object.assign(lnd, { onSet: null, sets: [] });
  await syncLndState();
  expect(fees()).toEqual({ a: "2000/700 lock 80", b: "2000/700 lock 80" });
  expect(lnd.sets).toEqual(["b 2000/700"]);
});

it("the treasury is told of a channel that still can't be set after an hour, until it is", async () => {
  await save(2_000, 700);
  lnd.chans = { a: open(), idle: open(80, false) };
  lnd.onSet = () => { throw new Error("ETIMEDOUT"); };
  await syncLndState();
  const inTwoHours = Date.now() + 2 * 60 * 60 * 1000;
  expect(feePolicyWaitingAlert(Date.now())).toBeNull();
  expect(feePolicyWaitingAlert(inTwoHours)?.data.channel_ids).toEqual(["a"]);
  lnd.onSet = null;
  await syncLndState();
  expect(feePolicyWaitingAlert(inTwoHours)).toBeNull();
});

it("a save while a round is setting the old fee wins on every channel, one the save itself couldn't reach too", async () => {
  await save(2_000, 700);
  lnd.chans = { a: open(), b: open() };
  // The round's first set is slow: without a queue it would land after the save's.
  let saved: Promise<unknown> | null = null;
  lnd.onSet = async (id) => {
    if (saved && id === "a") throw new Error("ETIMEDOUT");
    if (saved) return;
    saved = save(3_000, 900);
    await new Promise((r) => setTimeout(r, 40));
  };
  await syncLndState();
  expect(await saved).toEqual([{ channel_id: "a", error: "ETIMEDOUT" }]);
  lnd.onSet = null;
  await syncLndState();
  expect(fees()).toEqual({ a: "3000/900 lock 80", b: "3000/900 lock 80" });
});
