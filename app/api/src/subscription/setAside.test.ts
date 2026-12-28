// guards: money, integrity
// A price raise and what it leaves behind, on a real migrated database: the
// price record (migration 096), a payment set aside, the operator's alert, and the
// command that counts it. Which price counts is paymentMath.test.ts's.

import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeBlock } from "./__fixtures__/fakeChain";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const chain = vi.hoisted(() => ({
  utxos: [] as any[],
  txs: [] as any[],
  headers: new Map<string, string>(),
  /** Runs while the scan waits for the dollar price, just before it credits. */
  beforeCredit: null as null | (() => void),
}));
vi.mock("../lightning/lnd", async (importActual) => ({
  ...(await importActual<typeof import("../lightning/lnd")>()),
  getLndUtxos: vi.fn(async () => ({ utxos: chain.utxos })),
  getLndInfo: vi.fn(async () => ({ block_height: 1_000, synced_to_chain: true })),
  getLndChainTransactionsAfter: vi.fn(async () => ({ transactions: chain.txs })),
  getLndBlockHeader: vi.fn(async (hash: string) => ({ header: chain.headers.get(hash)! })),
}));
vi.mock("./btcUsdSpot", async (importActual) => ({
  ...(await importActual<typeof import("./btcUsdSpot")>()),
  fetchBtcUsdSpotCents: vi.fn(async () => { chain.beforeCredit?.(); return null; }),
}));
/** Runs between the read of paid_through and its write. */
const between = vi.hoisted(() => ({ run: null as null | (() => void) }));
vi.mock("./paymentMath", async (importActual) => {
  const actual = await importActual<typeof import("./paymentMath")>();
  return {
    ...actual,
    computeNewPaidThrough: (...a: Parameters<typeof actual.computeNewPaidThrough>) => { between.run?.(); return actual.computeNewPaidThrough(...a); },
  };
});

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-set-aside-"));
const TREASURY = "02" + "aa".repeat(32);
process.env.DB_DIR = TMP_DIR;
process.env.TREASURY_PUBKEY = TREASURY;

const KARAN = "03" + "b2".repeat(32);
const OTHER = "03" + "c3".repeat(32);
const TX = "ab".repeat(32);
const TX2 = "cd".repeat(32);

let db: Database.Database;
let scan: typeof import("./detector").scanSubscriptionDeposits;
let countPayment: typeof import("../cli/count-payment").countPayment;
let alert: () => string | null;

beforeAll(async () => {
  (await import("../db/migrate")).runMigrations();
  ({ db } = await import("../db"));
  ({ scanSubscriptionDeposits: scan } = await import("./detector"));
  ({ countPayment } = await import("../cli/count-payment"));
  const { listSetAsidePayments, setAsideAlert } = await import("./setAside");
  alert = () => setAsideAlert(listSetAsidePayments(), Date.now())?.message ?? null;
  db.prepare("UPDATE subscription_policy SET first_run_acknowledged_at = 1 WHERE id = 1").run();
});
afterAll(() => { db.close(); fs.rmSync(TMP_DIR, { recursive: true, force: true }); });

const isTreasury = (pubkey: string) =>
  db.prepare("INSERT OR REPLACE INTO lnd_node_info (id, pubkey, network, updated_at) VALUES (1, ?, 'regtest', 1)").run(pubkey);
const setPrice = (p: number) => db.prepare("UPDATE subscription_policy SET price_sats = ? WHERE id = 1").run(p);
const prices = () => db.prepare("SELECT old_price_sats AS was, price_sats AS now FROM subscription_price_change ORDER BY id").all();
/** Moves the last price change back in time. */
const lastChangeWas = (ms: number) =>
  db.prepare("UPDATE subscription_price_change SET changed_at = ? WHERE id = (SELECT MAX(id) FROM subscription_price_change)").run(Date.now() - ms);

