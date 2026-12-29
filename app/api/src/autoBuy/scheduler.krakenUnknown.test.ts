// guards: money, integrity
// kraken-unknown-outcome (rulings 2026-12-14, F-A/F-B): a Kraken buy whose
// outcome is unknown is HELD as a run row, and the next tick looks it up FIRST,
// before every gate, so a filled order is always recorded (and swept) with the
// decision it was placed on, and never bought twice.
//
// Driven through the REAL runTick / runCatchUp, exchange.ts, krakenProvider.ts
// and krakenClient.ts. Stubbed: global fetch, as a small simulated Kraken (an
// order book keyed by cl_ord_id and a USD balance), the valuation, Coinbase's
// client, LND.
//
//   U1  G2: a gate on the next tick (funds, tier 0, cap, minimum) no longer
//       hides a filled order; U1e: no false partial
//   U2  G2-row: the recorded row carries the ORIGINAL decision
//   U3  G3: a failed lookup keeps the buy held (no failed_buy), then resolves
//   U4  a catch-up whose outcome is unknown is resolved by the scheduler
//   U5  a reconciled buy resets consecutive_failures
//   F47 a rejected limit: a held buy that filled is still found and recorded;
//       one that never reached Kraken is not placed, and stays held
//   N1–N4 controls: never placed (re-placed under the same id, once), not
//       found + a gate, pause/enable keeps the id
//   Coinbase's side: scheduler.coinbaseUnknown.test.ts
//
// ONE database for the file: krakenNonceSource binds to the first DB it is
// given (see scheduler.kraken.test.ts; P4b control B6).

import fs from "fs";
import path from "path";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.AUTOBUY_ENABLED = "true";
  process.env.AUTOBUY_MAX_SINGLE_BUY_USD = "1000";
  process.env.AUTOBUY_MAX_7D_USD = "2000";
  process.env.AUTOBUY_MAX_30D_USD = "5000";
  process.env.AUTOBUY_FAILURE_PAUSE_THRESHOLD = "3";
});

const stubs = vi.hoisted(() => ({
  getBtcUsd: vi.fn(),
  listAccounts: vi.fn(),
  placeMarketBuy: vi.fn(),
  pollOrder: vi.fn(),
  placeWithdraw: vi.fn(),
  pollWithdraw: vi.fn(),
}));

vi.mock("../price/btcUsdCache", () => ({ getBtcUsd: stubs.getBtcUsd }));
vi.mock("./coinbaseClient", () => ({
  findOrderByClientId: async () => ({ ok: true as const, orderId: null }),
  getPublicProductMinimum: async () => ({ ok: true as const, quoteMinSize: 1 }),
  listAccounts: stubs.listAccounts,
  placeMarketBuy: stubs.placeMarketBuy,
  pollOrder: stubs.pollOrder,
  placeWithdraw: stubs.placeWithdraw,
  pollWithdraw: stubs.pollWithdraw,
}));
vi.mock("./credentials", () => ({ decrypt: () => "kQH5HW/8p1uGOVjbgWA7FunAmGO8lsSUXNsu3eow76sz84Q18fWxnyRzBHCd3pd5nE9qa99HAZtuZuj6F1huXg==" }));
vi.mock("../lightning/lnd", () => ({ createLndChainAddress: vi.fn(async () => ({ address: "bcrt1qstub" })) }));

import { ENV } from "../config/env";
import { clientOrderIdFor, runCatchUp, runTick } from "./scheduler";
import { seedToken, spotForMultiplier, spotRate } from "./__fixtures__/powerLawGates";

const MIGRATIONS = path.join(__dirname, "../db/migrations");
const METHOD_ID = "d4ec4d52-b159-428e-ba64-f45455a978a1";
const ADDRESS_ID = "ABR6SXP-SF6CY-VJMONY";
const NODE_ADDRESS = "bcrt1qnodeaddress";
/** Mon 2030-01-07 12:00:00 UTC. */
const T0 = 1894017600;
const MONDAY = 1;
/** Tier 1 across this file's clock (scheduler.krakenFailures.test.ts). */
const PRICE = 400_000;
/** The held slot: next_run_at when the first buy is attempted. */
const SLOT = T0 - 60;
const SLOT_ID = clientOrderIdFor("scheduled", SLOT);

