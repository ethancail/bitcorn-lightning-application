// guards: money, integrity
// Coinbase takes an order or a withdrawal and the answer is empty or lost
// (Ethan, 2026-12-28): the buy is held, looked up and recorded once, never bought
// again outside the limits; a withdrawal is never sent twice.
//
// The real runTick, exchange.ts, coinbaseProvider.ts and coinbaseClient.ts.
// Stubbed: global fetch, as a small simulated Coinbase; the price; LND.

import fs from "fs";
import path from "path";
import { generateKeyPairSync } from "crypto";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  process.env.AUTOBUY_ENABLED = "true";
  process.env.AUTOBUY_MAX_SINGLE_BUY_USD = "1000";
  process.env.AUTOBUY_MAX_7D_USD = "2000";
  process.env.AUTOBUY_MAX_30D_USD = "5000";
  process.env.AUTOBUY_FAILURE_PAUSE_THRESHOLD = "3";
  return { pem: "" };
});
h.pem = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;

const price = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../price/btcUsdCache", () => ({ getBtcUsd: price.get }));
vi.mock("./credentials", () => ({ decrypt: () => h.pem }));
vi.mock("../lightning/lnd", () => ({ createLndChainAddress: vi.fn(), getLndInfo: async () => ({ public_key: "02node" }), ownsLndChainAddress: async () => false, getLndChainAddresses: async () => { throw new Error("unsupported"); } }));

import { ENV } from "../config/env";
import { clientOrderIdFor, runCatchUp, runTick } from "./scheduler";
import { seedToken, spotRate } from "./__fixtures__/powerLawGates";

const MIGRATIONS = path.join(__dirname, "../db/migrations");
/** Mon 2030-01-07 12:00:00 UTC. */
const T0 = 1894017600;
const SLOT = T0 - 60;
const TICK = 900;
const PRICE = 400_000; // tier 1

type Answer = "normal" | "empty" | "lost" | "502";
type Order = { order_id: string; client_order_id: string; usd: number; listedAt: number; cancelled?: boolean };
let db: Database.Database;
let book: Order[];
let sends: number;
let calls: string[];
/** What happens to the next POST: does Coinbase carry it out, and how does it answer? */
let next: { taken: boolean; answer: Answer };
let listBroken: boolean;
/** USD in the account before the buys. */
let funds: number;
/** The next orders end like this instead of being filled. */
let unfilled: boolean;
/** Runs while Coinbase is asked for the balance, or for its list of orders, once. */
let whileWeighed: (() => void) | null;
let whileLookedUp: (() => void) | null;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
function answered(body: unknown): Response {
  if (next.answer === "lost") throw new TypeError("fetch failed: socket hang up");
  if (next.answer === "empty") return new Response("", { status: 200 });
  if (next.answer === "502") return new Response("bad gateway", { status: 502 });
  return json(body);
}

function coinbase(method: string, u: URL, body: any): Response {
  const p = u.pathname;
  if (p.startsWith("/api/v3/brokerage/market/products/")) return json({ quote_min_size: "1" });
  if (p === "/api/v3/brokerage/accounts") {
    whileWeighed?.();
    whileWeighed = null;
    const usd = funds - book.reduce((sum, o) => sum + o.usd, 0);
    const acct = (currency: string, value: string) => ({ uuid: `u-${currency}`, currency, available_balance: { value, currency } });
    return json({ accounts: [acct("USD", String(usd)), acct("BTC", "1")] });
  }
  if (method === "POST" && p === "/api/v3/brokerage/orders") {
    // As documented: an id that is not unique creates nothing and returns the order that has it.
    let order = book.find((o) => o.client_order_id === body.client_order_id);
    if (!order && next.taken) {
      order = {
        order_id: `o-${book.length + 1}`, client_order_id: body.client_order_id,
        usd: Number(body.order_configuration.market_market_ioc.quote_size), listedAt: Date.now() + 60_000, cancelled: unfilled,
      };
      book.push(order);
    }
    return answered({ success: true, success_response: { order_id: order?.order_id } });
  }
  if (p === "/api/v3/brokerage/orders/historical/batch") {
    const during = whileLookedUp;
    whileLookedUp = null;
    during?.();
    if (listBroken) return new Response("busy", { status: 503 });
    return json({ orders: book.filter((o) => Date.now() >= o.listedAt), has_next: false });
  }
  if (p.startsWith("/api/v3/brokerage/orders/historical/")) {
    const o = book.find((x) => x.order_id === p.split("/").pop())!;
    if (o.cancelled) return json({ order: { order_id: o.order_id, status: "CANCELLED", filled_size: "0", filled_value: "0" } });
    return json({ order: { order_id: o.order_id, status: "FILLED", filled_size: String(o.usd / PRICE), filled_value: String(o.usd), filled_at: new Date().toISOString() } });
  }
  if (method === "POST" && p === "/v2/accounts/u-BTC/transactions") {
    sends++;
    return answered({ data: { id: `tx-${sends}` } });
  }
  throw new Error(`unrouted ${method} ${p}`);
}

