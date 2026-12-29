// guards: money
// The treasury tells no member about its payments before it has looked for new
// ones (firstLook.ts), through the real routes and the real scan.
// catches: a member on auto-pay charged twice because the treasury, just
// started on older records, stated a lapsed date it had not checked; and every
// member left without an answer because of a failing LND read the scan doesn't need.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-first-look-"));
process.env.DB_DIR = path.join(TMP, "db");
const h = vi.hoisted(() => {
  const TREASURY = "02" + "aa".repeat(32);
  process.env.TREASURY_PUBKEY = TREASURY;
  return { TREASURY, synced: true, utxos: [] as any[], timesFail: false };
});

vi.mock("../lightning/lnd", async (importActual) => {
  const { makeBlock } = await import("./__fixtures__/fakeChain");
  const block = makeBlock(990, Math.floor(Date.now() / 1000) * 1000 - 3_600_000);
  return {
    ...(await importActual<typeof import("../lightning/lnd")>()),
    getLndUtxos: vi.fn(async () => ({ utxos: h.utxos })),
    getLndInfo: vi.fn(async () => ({ block_height: 1000, synced_to_chain: h.synced })),
    isLndAvailable: () => true,
    getLndPeers: vi.fn(async () => { throw new Error("ETIMEDOUT"); }), // every sync round fails here
    getLndChainTransactionsAfter: vi.fn(async () => {
      if (h.timesFail) throw new Error("lnd is slow");
      return {
        transactions: h.utxos.map((u) => ({ id: u.transaction_id, block_id: block.hash, confirmation_height: 990 })),
      };
    }),
    getLndBlockHeader: vi.fn(async () => ({ header: block.header })),
    lndSignMessage: vi.fn(async () => "sig"),
  };
});
vi.mock("../lightning/persist", async (importActual) => ({
  ...(await importActual<typeof import("../lightning/persist")>()),
  persistNodeInfo: vi.fn(async () => undefined),
}));
vi.mock("./btcUsdSpot", async (importActual) => ({
  ...(await importActual<typeof import("./btcUsdSpot")>()),
  fetchBtcUsdSpotCents: vi.fn(async () => null),
}));
vi.mock("./jwtVerify", async (importActual) => ({
  ...(await importActual<typeof import("./jwtVerify")>()),
  verifyEntitlementToken: vi.fn(async (bearer: string) => ({ sub: bearer, scope: "payment", iat: 0, exp: 0 })),
}));

const DAY = 86_400_000;
const LAPSED = "02" + "cc".repeat(32);
const PAID_UP = "02" + "dd".repeat(32);
let server: http.Server;
let scan: typeof import("./detector").scanSubscriptionDeposits;
let first: typeof import("./firstLook");
let db: import("better-sqlite3").Database;

async function ask(member: string, what: "status" | "payments") {
  const { port } = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${port}/api/subscription/${what}`, { headers: { Authorization: `Bearer ${member}` } });
  return { code: res.status, body: (await res.json()) as any };
}

beforeAll(async () => {
  const { runMigrations } = await import("../db/migrate");
  runMigrations();
  ({ db } = await import("../db"));
  ({ scanSubscriptionDeposits: scan } = await import("./detector"));
  first = await import("./firstLook");
  const { handleRequest } = await import("../index");
  server = http.createServer(handleRequest as http.RequestListener);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  db.prepare("UPDATE subscription_policy SET first_run_acknowledged_at = 1 WHERE id = 1").run();
  db.prepare("INSERT INTO lnd_node_info (id, pubkey, network, node_role, updated_at) VALUES (1, ?, 'regtest', 'treasury', 0)").run(h.TREASURY);
});
afterAll(() => {
  server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});
beforeEach(() => {
  first.resetFirstLookForTests();
  Object.assign(h, { synced: true, utxos: [], timesFail: false });
  db.exec("DELETE FROM subscription_payment; DELETE FROM subscription");
  const add = (pubkey: string, address: string, paidThrough: number, tier: string) => {
    db.prepare(
      `INSERT INTO subscription (member_pubkey, deposit_address, derivation_path, paid_through, created_at, current_tier)
       VALUES (?, ?, 'l', ?, 1, ?)`,
    ).run(pubkey, address, paidThrough, tier);
    db.prepare(
      `INSERT INTO subscription_payment (member_pubkey, amount_sats, received_at, period_extension_days, kind, admin_reason)
       VALUES (?, 0, 1, 30, 'admin_override', 'seed')`,
    ).run(pubkey);
  };
  add(LAPSED, "bcrt1qlapsed", Date.now() - 45 * DAY, "routing_lapsed");
  add(PAID_UP, "bcrt1qpaidup", Date.now() + 10 * DAY, "current");
});

const payment = { address: "bcrt1qlapsed", transaction_id: "ab".repeat(32), transaction_vout: 0, tokens: 50_000, confirmation_count: 11 };

describe("before the treasury has looked for payments", () => {
  it("tells nobody a date or an address, and a lapsed member nothing while LND is still syncing", async () => {
    for (const who of [LAPSED, PAID_UP]) {
      for (const what of ["status", "payments"] as const) {
        expect(await ask(who, what)).toEqual({ code: 503, body: first.NOT_READY_BODY });
      }
    }

    // LND answers, but has not read the block that holds the payment.
    h.synced = false;
    await scan();
    expect((await ask(LAPSED, "status")).code).toBe(503);
    expect((await ask(PAID_UP, "status")).code).toBe(200); // paid: nothing to charge, nothing to wait for
  });

  it("still says nothing to a member whose payment it found but could not credit", async () => {
    h.utxos = [payment];
    h.timesFail = true;
    await scan();
    expect((await ask(LAPSED, "status")).code).toBe(503);
  });
});

describe("once it has looked", () => {
  it("answers with the found payment credited, and answers a member who has not paid as before", async () => {
    h.utxos = [payment];
    await scan();
    const paid = await ask(LAPSED, "status");
    expect(paid.code).toBe(200);
    expect(paid.body.current_tier).toBe("current");
    expect(paid.body.paid_through).toBeGreaterThan(Date.now());
    expect((await ask(LAPSED, "payments")).body.payments[0].txid).toBe(payment.transaction_id);
  });

  it("answers a lapsed member who has not paid, so they can pay", async () => {
    await scan();
    const s = await ask(LAPSED, "status");
    expect(s.code).toBe(200);
    expect(s.body).toMatchObject({ current_tier: "routing_lapsed", deposit_address: "bcrt1qlapsed" });
  });
});

describe("a sync round that keeps failing", () => {
  const quiet = () => { for (const m of ["log", "warn"] as const) vi.spyOn(console, m).mockImplementation(() => {}); };
  const boot = async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    (await import("../index")).bootSideEffects();
  };
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("holds up neither the first look at a start nor a payment that comes later", async () => {
    quiet();
    await boot();
    await vi.waitFor(async () => expect((await ask(LAPSED, "status")).body.current_tier).toBe("routing_lapsed"));
    h.utxos = [payment];
    vi.advanceTimersByTime(15_000);
    await vi.waitFor(async () => expect((await ask(LAPSED, "status")).body.current_tier).toBe("current"));
  });

  it("still tells a lapsed member nothing while LND is catching up", async () => {
    quiet();
    h.synced = false;
    await boot();
    await vi.waitFor(async () => expect((await ask(PAID_UP, "status")).code).toBe(200)); // the scan is over
    expect((await ask(LAPSED, "status")).code).toBe(503);
  });
});