let db: Database.Database;
type Call = { method: string; path: string; body: string | undefined };
let calls: Call[];
type Handler = (c: Call) => Response;
let overrides: Record<string, Handler>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const ok0 = (result: unknown) => json({ error: [], result });
const param = (c: Call, k: string) => new URLSearchParams(c.body ?? "").get(k);

// ── The simulated Kraken ─────────────────────────────────────────────────────
/** `listedAt`: Kraken lists a new order in ClosedOrders only after a lag (here, from the next tick). */
type Order = { txid: string; clOrdId: string; cost: number; fee: number; volExec: number; listedAt: number };
let book: Order[];
let usd: number;
/**
 * What AddOrder does: `fill` answers; `fill_then_hang` takes the order and the
 * connection drops before the answer (an unknown outcome, the order exists);
 * `hang` drops it before Kraken took it (unknown, no order).
 */
let addOrderMode: "fill" | "fill_then_hang" | "hang";

function addOrder(c: Call): Response {
  if (addOrderMode === "hang") throw new TypeError("fetch failed: socket hang up");
  const cost = Number(param(c, "volume"));
  const fee = Math.round(cost * 0.008 * 100) / 100;
  const order: Order = { txid: `OTX${book.length + 1}AA-AAAAA-AAAAAA`, clOrdId: param(c, "cl_ord_id")!, cost, fee, volExec: cost / PRICE, listedAt: Date.now() + 60_000 };
  book.push(order);
  usd = Math.round((usd - cost - fee) * 100) / 100;
  if (addOrderMode === "fill_then_hang") throw new TypeError("fetch failed: socket hang up");
  return ok0({ descr: { order: "buy" }, txid: [order.txid] });
}

const asKraken = (o: Order) => ({ status: "closed", cl_ord_id: o.clOrdId, vol_exec: o.volExec.toFixed(8), cost: o.cost.toFixed(2), fee: o.fee.toFixed(2), opentm: T0, closetm: T0 + 30 });

const DEFAULTS: Record<string, Handler> = {
  "POST /0/private/BalanceEx": () => ok0({ ZUSD: { balance: usd.toFixed(2), hold_trade: "0" }, XXBT: { balance: "0.01", hold_trade: "0" } }),
  "GET /0/public/AssetPairs": () => ok0({ XXBTZUSD: { altname: "XBTUSD", ordermin: "0.0001", costmin: "0.5" } }),
  "POST /0/private/OpenOrders": () => ok0({ open: {} }),
  "POST /0/private/ClosedOrders": (c) => {
    const id = param(c, "cl_ord_id");
    const hits = book.filter((o) => o.clOrdId === id && Date.now() >= o.listedAt);
    return ok0({ closed: Object.fromEntries(hits.map((o) => [o.txid, asKraken(o)])), count: hits.length });
  },
  "POST /0/private/AddOrder": addOrder,
  "POST /0/private/QueryOrders": (c) => {
    const o = book.find((b) => b.txid === param(c, "txid"));
    return ok0(o ? { [o.txid]: asKraken(o) } : {});
  },
  "GET /funding/v1/methods/withdraw": () => json({ methods: [{ method_id: METHOD_ID, minimum_amount: "0.000218", fees: {} }] }),
  "GET /funding/v1/withdrawals": () => json({ withdrawals: [] }),
};

function buildDb(): Database.Database {
  const d = new Database(":memory:");
  for (const f of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    try { d.exec(fs.readFileSync(path.join(MIGRATIONS, f), "utf8")); } catch (e: any) {
      if (!/duplicate column|already exists/.test(e.message)) throw e;
    }
  }
  return d;
}

async function tickAt(unixSec: number): Promise<void> {
  vi.setSystemTime(unixSec * 1000);
  await runTick(db);
}