const posts = () => calls.filter((c) => c === "POST /api/v3/brokerage/orders").length;
const runs = () => db.prepare("SELECT status, coinbase_order_id, intended_buy_usd, error_code FROM autobuy_runs ORDER BY id").all() as any[];
const nextRunAt = () => (db.prepare("SELECT next_run_at AS n FROM autobuy_config").get() as { n: number }).n;
const activeAlerts = () => db.prepare("SELECT type, json_extract(context_json, '$.error_code') AS code FROM autobuy_alerts WHERE status = 'active'").all();
async function tickAt(sec: number): Promise<void> {
  vi.setSystemTime(sec * 1000);
  await runTick(db);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  db = new Database(":memory:");
  for (const f of fs.readdirSync(MIGRATIONS).filter((x) => x.endsWith(".sql")).sort()) {
    try { db.exec(fs.readFileSync(path.join(MIGRATIONS, f), "utf8")); } catch (e: any) {
      if (!/duplicate column|already exists/.test(e.message)) throw e;
    }
  }
  book = []; sends = 0; calls = []; listBroken = false; funds = 1000; unfilled = false; whileWeighed = whileLookedUp = null;
  next = { taken: true, answer: "normal" };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    calls.push(`${init.method ?? "GET"} ${u.pathname}`);
    return coinbase(init.method ?? "GET", u, init.body ? JSON.parse(String(init.body)) : null);
  });
  seedToken(db, { scope: "full", expiresAtMs: (T0 + 400 * 86400) * 1000 });
  price.get.mockImplementation(() => spotRate(PRICE));
  db.prepare(
    `UPDATE autobuy_config SET enabled = 1, provider = 'coinbase', base_unit_usd = 100, frequency = 'monthly', paused_reason = NULL,
       currency_preference = 'usd_only', withdraw_address = 'bcrt1qnode', withdraw_address_whitelisted_at = 1, sweep_day_of_week = 4, next_run_at = ?`,
  ).run(SLOT);
  db.prepare("INSERT INTO coinbase_credentials (id, key_name, encrypted_private_key, nonce, connected_at) VALUES (1, 'k', x'00', x'00', 1)").run();
});
afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a buy whose answer didn't arrive", () => {
  it.each(["empty", "lost", "502"] as const)("%s, but Coinbase took it: held, then recorded once at the next tick, and bought once", async (answer) => {
    next = { taken: true, answer };
    await tickAt(T0);
    expect(runs()).toMatchObject([{ status: "buy_outcome_unknown", intended_buy_usd: 100 }]);
    expect(nextRunAt()).toBe(SLOT);
    expect(activeAlerts()).toEqual([{ type: "AUTOBUY_ORDER_FAILED", code: "outcome_unknown" }]);
    next = { taken: true, answer: "normal" };
    await tickAt(T0 + TICK);
    await tickAt(T0 + 2 * TICK);
    expect(book).toHaveLength(1);
    expect(posts()).toBe(1);
    expect(runs()).toMatchObject([{ status: "awaiting_withdraw_hold", coinbase_order_id: "o-1" }]); // on its way home
    expect(nextRunAt()).toBeGreaterThan(T0 + 2 * TICK);
  });

  it("Coinbase never took it: placed again under the same id, once", async () => {
    next = { taken: false, answer: "lost" };
    await tickAt(T0);
    next = { taken: true, answer: "normal" };
    await tickAt(T0 + TICK);
    expect(book.map((o) => o.client_order_id)).toEqual([clientOrderIdFor("scheduled", SLOT)]);
    expect(runs()).toMatchObject([{ coinbase_order_id: "o-1" }]);
  });

  it("placed again under a 7 day limit that has room for it once: the held buy isn't counted against itself", async () => {
    const cap = ENV.autoBuyMax7dUsd;
    ENV.autoBuyMax7dUsd = 150;
    try {
      next = { taken: false, answer: "lost" };
      await tickAt(T0);
      next = { taken: true, answer: "normal" };
      await tickAt(T0 + TICK);
      expect(runs()).toMatchObject([{ coinbase_order_id: "o-1" }]);
    } finally {
      ENV.autoBuyMax7dUsd = cap;
    }
  });

  it("the lookup fails too: nothing is bought until it works", async () => {
    next = { taken: true, answer: "empty" };
    await tickAt(T0);
    next = { taken: true, answer: "normal" };
    listBroken = true;
    await tickAt(T0 + TICK);
    expect(posts()).toBe(1);
    expect(runs()).toMatchObject([{ status: "buy_outcome_unknown" }]);
    listBroken = false;
    await tickAt(T0 + 2 * TICK);
    expect(posts()).toBe(1);
    expect(runs()).toMatchObject([{ coinbase_order_id: "o-1" }]);
  });
});

