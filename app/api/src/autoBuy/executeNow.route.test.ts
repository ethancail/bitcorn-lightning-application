// guards: money, trust
// kraken-unknown-outcome (rulings 2026-12-14, F-C): POST /api/autobuy/execute-now
// is refused (409) while a buy's outcome is unknown, while Auto-Buy is not
// enabled, and while a tick is already running, and in each case it leaves the
// schedule cursor alone. Before this, it moved next_run_at to now, which keys a
// NEW Kraken client order id, so the held order was never looked up and a
// second one was placed (G1).
//
// Driven through the real handleRequest against a temp-dir DB built by the
// migration runner (catchup.route.test.ts's harness), with Kraken stubbed at
// global fetch as scheduler.krakenUnknown.test.ts's simulated exchange.
//
// POST /api/autobuy/catch-up is refused the same way (409 buy_outcome_unknown)
// while a buy is held (Ethan, 2026-12-14): a catch-up placed then is a second
// order beside one whose outcome is unknown.

import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";
import type http from "http";
import type Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP_DB = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-execute-now-"));

vi.hoisted(() => {
  process.env.AUTOBUY_ENABLED = "true";
  process.env.AUTOBUY_MAX_SINGLE_BUY_USD = "1000";
  process.env.AUTOBUY_MAX_7D_USD = "2000";
  process.env.AUTOBUY_MAX_30D_USD = "5000";
  process.env.AUTOBUY_FAILURE_PAUSE_THRESHOLD = "3";
});
process.env.DB_DIR = TMP_DB;

const stubs = vi.hoisted(() => ({ getBtcUsd: vi.fn() }));
vi.mock("../price/btcUsdCache", () => ({ getBtcUsd: stubs.getBtcUsd }));
vi.mock("./coinbaseClient", () => ({
  findOrderByClientId: async () => ({ ok: true as const, orderId: null }),
  getPublicProductMinimum: vi.fn(), listAccounts: vi.fn(), placeMarketBuy: vi.fn(), pollOrder: vi.fn(), placeWithdraw: vi.fn(), pollWithdraw: vi.fn(),
}));
vi.mock("./credentials", () => ({
  decrypt: () => "kQH5HW/8p1uGOVjbgWA7FunAmGO8lsSUXNsu3eow76sz84Q18fWxnyRzBHCd3pd5nE9qa99HAZtuZuj6F1huXg==",
  encrypt: (s: string) => ({ ciphertext: Buffer.from(s), nonce: Buffer.from("n") }),
}));
vi.mock("../lightning/lnd", async (orig) => ({ ...(await orig<typeof import("../lightning/lnd")>()), createLndChainAddress: vi.fn(async () => ({ address: "bcrt1qstub" })) }));

import crypto from "crypto";
import { CONFIRMATION_HEADER } from "../utils/action-confirmation";
import { seedToken, spotRate } from "./__fixtures__/powerLawGates";

let handleRequest: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
let runTick: (db: Database.Database) => Promise<void>;
let clientOrderIdFor: typeof import("./scheduler").clientOrderIdFor;
let db: Database.Database;

const PRICE = 400_000;
/** Mon 2030-01-07 12:00:00 UTC. */
const T0 = 1894017600;
const SLOT = T0 - 60;

function call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as any).method = method;
  (req as any).url = url;
  (req as any).headers = { "content-type": "application/json", ...headers };
  (req as any).socket = { remoteAddress: "127.0.0.1" };
  return new Promise((resolve) => {
    let status = 0;
    let chunks = "";
    const res = {
      setHeader() {}, getHeader() {},
      writeHead(s: number) { status = s; return res; },
      write(c: any) { if (c) chunks += c.toString(); return true; },
      end(c?: any) { if (c) chunks += c.toString(); resolve({ status, body: chunks ? JSON.parse(chunks) : null }); },
    } as unknown as http.ServerResponse;
    void handleRequest(req, res);
    setImmediate(() => { (req as unknown as PassThrough).end(body === undefined ? "" : JSON.stringify(body)); });
  });
}