beforeEach(() => {
  db.exec("DELETE FROM subscription_payment; DELETE FROM subscription_pending_attribution; DELETE FROM subscription; DELETE FROM contacts;");
  setPrice(50_000);
  db.exec("DELETE FROM subscription_price_change; INSERT INTO subscription_price_change (price_sats, changed_at) VALUES (50000, 0)");
  for (const [m, a] of [[KARAN, "bc1karan"], [OTHER, "bc1other"]]) {
    db.prepare(
      `INSERT INTO subscription (member_pubkey, deposit_address, derivation_path, paid_through, created_at, current_tier)
       VALUES (?, ?, ?, ?, 1, 'prepay')`,
    ).run(m, a, m, Date.now() - 90 * DAY);
  }
  db.prepare("INSERT INTO contacts (pubkey, name, created_at, updated_at) VALUES (?, 'Karan', 1, 1)").run(KARAN);
  isTreasury(TREASURY);
  Object.assign(chain, { utxos: [], txs: [], beforeCredit: null });
  between.run = null;
});

/** A payment to Karan's address, in a block of its own `agoMs` ago. */
function pay(txid: string, tokens: number, agoMs: number, address = "bc1karan") {
  const block = makeBlock(900 + chain.txs.length, Math.floor((Date.now() - agoMs) / 1000) * 1000);
  chain.headers.set(block.hash, block.header);
  chain.txs.push({ id: txid, block_id: block.hash, confirmation_height: block.height });
  chain.utxos.push({ address, transaction_id: txid, transaction_vout: 0, tokens, confirmation_count: 3 });
}
const member = (m = KARAN) =>
  db.prepare("SELECT paid_through, current_tier FROM subscription WHERE member_pubkey = ?").get(m) as { paid_through: number; current_tier: string };
const credits = () =>
  db.prepare("SELECT txid, member_pubkey AS who, period_extension_days AS days FROM subscription_payment ORDER BY txid").all();
const count = (...args: string[]) => countPayment(args, Date.now());

describe("the price record", () => {
  it("the migration records the price it found; every later change adds one row, however it is made, and nothing else does", () => {
    setPrice(60_000);
    setPrice(60_000);
    db.prepare("UPDATE subscription_policy SET grace_days_worker = grace_days_worker, updated_at = 5 WHERE id = 1").run();
    db.prepare("INSERT OR REPLACE INTO subscription_policy SELECT * FROM (SELECT * FROM subscription_policy)").run();
    db.exec("CREATE TEMP TABLE p AS SELECT * FROM subscription_policy; UPDATE p SET price_sats = 70000; INSERT OR REPLACE INTO subscription_policy SELECT * FROM p; DROP TABLE p;");
    expect(prices()).toEqual([
      { was: null, now: 50_000 },
      { was: 50_000, now: 60_000 },
      { was: 60_000, now: 70_000 },
    ]);
  });

  it("on a database that already holds members, the migration adds the price it finds and changes no row", () => {
    const old = new Database(":memory:");
    const dir = path.join(__dirname, "../db/migrations");
    const run = (f: string) => old.exec(fs.readFileSync(path.join(dir, f), "utf8"));
    run("036_member_subscription.sql");
    old.exec(`UPDATE subscription_policy SET price_sats = 55000;
      INSERT INTO subscription VALUES ('m', 'a', 'p', 1, 1, NULL, NULL, 'current');
      INSERT INTO subscription_pending_attribution (txid, vout, amount_sats, member_pubkey, received_at, confirmed_at, reason) VALUES ('t', 0, 9, 'm', 1, 1, 'r');`);
    run("096_subscription_price_change.sql");
    expect(old.prepare("SELECT old_price_sats AS was, price_sats AS now FROM subscription_price_change").all()).toEqual([{ was: null, now: 55_000 }]);
    expect(old.prepare("SELECT txid, amount_sats, price_sats, resolution FROM subscription_pending_attribution").all()).toEqual([
      { txid: "t", amount_sats: 9, price_sats: null, resolution: null },
    ]);
    old.close();
  });
});