const count = (key: string) => calls.filter((c) => `${c.method} ${c.path}` === key).length;
const addOrderIds = () => calls.filter((c) => c.path === "/0/private/AddOrder").map((c) => param(c, "cl_ord_id"));
const runs = () =>
  db.prepare(
    `SELECT id, status, scheduled_for, multiplier, intended_buy_usd, error_code, currency_used, coinbase_order_id,
            filled_btc, decision_price_usd, claimed_by_run_id
       FROM autobuy_runs ORDER BY id`,
  ).all() as any[];
const buys = () => runs().filter((r) => r.status !== "skipped_missed_interval" && r.coinbase_order_id !== "SEEDED");
const alerts = () =>
  (db.prepare(`SELECT type, severity, status, context_json FROM autobuy_alerts ORDER BY id`).all() as any[])
    .map(({ context_json, ...a }) => ({ ...a, context: context_json ? JSON.parse(context_json) : null }));
const active = (type: string) => alerts().filter((a) => a.type === type && a.status === "active");
const config = () => db.prepare(`SELECT enabled, paused_reason, consecutive_failures, next_run_at FROM autobuy_config WHERE id = 1`).get() as any;

/** States a recorded buy can be in once the same tick has polled it. */
const RECORDED = ["buy_placed", "buy_filled", "awaiting_withdraw_hold"];

beforeAll(() => {
  db = buildDb();
});

afterAll(() => {
  db.close();
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  for (const t of ["autobuy_runs", "autobuy_sweeps", "autobuy_alerts", "kraken_credentials", "coinbase_credentials"]) db.prepare(`DELETE FROM ${t}`).run();
  calls = [];
  overrides = {};
  book = [];
  usd = 1000;
  addOrderMode = "fill";
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  for (const s of [stubs.listAccounts, stubs.placeMarketBuy, stubs.pollOrder, stubs.placeWithdraw, stubs.pollWithdraw]) {
    s.mockReset();
    s.mockImplementation(() => { throw new Error("Coinbase client called unexpectedly"); });
  }
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const c: Call = { method: init.method ?? "GET", path: u.pathname, body: init.body === undefined ? undefined : String(init.body) };
    calls.push(c);
    const key = `${c.method} ${c.path}`;
    const h = overrides[key] ?? DEFAULTS[key];
    if (!h) throw new Error(`unrouted ${key}`);
    return h(c);
  }));
  seedToken(db, { scope: "full", expiresAtMs: (T0 + 400 * 86400) * 1000 });
  stubs.getBtcUsd.mockImplementation(() => spotRate(PRICE));
  db.prepare(
    `UPDATE autobuy_config
        SET enabled = 1, provider = 'kraken', base_unit_usd = 100, frequency = 'monthly', consecutive_failures = 0,
            paused_reason = NULL, currency_preference = 'usd_only', withdraw_address = ?, withdraw_address_whitelisted_at = ?,
            sweep_day_of_week = ?, next_run_at = ?
      WHERE id = 1`,
  ).run(NODE_ADDRESS, T0 - 86400, (MONDAY + 3) % 7, SLOT);
  db.prepare(
    `INSERT INTO kraken_credentials (id, api_key, encrypted_secret, nonce, connected_at, withdraw_method_id, withdraw_address_id)
     VALUES (1, 'PUBLIC-KEY', x'00', x'00', 1, ?, ?)`,
  ).run(METHOD_ID, ADDRESS_ID);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Tick 1: Kraken takes the order and the answer is lost. */
async function unknownFilledBuy(): Promise<void> {
  addOrderMode = "fill_then_hang";
  await tickAt(T0);
  addOrderMode = "fill";
  expect(book).toHaveLength(1); // Kraken has the order
  expect(config()).toMatchObject({ next_run_at: SLOT, consecutive_failures: 1 }); // the slot is held
}

function expectReconciled(): any {
  const recorded = buys();
  expect(recorded).toHaveLength(1);
  expect(recorded[0]).toMatchObject({ coinbase_order_id: book[0].txid });
  expect(RECORDED).toContain(recorded[0].status);
  expect(count("POST /0/private/AddOrder")).toBe(1); // bought once
  expect(config().next_run_at).toBeGreaterThan(T0); // the slot was consumed by the order that filled it
  return recorded[0];
}

