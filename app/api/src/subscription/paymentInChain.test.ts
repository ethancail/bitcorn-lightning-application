// guards: money, integrity
// catches: a counted payment that drops out of the chain and nobody is told; and an alarm, or
// membership time taken back, when it only moved to another block or LND was catching up.

import fs from "fs";
import os from "os";
import path from "path";
import type Database from "better-sqlite3";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { makeBlock } from "./__fixtures__/fakeChain";

const h = vi.hoisted(() => ({
  tip: 1_000,
  synced: true,
  /** The block the payment is in; null: in none. */
  block: 1_000 as number | null,
  listFails: false,
  reads: 0,
  header: { hash: "", header: "" },
}));
const TX = "ab".repeat(32);
const ADDR = "bcrt1qmember";
const MEMBER = "03" + "b2".repeat(32);

vi.mock("../lightning/lnd", async (importActual) => ({
  ...(await importActual<typeof import("../lightning/lnd")>()),
  getLndUtxos: async () => ({
    utxos: h.block === null ? [] : [{
      address: ADDR, transaction_id: TX, transaction_vout: 0, tokens: 50_000,
      confirmation_count: h.tip - h.block + 1, address_format: "p2wpkh", output_script: "00",
    }],
  }),
  getLndInfo: async () => ({ block_height: h.tip, synced_to_chain: h.synced }),
  getLndChainTransactionsAfter: async () => {
    h.reads++;
    if (h.listFails) throw new Error("ETIMEDOUT (test)");
    // LND keeps a dropped payment in its list, unconfirmed.
    return { transactions: [h.block === null ? { id: TX, is_confirmed: false } : { id: TX, is_confirmed: true, block_id: h.header.hash, confirmation_height: h.block }] };
  },
  getLndBlockHeader: async () => ({ header: h.header.header }),
}));
vi.mock("./btcUsdSpot", async (importActual) => ({
  ...(await importActual<typeof import("./btcUsdSpot")>()),
  fetchBtcUsdSpotCents: async () => null,
}));
// Payments LND's wallet has spent are another file's; its own reads would blur `reads`.
vi.mock("./spentDeposits", () => ({ findSpentDeposits: async () => [], markDepositsSeen: () => {}, seenHeight: () => null }));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-in-chain-"));
process.env.DB_DIR = TMP;
process.env.TREASURY_PUBKEY = "02" + "aa".repeat(32);

let db: Database.Database;
let scan: typeof import("./detector").scanSubscriptionDeposits;
let told: () => string | null;

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  (await import("../db/migrate")).runMigrations();
  ({ db } = await import("../db"));
  ({ scanSubscriptionDeposits: scan } = await import("./detector"));
  const { paymentGoneAlert } = await import("./paymentInChain");
  told = () => paymentGoneAlert(Date.now())?.message ?? null;
  db.prepare("UPDATE subscription_policy SET first_run_acknowledged_at = 1 WHERE id = 1").run();
});
afterAll(() => { db.close(); fs.rmSync(TMP, { recursive: true, force: true }); });

const books = () => db.prepare("SELECT paid_through, last_payment_txid, (SELECT COUNT(*) FROM subscription_payment) AS n FROM subscription").get();
/** The chain moves to `tip`; two scans there, as every 15 seconds. */
async function at(tip: number, block: number | null = h.block): Promise<string | null> {
  h.tip = tip;
  h.block = block;
  await scan();
  await scan();
  return told();
}

let counted: unknown;
beforeEach(async () => {
  db.exec("DELETE FROM subscription_payment_in_chain; DELETE FROM subscription_payment; DELETE FROM subscription;");
  db.prepare(
    `INSERT INTO subscription (member_pubkey, deposit_address, derivation_path, paid_through, created_at, current_tier)
     VALUES (?, ?, 'x', 0, 0, 'prepay')`,
  ).run(MEMBER, ADDR);
  h.header = makeBlock(1_000, Math.floor(Date.now() / 1000) * 1000);
  h.synced = true;
  h.listFails = false;
  await at(1_000, 1_000);
  counted = books();
  expect(counted).toMatchObject({ n: 1, last_payment_txid: TX });
});

it("gone at two blocks: the treasury is told, nothing is taken back, and it ends when the payment is in a block again", async () => {
  expect(await at(1_001, null)).toBeNull(); // once is not enough, however many scans
  expect(await at(1_002)).toMatch(/50,000 sats.*no longer in the Bitcoin chain/);
  expect(books()).toEqual(counted);
  expect(await at(1_003, 1_003)).toBeNull();
  expect(books()).toEqual(counted); // and it isn't counted twice
});

it("a payment that only moved to the next block raises nothing, and one 6 blocks deep isn't looked for any more", async () => {
  expect(await at(1_001, null)).toBeNull();
  expect(await at(1_002, 1_002)).toBeNull();
  expect(await at(1_003, null)).toBeNull(); // the misses start again
  expect(await at(1_007, 1_002)).toBeNull();
  const reads = h.reads;
  expect(await at(1_008, null)).toBeNull();
  expect(await at(1_009)).toBeNull();
  expect(h.reads).toBe(reads);
});

it("an LND that is catching up, behind, or gives no answer raises nothing", async () => {
  h.synced = false;
  for (const tip of [1_001, 1_002, 1_003]) expect(await at(tip, null)).toBeNull();
  h.synced = true;
  for (const tip of [998, 999, 1_000]) expect(await at(tip)).toBeNull();
  h.listFails = true;
  for (const tip of [1_004, 1_005]) expect(await at(tip)).toBeNull();
  h.listFails = false;
  expect(await at(1_006)).toBeNull();
  expect(await at(1_007)).not.toBeNull(); // control: then it does
});