describe("a payment after a raise", () => {
  it("counts at the old price for 48 hours; after that it is set aside, with an alert", async () => {
    setPrice(60_000);
    lastChangeWas(47 * HOUR);
    pay(TX, 50_000, 0);
    await scan();
    expect(credits()).toEqual([{ txid: TX, who: KARAN, days: 30 }]);
    expect(alert()).toBeNull();

    lastChangeWas(49 * HOUR);
    pay(TX2, 50_000, 0);
    await scan();
    expect(credits()).toHaveLength(1);
    expect(alert()).toMatch(/^A payment of 50,000 sats from Karan, .* wasn't counted: it was below the price, 60,000 sats\. Karan got no membership time for it/);
  });
});

// Catches: a node whose public alias rewrites the operator's terminal line, so that
// a payment looks like another member's.
it("a name goes to the operator without control or direction characters, and with the member's key beside it", async () => {
  db.prepare("UPDATE contacts SET name = ?").run("Ka\u001b[2K\r\u202eran");
  setPrice(60_000);
  lastChangeWas(100 * HOUR);
  pay(TX, 50_000, 0);
  await scan();
  expect(count().text).toContain(`50,000 sats from Ka[2Kran (${KARAN.slice(0, 16)}), confirmed`);
});

describe("counting one by hand", () => {
  beforeEach(async () => {
    setPrice(60_000);
    lastChangeWas(100 * HOUR);
    pay(TX, 50_000, 2 * DAY);
    await scan();
  });

  it("counts once, from the payment's confirmation, for the member it was sent for; the scan and a second run add nothing", async () => {
    const confirmed = (db.prepare("SELECT confirmed_at c FROM subscription_pending_attribution").get() as { c: number }).c;
    const first = count(`${TX}:0`, "--days", "30");
    expect(first).toMatchObject({ ok: true, text: expect.stringMatching(/^Counted: Karan is now paid through /) });
    expect(member()).toEqual({ paid_through: confirmed + 30 * DAY, current_tier: "current" });

    expect(count(`${TX}:0`, "--days", "30")).toEqual({ ok: false, text: "Nothing changed: this payment is already counted." });
    expect(count(`${TX}:0`, "--leave").text).toBe("Nothing changed: this payment is already counted.");
    await scan();
    expect(credits()).toEqual([{ txid: TX, who: KARAN, days: 30 }]);
    expect(member().paid_through).toBe(confirmed + 30 * DAY);
    expect(member(OTHER).current_tier).toBe("prepay");
    expect(alert()).toBeNull();
  });

  it("left uncounted ends the alert and gives no time; it can still be counted later", async () => {
    expect(count(`${TX}:0`, "--leave").text).toBe("Left uncounted. The alert no longer shows it.");
    await scan();
    expect([credits(), alert()]).toEqual([[], null]);
    expect(count(`${TX}:0`, "--days", "25").ok).toBe(true);
    expect(credits()).toHaveLength(1);
  });

  it("changes nothing for a payment that was credited or never set aside, for bad days, without a decision, or on another node", async () => {
    pay(TX2, 60_000, 0);
    await scan();
    const before = [credits(), member()];
    expect(count(`${TX2}:0`, "--days", "30").text).toBe("Nothing changed: this payment is already counted.");
    expect(count(`${"ee".repeat(32)}:0`, "--days", "30").text).toBe("Nothing changed: no payment with this number was set aside.");
    for (const days of ["0", "-30", "367", "3e1", ""]) expect(count(`${TX}:0`, "--days", days).ok).toBe(false);
    expect(count(`${TX}:0`).text).toContain("Nothing changed yet.");
    isTreasury(OTHER);
    expect(count(`${TX}:0`, "--days", "30").text).toBe("Nothing changed: this node isn't the treasury.");
    expect([credits(), member()]).toEqual(before);
  });

  // Catches: the command, a process of its own, and the scan each adding days to the
  // date they read, so that the last one to write drops the other's.
  it("counted while a scan is crediting another payment of the same member: both add their days", async () => {
    pay(TX2, 60_000, DAY);
    chain.beforeCredit = () => { chain.beforeCredit = null; expect(count(`${TX}:0`, "--days", "30").ok).toBe(true); };
    await scan();
    expect(credits()).toHaveLength(2);
    const confirmed = (db.prepare("SELECT confirmed_at c FROM subscription_pending_attribution").get() as { c: number }).c;
    expect(member().paid_through).toBe(confirmed + 60 * DAY);
  });

  it("no other process can write between the scan's read of the date and its write", async () => {
    pay(TX2, 60_000, DAY);
    const other = new Database(path.join(TMP_DIR, "bitcorn.sqlite"), { timeout: 0 });
    let tried = "not tried";
    between.run = () => {
      try { other.prepare("UPDATE subscription SET paid_through = 1").run(); tried = "written"; } catch (e: any) { tried = e.code; }
    };
    await scan();
    other.close();
    expect(tried).toBe("SQLITE_BUSY");
  });
});