// ─────────────────────────────────────────────────────────────────────────────
describe("G2: a gate on the next tick no longer hides a filled order", () => {
  it("U1 funds: the first order spent the USD, so the next tick's funds gate would skip; the order is recorded instead (its BTC reaches the sweep)", async () => {
    usd = 120;
    await unknownFilledBuy();
    expect(usd).toBeLessThan(40); // below Kraken's minimum: the funds gate would skip
    await tickAt(T0 + 900);
    expect(runs().filter((r) => r.status === "skipped_insufficient_funds")).toEqual([]);
    const row = expectReconciled();
    expect(row.filled_btc).toBeCloseTo(100 / PRICE, 10); // polled: this BTC is now counted by the sweep
    expect(active("AUTOBUY_INSUFFICIENT_FUNDS")).toEqual([]);
  });

  it("U1b tier 0 on the next tick: recorded, not skipped_zero_multiplier", async () => {
    await unknownFilledBuy();
    stubs.getBtcUsd.mockImplementation(() => spotRate(spotForMultiplier(0, (T0 + 900) * 1000)));
    await tickAt(T0 + 900);
    expect(runs().filter((r) => r.status === "skipped_zero_multiplier")).toEqual([]);
    expectReconciled();
  });

  it("U1c a rolling-cap hit on the next tick: recorded, not skipped_cap_hit", async () => {
    await unknownFilledBuy();
    db.prepare(
      `INSERT INTO autobuy_runs (scheduled_for, status, filled_btc, filled_usd, filled_at, coinbase_order_id, created_at, updated_at, provider)
       VALUES (?, 'awaiting_withdraw_hold', 0.001, 1950, ?, 'SEEDED', ?, ?, 'kraken')`,
    ).run(T0 - 86400, T0 - 86400, T0 - 86400, T0 - 86400);
    await tickAt(T0 + 900);
    expect(runs().filter((r) => r.status === "skipped_cap_hit")).toEqual([]);
    expectReconciled();
  });

  it("U1d a raised minimum on the next tick: recorded, not skipped_below_minimum", async () => {
    await unknownFilledBuy();
    overrides["GET /0/public/AssetPairs"] = () => ok0({ XXBTZUSD: { altname: "XBTUSD", ordermin: "0.0001", costmin: "500" } });
    await tickAt(T0 + 900);
    expect(runs().filter((r) => r.status === "skipped_below_minimum")).toEqual([]);
    expectReconciled();
  });

  it("U1e what is left funds only a partial: no false partial is recorded or alerted", async () => {
    usd = 160;
    await unknownFilledBuy();
    await tickAt(T0 + 900);
    const row = expectReconciled();
    expect(row.error_code).toBeNull();
    expect(alerts().filter((a) => a.type === "AUTOBUY_PARTIAL_BUY")).toEqual([]);
  });
});

describe("G2-row: the row records the order that was placed", () => {
  it("U2 the tier changed between ticks: multiplier, amount, decision price and slot are the first tick's", async () => {
    await unknownFilledBuy();
    stubs.getBtcUsd.mockImplementation(() => spotRate(spotForMultiplier(2, (T0 + 900) * 1000)));
    await tickAt(T0 + 900);
    const row = expectReconciled();
    expect(row).toMatchObject({ multiplier: 1, intended_buy_usd: 100, decision_price_usd: PRICE, currency_used: "USD", scheduled_for: SLOT });
  });
});

describe("G3: a failed lookup keeps the buy held", () => {
  it("U3 the next tick's lookup fails (a transient 502): no failed_buy, the slot stays held, a failure counts; the tick after records it, once", async () => {
    await unknownFilledBuy();
    // One failed lookup, then Kraken answers again: a failed lookup must hold
    // the buy for the next tick, not be read as "not found" and passed on.
    let failures = 1;
    overrides["POST /0/private/OpenOrders"] = () => (failures-- > 0 ? json({ error: ["EService:Unavailable"] }, 502) : ok0({ open: {} }));
    await tickAt(T0 + 900);
    expect(buys().map((r) => r.status)).toEqual(["buy_outcome_unknown"]);
    expect(runs().filter((r) => r.status === "failed_buy")).toEqual([]);
    expect(config()).toMatchObject({ next_run_at: SLOT, consecutive_failures: 2 });
    expect(count("POST /0/private/AddOrder")).toBe(1);

    delete overrides["POST /0/private/OpenOrders"];
    await tickAt(T0 + 1800);
    expectReconciled();
  });
});