// ── A small simulated Kraken (see scheduler.krakenUnknown.test.ts) ──────────
type Call = { method: string; path: string; body: string | undefined };
let calls: Call[];
type Order = { txid: string; clOrdId: string; cost: number; listedAt: number };
let book: Order[];
let addOrderMode: "fill" | "fill_then_hang";
/** When set, BalanceEx waits for it: a tick that is still running. */
let balanceGate: Promise<void> | null;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const ok0 = (result: unknown) => json({ error: [], result });
const param = (c: Call, k: string) => new URLSearchParams(c.body ?? "").get(k);
const asKraken = (o: Order) => ({ status: "closed", cl_ord_id: o.clOrdId, vol_exec: (o.cost / PRICE).toFixed(8), cost: o.cost.toFixed(2), fee: "0.80", opentm: T0, closetm: T0 + 30 });

async function kraken(c: Call): Promise<Response> {
  switch (`${c.method} ${c.path}`) {
    case "POST /0/private/BalanceEx":
      if (balanceGate) await balanceGate;
      return ok0({ ZUSD: { balance: "1000", hold_trade: "0" }, XXBT: { balance: "0.01", hold_trade: "0" } });
    case "GET /0/public/AssetPairs": return ok0({ XXBTZUSD: { altname: "XBTUSD", ordermin: "0.0001", costmin: "0.5" } });
    case "POST /0/private/OpenOrders": return ok0({ open: {} });
    case "POST /0/private/ClosedOrders": {
      const hits = book.filter((o) => o.clOrdId === param(c, "cl_ord_id") && Date.now() >= o.listedAt);
      return ok0({ closed: Object.fromEntries(hits.map((o) => [o.txid, asKraken(o)])), count: hits.length });
    }
    case "POST /0/private/AddOrder": {
      const o: Order = { txid: `OTX${book.length + 1}AA-AAAAA-AAAAAA`, clOrdId: param(c, "cl_ord_id")!, cost: Number(param(c, "volume")), listedAt: Date.now() + 60_000 };
      book.push(o);
      if (addOrderMode === "fill_then_hang") throw new TypeError("fetch failed: socket hang up");
      return ok0({ descr: { order: "buy" }, txid: [o.txid] });
    }
    case "POST /0/private/QueryOrders": {
      const o = book.find((b) => b.txid === param(c, "txid"));
      return ok0(o ? { [o.txid]: asKraken(o) } : {});
    }
    case "GET /funding/v1/methods/withdraw": return json({ methods: [] });
    default: throw new Error(`unrouted ${c.method} ${c.path}`);
  }
}

const addOrders = () => calls.filter((c) => c.path === "/0/private/AddOrder").length;
/** Execute Now as the page sends it: for the scheduled buy it shows. */
const execute = (expected: number | null = nextRunAt()) => call("POST", "/api/autobuy/execute-now", { expected_next_run_at: expected });
const nextRunAt = () => (db.prepare(`SELECT next_run_at FROM autobuy_config WHERE id = 1`).get() as { next_run_at: number }).next_run_at;

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  ({ handleRequest } = await import("../index"));
  ({ runTick, clientOrderIdFor } = await import("./scheduler"));
  ({ db } = await import("../db"));
  const { runMigrations } = await import("../db/migrate");
  runMigrations();
  db.prepare(
    `INSERT OR REPLACE INTO lnd_node_info (id, pubkey, alias, network, updated_at, node_role) VALUES (1, 'pk', 'test', 'regtest', 1, 'member')`,
  ).run();
});

