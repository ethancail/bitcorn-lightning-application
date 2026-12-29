// guards: money, integrity
// catches: a member's bitcoin credited to somebody else, twice, or never, when the
// operator puts back a member whom a restored copy had forgotten.
//
// The real scan does the counting, on a real migrated database; LND is a fake wallet.

import fs from "fs";
import os from "os";
import path from "path";
import { bech32 } from "bech32";
import type Database from "better-sqlite3";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { makeBlock } from "../subscription/__fixtures__/fakeChain";

const wallet = vi.hoisted(() => ({ tip: 1_000, addresses: [] as string[], txs: [] as any[], headers: new Map<string, string>(), duringScan: null as null | (() => Promise<void>) }));
vi.mock("../lightning/lnd", async (importActual) => ({
  ...(await importActual<typeof import("../lightning/lnd")>()),
  getLndChainAddresses: async () => wallet.addresses,
  getLndChainTransactions: async () => ({ transactions: wallet.txs }),
  getLndChainTransactionsAfter: async (after: number) => {
    await wallet.duringScan?.();
    return { transactions: wallet.txs.filter((t) => t.confirmation_height > after) };
  },
  getLndUtxos: async () => ({ utxos: [] }), // every coin here is spent: the hard case
  getLndInfo: async () => ({ block_height: wallet.tip, synced_to_chain: true }),
  getLndBlockHeader: async (hash: string) => ({ header: wallet.headers.get(hash)! }),
}));
vi.mock("../subscription/btcUsdSpot", async (importActual) => ({
  ...(await importActual<typeof import("../subscription/btcUsdSpot")>()),
  fetchBtcUsdSpotCents: async () => null,
}));

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-put-back-"));
const TREASURY = "02" + "aa".repeat(32);
Object.assign(process.env, { DB_DIR: DIR, TREASURY_PUBKEY: TREASURY });

const DAY = 86_400_000;
const LENA = "03" + "1e".repeat(32);
const KARL = "03" + "ca".repeat(32);
const program = (n: number) => Buffer.alloc(20, n);
const addressOf = (n: number) => bech32.encode("bc", [0, ...bech32.toWords(program(n))]);
const [LENAS, KARLS, NEWER, OUTSIDE] = [1, 2, 3, 4].map(addressOf);

let db: Database.Database;
let scan: typeof import("../subscription/detector").scanSubscriptionDeposits;
let putBack: typeof import("./put-back-member").putBackMember;

beforeAll(async () => {
  (await import("../db/migrate")).runMigrations();
  ({ db } = await import("../db"));
  ({ scanSubscriptionDeposits: scan } = await import("../subscription/detector"));
  ({ putBackMember: putBack } = await import("./put-back-member"));
  db.prepare("UPDATE subscription_policy SET first_run_acknowledged_at = 1 WHERE id = 1").run();
  db.prepare("INSERT INTO lnd_node_info (id, pubkey, network, updated_at) VALUES (1, ?, 'regtest', 1)").run(TREASURY);
});
afterAll(() => { db.close(); fs.rmSync(DIR, { recursive: true, force: true }); });

beforeEach(async () => {
  db.exec("DELETE FROM subscription_payment; DELETE FROM subscription_pending_attribution; DELETE FROM subscription; DELETE FROM subscription_deposits_seen;");
  Object.assign(wallet, { tip: 1_000, addresses: [LENAS, KARLS, NEWER], txs: [], duringScan: null });
  join(KARL, KARLS);
  pay(1, LENAS, 990); // Lena paid; the restored copy knows only Karl
  await scan(); // the first look sets the mark to 1,000, past her payment
  expect(who()).toEqual([[KARL, KARLS, 0]]);
});