describe("catch-up", () => {
  it("U4 a catch-up whose outcome is unknown is recorded by the next tick, with its claims, and bought once", async () => {
    db.prepare(`UPDATE autobuy_config SET next_run_at = ? WHERE id = 1`).run(T0 + 30 * 86400); // nothing scheduled is due
    for (const slot of [T0 - 60 * 86400, T0 - 30 * 86400]) {
      db.prepare(
        `INSERT INTO autobuy_runs (scheduled_for, base_unit_usd, intended_buy_usd, status, error_code, created_at, updated_at, provider)
         VALUES (?, 100, 100, 'skipped_missed_interval', 'clamped_past_interval', ?, ?, 'kraken')`,
      ).run(slot, slot, slot);
    }
    addOrderMode = "fill_then_hang";
    vi.setSystemTime(T0 * 1000);
    const r = await runCatchUp(db, { intervals: 2, usd: 200 });
    addOrderMode = "fill";
    expect(r).toMatchObject({ ok: false, code: "order_outcome_unknown" });
    expect(book).toHaveLength(1);
    expect(book[0].clOrdId).toBe(clientOrderIdFor("catchup", T0 - 60 * 86400));

    await tickAt(T0 + 900);
    const recorded = buys();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ coinbase_order_id: book[0].txid, intended_buy_usd: 200 });
    expect(RECORDED).toContain(recorded[0].status);
    const missed = runs().filter((r) => r.status === "skipped_missed_interval");
    expect(missed.map((m) => m.claimed_by_run_id)).toEqual([recorded[0].id, recorded[0].id]);
    expect(count("POST /0/private/AddOrder")).toBe(1);
  });
});

describe("the failure counter", () => {
  it("U5 a reconciled buy resets consecutive_failures", async () => {
    await unknownFilledBuy();
    await tickAt(T0 + 900);
    expectReconciled();
    expect(config().consecutive_failures).toBe(0);
  });
});