afterAll(() => {
  vi.restoreAllMocks();
  fs.rmSync(TMP_DB, { recursive: true, force: true });
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0 * 1000);
  for (const t of ["autobuy_runs", "autobuy_sweeps", "autobuy_alerts", "kraken_credentials", "coinbase_credentials"]) db.prepare(`DELETE FROM ${t}`).run();
  calls = [];
  book = [];
  addOrderMode = "fill";
  balanceGate = null;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const c: Call = { method: init.method ?? "GET", path: u.pathname, body: init.body === undefined ? undefined : String(init.body) };
    calls.push(c);
    return kraken(c);
  }));
  seedToken(db, { scope: "full", expiresAtMs: (T0 + 400 * 86400) * 1000 });
  stubs.getBtcUsd.mockImplementation(() => spotRate(PRICE));
  db.prepare(
    `UPDATE autobuy_config
        SET enabled = 1, provider = 'kraken', base_unit_usd = 100, frequency = 'monthly', consecutive_failures = 0,
            paused_reason = NULL, currency_preference = 'usd_only', withdraw_address = 'bcrt1qnode', withdraw_address_whitelisted_at = ?,
            sweep_day_of_week = 4, next_run_at = ?
      WHERE id = 1`,
  ).run(T0 - 86400, SLOT);
  db.prepare(
    `INSERT INTO kraken_credentials (id, api_key, encrypted_secret, nonce, connected_at, withdraw_method_id, withdraw_address_id)
     VALUES (1, 'PUBLIC-KEY', x'00', x'00', 1, 'd4ec4d52-b159-428e-ba64-f45455a978a1', 'ABR6SXP-SF6CY-VJMONY')`,
  ).run();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("POST /api/autobuy/execute-now", () => {
  it("X1 G1: while a buy's outcome is unknown it is refused (409) and places no second order; the held slot is kept", async () => {
    addOrderMode = "fill_then_hang";
    await runTick(db); // Kraken took the order; the answer was lost
    addOrderMode = "fill";
    expect(book).toHaveLength(1);
    expect(nextRunAt()).toBe(SLOT);

    vi.setSystemTime((T0 + 30) * 1000);
    const r = await execute();
    expect(r).toEqual({ status: 409, body: { error: "buy_outcome_unknown" } });
    expect(addOrders()).toBe(1);
    expect(book).toHaveLength(1);
    expect(nextRunAt()).toBe(SLOT);
  });

  it("X2 while Auto-Buy is not enabled it is refused (409) and the cursor is not moved", async () => {
    db.prepare(`UPDATE autobuy_config SET enabled = 0, paused_reason = 'consecutive_failures', next_run_at = ? WHERE id = 1`).run(T0 + 86400);
    const r = await execute();
    expect(r).toEqual({ status: 409, body: { error: "not_enabled" } });
    expect(nextRunAt()).toBe(T0 + 86400);
  });

  it("X3 while a tick is running it is refused (409) and the cursor is not moved", async () => {
    db.prepare(`UPDATE autobuy_config SET next_run_at = ? WHERE id = 1`).run(T0 + 86400); // that tick buys nothing
    let release!: () => void;
    balanceGate = new Promise<void>((r) => { release = r; });
    const tick = runTick(db);
    await vi.waitFor(() => expect(calls.some((c) => c.path === "/0/private/BalanceEx")).toBe(true));
    const r = await execute();
    release();
    await tick;
    expect(r).toEqual({ status: 409, body: { error: "tick_in_flight" } });
    expect(nextRunAt()).toBe(T0 + 86400);
    expect(addOrders()).toBe(0);
  });

  it("X4 control: enabled, nothing held, no tick running: it buys now, once", async () => {
    db.prepare(`UPDATE autobuy_config SET next_run_at = ? WHERE id = 1`).run(T0 + 86400);
    const r = await execute();
    expect(r).toEqual({ status: 200, body: { ok: true } });
    expect(addOrders()).toBe(1);
    expect(nextRunAt()).toBeGreaterThan(T0);
  });

  // Bug hunt 3, finding 3: the answer to the first press never reached the page.
  it("X5 pressed again for the same scheduled buy: refused (409), one order", async () => {
    const shown = T0 + 86400;
    db.prepare(`UPDATE autobuy_config SET next_run_at = ? WHERE id = 1`).run(shown);
    await execute(shown);
    vi.setSystemTime((T0 + 30) * 1000);
    const after = nextRunAt();
    expect(await execute(shown)).toEqual({ status: 409, body: { error: "schedule_moved" } });
    expect(addOrders()).toBe(1);
    expect(nextRunAt()).toBe(after);
  });

  it("X6 a press that doesn't say which buy it is for is refused (400): a page from before the update", async () => {
    expect(await call("POST", "/api/autobuy/execute-now")).toMatchObject({ status: 400, body: { error: "scheduled_buy_required" } });
    expect(addOrders()).toBe(0);
  });

  it("X7 a buy that is already due keeps its slot, so an order the app stopped in the middle of is found, not placed again", async () => {
    book.push({ txid: "OTX1AA-AAAAA-AAAAAA", clOrdId: clientOrderIdFor("scheduled", SLOT), cost: 100, listedAt: 0 });
    await execute(SLOT);
    expect(addOrders()).toBe(0);
    expect(book).toHaveLength(1);
  });

  it("X8 the status says while a tick is running, so the page can wait for its end", async () => {
    let release!: () => void;
    balanceGate = new Promise<void>((r) => { release = r; });
    const tick = runTick(db);
    expect((await call("GET", "/api/autobuy/status")).body.config.tick_in_flight).toBe(true);
    release();
    await tick;
    expect((await call("GET", "/api/autobuy/status")).body.config.tick_in_flight).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
const sha = (v: string) => crypto.createHash("sha256").update(v, "utf8").digest("hex");
/** POST the catch-up with a CORRECT confirmation for the figures sent (catchup.route.test.ts). */
const catchUp = (intervals: number, usd: number) =>
  call("POST", "/api/autobuy/catch-up", { expected_intervals: intervals, expected_usd: usd }, {
    [CONFIRMATION_HEADER]: sha(`expected_intervals=${intervals}&expected_usd=${usd}`),
  });
/** Two passed-over monthly slots, unclaimed: a $200 catch-up at tier 1. */
function seedMissed(): void {
  for (const slot of [T0 - 60 * 86400, T0 - 30 * 86400]) {
    db.prepare(
      `INSERT INTO autobuy_runs (scheduled_for, base_unit_usd, intended_buy_usd, status, error_code, created_at, updated_at, provider)
       VALUES (?, 100, 100, 'skipped_missed_interval', 'clamped_past_interval', ?, ?, 'kraken')`,
    ).run(slot, slot, slot);
  }
}
const unclaimed = () => (db.prepare(`SELECT COUNT(*) AS n FROM autobuy_runs WHERE status = 'skipped_missed_interval' AND claimed_by_run_id IS NULL`).get() as { n: number }).n;

describe("POST /api/autobuy/catch-up while a buy is held", () => {
  it("C1 while a buy's outcome is unknown it is refused (409 buy_outcome_unknown): no second order, nothing claimed", async () => {
    addOrderMode = "fill_then_hang";
    await runTick(db); // the scheduled buy's answer was lost: it is held
    addOrderMode = "fill";
    expect(book).toHaveLength(1);
    seedMissed();

    vi.setSystemTime((T0 + 30) * 1000);
    const r = await catchUp(2, 200);
    expect({ status: r.status, error: r.body?.error }).toEqual({ status: 409, error: "buy_outcome_unknown" });
    expect(addOrders()).toBe(1);
    expect(unclaimed()).toBe(2);
  });

  it("C2 control: with no held buy the catch-up is placed, once, and claims its intervals", async () => {
    db.prepare(`UPDATE autobuy_config SET next_run_at = ? WHERE id = 1`).run(T0 + 30 * 86400);
    seedMissed();
    const r = await catchUp(2, 200);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, intervals: 2, usd: 200 });
    expect(addOrders()).toBe(1);
    expect(unclaimed()).toBe(0);
  });
});