function join(pubkey: string, address: string): void {
  const now = Date.now();
  db.prepare("INSERT INTO subscription VALUES (?, ?, 'l', ?, ?, NULL, NULL, 'prepay')").run(pubkey, address, now, now);
}
const blockTime = (height: number) => Math.floor((Date.now() - 2 * DAY) / 1000 / 60) * 60_000 + height * 1000;
const paidAt = new Map<string, number>();
function pay(n: number, address: string, height: number): void {
  const block = makeBlock(height, blockTime(height));
  wallet.headers.set(block.hash, block.header);
  const value = Buffer.alloc(8);
  value.writeBigUInt64LE(50_000n);
  const script = "0014" + Buffer.from(bech32.fromWords(bech32.decode(address).words.slice(1))).toString("hex");
  paidAt.set(address, block.timeMs);
  wallet.txs.push({
    id: String(n).padStart(64, "0"), block_id: block.hash, confirmation_height: height, confirmation_count: 11, is_confirmed: true,
    created_at: new Date(block.timeMs).toISOString(),
    transaction: "0200000001" + "07".repeat(32) + "00000000" + "00" + "ffffffff" + "01" + value.toString("hex") + "16" + script + "00000000",
  });
}
/** Every member: node ID, address, payments counted. */
const who = () =>
  db.prepare("SELECT member_pubkey m, deposit_address a, (SELECT COUNT(*) FROM subscription_payment p WHERE p.member_pubkey = s.member_pubkey) n FROM subscription s ORDER BY m").raw().all();
const paidThrough = (m: string) => db.prepare("SELECT paid_through FROM subscription WHERE member_pubkey = ?").pluck().get(m);
const refuses = async (args: string[], why: RegExp) => {
  const before = who();
  const r = await putBack(args);
  expect(r).toMatchObject({ ok: false, text: expect.stringMatching(why) });
  expect(who()).toEqual(before);
};

it("looks without changing anything; then the scan counts the spent payment once, from its block's time", async () => {
  expect(await putBack([LENA, LENAS])).toMatchObject({ ok: true, text: expect.stringContaining("Nothing changed yet") });
  expect(who()).toEqual([[KARL, KARLS, 0]]);

  expect((await putBack([LENA, LENAS, "--put-back"])).ok).toBe(true);
  expect(paidThrough(LENA)).toBe(0); // no date of its own
  await scan();
  await scan();
  expect(who()).toEqual([[LENA, LENAS, 1], [KARL, KARLS, 0]]);
  expect(paidThrough(LENA)).toBe(paidAt.get(LENAS)! + 30 * DAY);
  await refuses([LENA, LENAS, "--put-back"], /in the records already, with 1 payment/);
});

it("gives a member back their own address in place of a newer one; the date is the same", async () => {
  join(LENA, NEWER);
  expect((await putBack([LENA, LENAS, "--put-back"])).ok).toBe(true);
  await scan();
  expect(who()).toEqual([[LENA, LENAS, 1], [KARL, KARLS, 0]]);
  expect(paidThrough(LENA)).toBe(paidAt.get(LENAS)! + 30 * DAY);
});

it("refuses an address the wallet didn't make, another member's, one nothing was paid to, and a newer one with money on it", async () => {
  await refuses([LENA, OUTSIDE, "--put-back"], /isn't one the treasury's wallet made/);
  await refuses([LENA, KARLS, "--put-back"], /belongs to/);
  await refuses([LENA, NEWER, "--put-back"], /no confirmed payment/);
  join(LENA, NEWER);
  pay(2, NEWER, 999);
  await refuses([LENA, LENAS, "--put-back"], /would lose it/);
});

it("refuses while another member's payment waits in the blocks it would look through again", async () => {
  pay(2, KARLS, 992); // uncounted, before the mark: perhaps settled by hand
  await refuses([LENA, LENAS, "--put-back"], /isn't counted yet/);
});

it("done while a scan is under way, the payment is still counted", async () => {
  wallet.tip = 1_001;
  wallet.duringScan = async () => { wallet.duringScan = null; expect((await putBack([LENA, LENAS, "--put-back"])).ok).toBe(true); };
  await scan(); // read the members before Lena was back
  wallet.tip = 1_002;
  await scan();
  expect(who()).toEqual([[LENA, LENAS, 1], [KARL, KARLS, 0]]);
});