const config = () => db.prepare("SELECT enabled, paused_reason FROM autobuy_config").get();
const pause = () => db.prepare("UPDATE autobuy_config SET enabled = 0, paused_reason = 'user_paused'").run();

describe("Coinbase is away, or the member pauses, while a buy is held", () => {
  it("away for an hour: Auto-Buy stays on, and the buy is recorded once Coinbase answers", async () => {
    next = { taken: true, answer: "lost" };
    await tickAt(T0);
    next = { taken: true, answer: "normal" };
    listBroken = true;
    for (let i = 1; i <= 4; i++) await tickAt(T0 + i * TICK);
    expect(config()).toEqual({ enabled: 1, paused_reason: null });
    listBroken = false;
    await tickAt(T0 + 5 * TICK);
    expect(posts()).toBe(1);
    expect(runs()).toMatchObject([{ status: "awaiting_withdraw_hold", coinbase_order_id: "o-1" }]);
  });

  it("paused, and Coinbase has the order: not given up while the list may lag, then recorded", async () => {
    next = { taken: true, answer: "lost" };
    await tickAt(T0);
    next = { taken: true, answer: "normal" };
    book[0].listedAt = (T0 + 500) * 1000;
    pause();
    await tickAt(T0 + 400);
    expect(runs()).toMatchObject([{ status: "buy_outcome_unknown" }]);
    await tickAt(T0 + 400 + TICK);
    expect(posts()).toBe(1);
    expect(runs()).toMatchObject([{ status: "awaiting_withdraw_hold", coinbase_order_id: "o-1" }]);
    expect(config()).toEqual({ enabled: 0, paused_reason: "user_paused" });
  });

  it("paused, and Coinbase never had the order: closed without placing it, then or when Auto-Buy is turned on again", async () => {
    next = { taken: false, answer: "lost" };
    await tickAt(T0);
    next = { taken: true, answer: "normal" };
    pause();
    await tickAt(T0 + TICK);
    expect(runs()).toMatchObject([{ status: "failed_buy", error_code: "not_placed_while_paused" }]);
    expect(activeAlerts()).toEqual([]);
    db.prepare("UPDATE autobuy_config SET enabled = 1, paused_reason = NULL").run();
    await tickAt(T0 + 2 * TICK);
    expect(book).toEqual([]);
  });
});