describe("F47: a rejected limit pauses Auto-Buy without stranding a held buy", () => {
  const threshold = ENV.autoBuyFailurePauseThreshold;
  afterEach(() => { ENV.autoBuyFailurePauseThreshold = threshold; });
  const PAUSED = { enabled: 0, paused_reason: "invalid_limit:AUTOBUY_FAILURE_PAUSE_THRESHOLD" };

  it("the order filled: a failed lookup does not end the lookups; the next tick records it, bought once", async () => {
    await unknownFilledBuy();
    ENV.autoBuyFailurePauseThreshold = null;
    overrides["POST /0/private/OpenOrders"] = () => json({ error: ["EService:Unavailable"] }, 502);
    await tickAt(T0 + 900);
    expect(config()).toMatchObject(PAUSED);
    delete overrides["POST /0/private/OpenOrders"];
    await tickAt(T0 + 1800);
    expectReconciled();
    expect(config()).toMatchObject(PAUSED);
  });

  it("the order never reached Kraken: it is not placed, and is placed once the limit is valid and Auto-Buy is on again", async () => {
    addOrderMode = "hang";
    await tickAt(T0);
    addOrderMode = "fill";
    ENV.autoBuyFailurePauseThreshold = null;
    await tickAt(T0 + 900);
    expect(book).toEqual([]);
    expect(buys().map((r) => r.status)).toEqual(["buy_outcome_unknown"]);
    ENV.autoBuyFailurePauseThreshold = threshold;
    db.prepare(`UPDATE autobuy_config SET enabled = 1, paused_reason = NULL WHERE id = 1`).run();
    await tickAt(T0 + 1800);
    expect(book).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("the key is changed while a buy is held (Ethan, 2026-12-28)", () => {
  const heldThenNewKey = async () => {
    addOrderMode = "fill_then_hang";
    await tickAt(T0);
    addOrderMode = "fill";
    db.prepare("UPDATE kraken_credentials SET connected_at = ?").run(T0 + 60);
  };

  it("another account, without the order: not bought again, and the member is told to look at the old one", async () => {
    await heldThenNewKey();
    book = [];
    await tickAt(T0 + 900);
    expect(addOrderIds()).toEqual([SLOT_ID]);
    expect(buys()).toMatchObject([{ status: "buy_not_known", coinbase_order_id: null }]);
    expect(active("AUTOBUY_BUY_NOT_KNOWN")).toMatchObject([{ context: { provider: "kraken" } }]);
  });

  it("a new key of the same account: the order is found and recorded", async () => {
    await heldThenNewKey();
    await tickAt(T0 + 900);
    expect(addOrderIds()).toEqual([SLOT_ID]);
    expect(RECORDED).toContain(buys()[0].status);
  });
});

describe("controls", () => {
  it("N1 the order never reached Kraken: the next tick re-places it under the SAME id at the original amount, once", async () => {
    addOrderMode = "hang";
    await tickAt(T0);
    expect(book).toEqual([]);
    addOrderMode = "fill";
    stubs.getBtcUsd.mockImplementation(() => spotRate(spotForMultiplier(2, (T0 + 900) * 1000))); // a new tier must not resize it
    await tickAt(T0 + 900);
    expect(addOrderIds()).toEqual([SLOT_ID, SLOT_ID]);
    expect(calls.filter((c) => c.path === "/0/private/AddOrder").map((c) => param(c, "volume"))).toEqual(["100.00", "100.00"]);
    expect(book).toHaveLength(1);
    expect(buys()).toHaveLength(1);
    expect(buys()[0]).toMatchObject({ coinbase_order_id: book[0].txid, multiplier: 1, intended_buy_usd: 100 });
  });

  it("N2 not found and no longer entitled: nothing is re-placed, the buy is skipped as not entitled, and the slot advances", async () => {
    addOrderMode = "hang";
    await tickAt(T0);
    addOrderMode = "fill";
    seedToken(db, { scope: "payment", expiresAtMs: (T0 + 86400) * 1000 }); // lapsed; an absent token only waits
    await tickAt(T0 + 900);
    expect(count("POST /0/private/AddOrder")).toBe(1);
    expect(buys().map((r) => r.status)).toEqual(["skipped_not_entitled"]);
    expect(config().next_run_at).toBeGreaterThan(T0);
  });

  it("N3 not found and the rolling cap is now hit: nothing is re-placed, skipped_cap_hit, the slot advances", async () => {
    addOrderMode = "hang";
    await tickAt(T0);
    addOrderMode = "fill";
    db.prepare(
      `INSERT INTO autobuy_runs (scheduled_for, status, filled_btc, filled_usd, filled_at, coinbase_order_id, created_at, updated_at, provider)
       VALUES (?, 'awaiting_withdraw_hold', 0.001, 1950, ?, 'SEEDED', ?, ?, 'kraken')`,
    ).run(T0 - 86400, T0 - 86400, T0 - 86400, T0 - 86400);
    await tickAt(T0 + 900);
    expect(count("POST /0/private/AddOrder")).toBe(1);
    expect(buys().map((r) => r.status)).toEqual(["skipped_cap_hit"]);
    expect(config().next_run_at).toBeGreaterThan(T0);
  });

  it("N4 pause then enable while held: the held id survives and the order is recorded", async () => {
    await unknownFilledBuy();
    db.prepare(`UPDATE autobuy_config SET enabled = 0, paused_reason = 'user_paused' WHERE id = 1`).run();
    await tickAt(T0 + 900);
    expect(buys().filter((r) => RECORDED.includes(r.status))).toEqual([]);
    db.prepare(`UPDATE autobuy_config SET enabled = 1, paused_reason = NULL, consecutive_failures = 0 WHERE id = 1`).run();
    await tickAt(T0 + 1800);
    expectReconciled();
  });
});