describe("after a restart, or beside another process", () => {
  const order = (listedAt = 0): Order => ({ order_id: "o-1", client_order_id: clientOrderIdFor("scheduled", SLOT), usd: 100, listedAt });

  it("the app stopped after Coinbase took the order: it is found, not bought again", async () => {
    book = [order()];
    await tickAt(T0);
    expect(posts()).toBe(0);
    expect(runs()).toMatchObject([{ coinbase_order_id: "o-1" }]);
  });

  it("the same for a member's very first buy, which has no scheduled time yet", async () => {
    db.prepare("UPDATE autobuy_config SET next_run_at = NULL").run();
    let atTheStop: Buffer | null = null; // the database as the order leaves
    vi.stubGlobal("fetch", ((real: typeof fetch) => async (url: string, init: RequestInit = {}) => {
      if (init.method === "POST") atTheStop ??= db.serialize();
      return real(url, init);
    })(fetch));
    await tickAt(T0);
    db.close();
    db = new Database(atTheStop!);
    await tickAt(T0 + TICK);
    expect(book).toHaveLength(1);
    expect(runs()).toMatchObject([{ coinbase_order_id: "o-1" }]);
  });

  it.each([
    ["the scheduled buy", 100, () => runTick(db)],
    ["the missed intervals", 200, () => runCatchUp(db, { intervals: 2, usd: 200 })],
  ])("%s: the app stopped as the order left, and it used the money up: found, recorded once, not skipped as too little money", async (_name, usd, press) => {
    if (usd === 200) missedIntervals(); // nothing scheduled is due
    vi.setSystemTime(T0 * 1000);
    funds = usd + 5;
    let atTheStop: Buffer | null = null; // the database as the order leaves
    vi.stubGlobal("fetch", ((real: typeof fetch) => async (url: string, init: RequestInit = {}) => {
      if (init.method === "POST") atTheStop ??= db.serialize();
      return real(url, init);
    })(fetch));
    await press();
    funds = usd; // the rest went on the fee
    db.close();
    db = new Database(atTheStop!);
    await tickAt(T0 + TICK);
    await tickAt(T0 + 2 * TICK);
    expect(book).toHaveLength(1);
    expect(runs().filter((r) => r.status !== "skipped_missed_interval")).toMatchObject([{ status: "awaiting_withdraw_hold", coinbase_order_id: "o-1", intended_buy_usd: usd }]);
  });

  it("the membership isn't known when a held buy could be placed again: it stays held, and is placed when it is", async () => {
    next = { taken: false, answer: "lost" };
    await tickAt(T0);
    next = { taken: true, answer: "normal" };
    db.prepare("DELETE FROM subscription_local_token").run();
    await tickAt(T0 + TICK);
    expect(runs()).toMatchObject([{ status: "buy_outcome_unknown" }]);
    seedToken(db, { scope: "full", expiresAtMs: (T0 + 400 * 86400) * 1000 });
    await tickAt(T0 + 2 * TICK);
    expect(book).toHaveLength(1);
    expect(runs()).toMatchObject([{ coinbase_order_id: "o-1" }]);
  });

  it("and if it can't be looked up then, the slot is held: neither bought again nor skipped", async () => {
    book = [order()];
    listBroken = true;
    await tickAt(T0);
    expect(posts()).toBe(0);
    expect(runs()).toMatchObject([{ status: "buy_outcome_unknown" }]);
    listBroken = false;
    await tickAt(T0 + TICK);
    expect(runs()).toMatchObject([{ coinbase_order_id: "o-1" }]);
  });

  it("the order is already in the history: no second row, and the schedule moves on once", async () => {
    book = [order()];
    db.prepare("INSERT INTO autobuy_runs (scheduled_for, status, coinbase_order_id, created_at, updated_at, provider) VALUES (?, 'buy_placed', 'o-1', 1, 1, 'coinbase')").run(SLOT);
    await tickAt(T0);
    expect(runs().filter((r) => r.coinbase_order_id === "o-1")).toHaveLength(1);
    expect(nextRunAt()).toBe(T0 + 30 * 86400);
  });
});

const missedIntervals = () => {
  const add = db.prepare("INSERT INTO autobuy_runs (scheduled_for, status, created_at, updated_at, provider) VALUES (?, 'skipped_missed_interval', 1, 1, 'coinbase')");
  for (const daysAgo of [60, 30]) add.run(T0 - daysAgo * 86400);
  db.prepare("UPDATE autobuy_config SET next_run_at = ?").run(T0 + 86400);
  vi.setSystemTime(T0 * 1000);
};

describe("Buy missed intervals, pressed twice at once", () => {
  const twice = () => Promise.all([1, 2].map(() => runCatchUp(db, { intervals: 2, usd: 200 })));
  const buys = () => runs().filter((r) => r.status !== "skipped_missed_interval");

  it("one order, one row", async () => {
    missedIntervals();
    const results = await twice();
    expect(results.map((r) => r.ok).sort()).toEqual([false, true]);
    expect(book).toHaveLength(1);
    expect(buys()).toMatchObject([{ status: "buy_placed", coinbase_order_id: "o-1" }]);
  });

  it("an order that ended without buying gives the intervals back, and buying them again is a new order", async () => {
    missedIntervals();
    unfilled = true;
    await runCatchUp(db, { intervals: 2, usd: 200 });
    await tickAt(T0 + TICK);
    expect(buys()).toMatchObject([{ status: "failed_buy", error_code: "cancelled" }]);
    unfilled = false;
    book[0].usd = 0; // nothing was spent
    expect(await runCatchUp(db, { intervals: 2, usd: 200 })).toMatchObject({ ok: true, order_id: "o-2" });
    await tickAt(T0 + 2 * TICK);
    expect(buys()).toMatchObject([{ status: "failed_buy" }, { status: "awaiting_withdraw_hold", coinbase_order_id: "o-2" }]);
    expect(await runCatchUp(db, { intervals: 2, usd: 200 })).toMatchObject({ code: "nothing_to_claim" });
  });

  it("with Execute Now's round in the same second, either one first: together they stay under the 7 day limit", async () => {
    const cap = ENV.autoBuyMax7dUsd;
    ENV.autoBuyMax7dUsd = 250;
    try {
      for (const catchUpFirst of [false, true]) {
        db.prepare("DELETE FROM autobuy_runs").run();
        book = [];
        missedIntervals();
        db.prepare("UPDATE autobuy_config SET next_run_at = ?").run(T0);
        const starts = [() => runTick(db), () => runCatchUp(db, { intervals: 2, usd: 200 })];
        await Promise.all((catchUpFirst ? starts.reverse() : starts).map((go) => go()));
        expect(book.map((o) => o.usd)).toEqual([catchUpFirst ? 200 : 100]);
      }
    } finally {
      ENV.autoBuyMax7dUsd = cap;
    }
  });

  it("the answer lost: one held row, and the next tick records the one order", async () => {
    missedIntervals();
    next = { taken: true, answer: "lost" };
    await twice();
    next = { taken: true, answer: "normal" };
    expect(buys()).toMatchObject([{ status: "buy_outcome_unknown" }]);
    await tickAt(T0 + TICK);
    expect(book).toHaveLength(1);
    expect(buys()).toMatchObject([{ coinbase_order_id: "o-1", intended_buy_usd: 200 }]);
  });

  it("stopped after the row was written and before the intervals were claimed: the same row again, not a second", async () => {
    missedIntervals();
    await runCatchUp(db, { intervals: 2, usd: 200 });
    db.prepare("UPDATE autobuy_runs SET claimed_by_run_id = NULL").run();
    vi.setSystemTime((T0 + 120) * 1000);
    expect(await runCatchUp(db, { intervals: 2, usd: 200 })).toMatchObject({ ok: true, order_id: "o-1" });
    expect(buys()).toHaveLength(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM autobuy_runs WHERE claimed_by_run_id IS NOT NULL").get()).toEqual({ n: 2 });
  });
});

describe("the member presses Pause before the order has left", () => {
  const pauseWhile = (asked: string) => { if (asked === "the balance") whileWeighed = pause; else whileLookedUp = pause; };
  const turnOn = () => db.prepare("UPDATE autobuy_config SET enabled = 1, paused_reason = NULL").run();

  for (const asked of ["the balance", "the list of orders"]) {
    it(`while ${asked} is asked for: the scheduled buy isn't placed, and is made once Auto-Buy is on again`, async () => {
      pauseWhile(asked);
      await tickAt(T0);
      expect(posts()).toBe(0);
      expect(runs()).toEqual([]);
      expect(nextRunAt()).toBe(SLOT);
      expect(activeAlerts()).toEqual([]);
      turnOn();
      await tickAt(T0 + TICK);
      expect(book).toHaveLength(1);
    });

    it(`while ${asked} is asked for: nor are the missed intervals; refused, and they stay offered`, async () => {
      missedIntervals();
      pauseWhile(asked);
      expect(await runCatchUp(db, { intervals: 2, usd: 200 })).toMatchObject({ ok: false, code: "not_schedulable" });
      expect(posts()).toBe(0);
      expect(runs()).toHaveLength(2);
      expect(db.prepare("SELECT COUNT(*) AS n FROM autobuy_runs WHERE claimed_by_run_id IS NULL").get()).toEqual({ n: 2 });
    });
  }

  it("while a held buy is about to be placed again: not placed, closed later, and nothing counted as failed", async () => {
    next = { taken: false, answer: "lost" };
    await tickAt(T0);
    next = { taken: true, answer: "normal" };
    const before = db.prepare("SELECT consecutive_failures AS n FROM autobuy_config").get();
    whileLookedUp = () => { whileLookedUp = pause; }; // the first look finds nothing; Pause comes during the second
    await tickAt(T0 + TICK);
    expect(book).toEqual([]);
    expect(runs()).toMatchObject([{ status: "buy_outcome_unknown" }]);
    expect(db.prepare("SELECT consecutive_failures AS n FROM autobuy_config").get()).toEqual(before);
    await tickAt(T0 + 2 * TICK);
    expect(book).toEqual([]);
    expect(runs()).toMatchObject([{ status: "failed_buy", error_code: "not_placed_while_paused" }]);
  });
});

// Ethan, 2026-12-28: changing the key is never refused, and never buys twice.
describe("the key is changed while a buy is held", () => {
  const newKey = (sec: number) => db.prepare("UPDATE coinbase_credentials SET connected_at = ?").run(sec);
  const heldThen = async (sec: number) => {
    next = { taken: true, answer: "lost" };
    await tickAt(T0);
    next = { taken: true, answer: "normal" };
    newKey(sec);
  };

  it("to another account, which doesn't have the order: not bought again; closed, the member told, and the next slot buys as usual", async () => {
    await heldThen(T0 + 60);
    book = []; // the new account's orders
    await tickAt(T0 + TICK);
    await tickAt(T0 + 2 * TICK);
    expect(posts()).toBe(1);
    expect(runs()).toMatchObject([{ status: "buy_not_known", coinbase_order_id: null }]);
    expect(activeAlerts()).toEqual([{ type: "AUTOBUY_BUY_NOT_KNOWN", code: null }]);

    await tickAt(nextRunAt() + 1);
    expect(posts()).toBe(2);
    expect(runs()).toMatchObject([{ status: "buy_not_known" }, { coinbase_order_id: "o-1" }]);
    expect(activeAlerts()).toContainEqual({ type: "AUTOBUY_BUY_NOT_KNOWN", code: null });
  });

  it("while the order was on its way: counts as changed after it", async () => {
    vi.stubGlobal("fetch", ((real: typeof fetch) => async (url: string, init: RequestInit = {}) => {
      if (init.method === "POST") {
        newKey(T0 + 30);
        vi.setSystemTime((T0 + 50) * 1000); // the lost answer is noticed, and the row written, after that
      }
      return real(url, init);
    })(fetch));
    await heldThen(T0 + 30);
    book = [];
    await tickAt(T0 + TICK);
    expect(posts()).toBe(1);
    expect(runs()).toMatchObject([{ status: "buy_not_known" }]);
  });

  it("to a new key of the same account: the order is found and recorded", async () => {
    await heldThen(T0 + 60);
    await tickAt(T0 + TICK);
    expect(posts()).toBe(1);
    expect(runs()).toMatchObject([{ coinbase_order_id: "o-1" }]);
    expect(activeAlerts()).toEqual([]);
  });

  it("and the lookup fails: still held, nothing bought or closed", async () => {
    await heldThen(T0 + 60);
    listBroken = true;
    await tickAt(T0 + TICK);
    expect(posts()).toBe(1);
    expect(runs()).toMatchObject([{ status: "buy_outcome_unknown" }]);
  });

  it("a held catch-up keeps its missed intervals: they aren't offered again", async () => {
    missedIntervals();
    next = { taken: true, answer: "lost" };
    await runCatchUp(db, { intervals: 2, usd: 200 });
    next = { taken: true, answer: "normal" };
    newKey(T0 + 60);
    book = [];
    await tickAt(T0 + TICK);
    expect(runs().filter((r) => r.status === "buy_not_known")).toHaveLength(1);
    expect(await runCatchUp(db, { intervals: 2, usd: 200 })).toMatchObject({ ok: false });
    expect(posts()).toBe(1);
  });
});

describe("a withdrawal whose answer didn't arrive", () => {
  it.each(["empty", "lost", "502"] as const)("%s: recorded as unknown and never sent again", async (answer) => {
    db.prepare("UPDATE autobuy_config SET sweep_day_of_week = 1, next_run_at = ?").run(T0 + 86400);
    db.prepare(
      `INSERT INTO autobuy_runs (scheduled_for, status, filled_btc, filled_usd, filled_at, created_at, updated_at, provider)
       VALUES (1, 'sweep_assigned', 0.001, 400, 2, 2, 2, 'coinbase')`,
    ).run();
    next = { taken: true, answer };
    await tickAt(T0);
    next = { taken: true, answer: "normal" };
    await tickAt(T0 + TICK);
    await tickAt(T0 + 7 * 86400);
    expect(sends).toBe(1);
    expect(db.prepare("SELECT status, error_code FROM autobuy_sweeps").all()).toEqual([{ status: "failed", error_code: "withdraw_outcome_unknown" }]);
    expect(activeAlerts()).toContainEqual({ type: "AUTOBUY_SWEEP_FAILED", code: "withdraw_outcome_unknown" });
  });
});
