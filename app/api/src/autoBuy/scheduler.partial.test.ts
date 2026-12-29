// guards: money, protocol
// powerlaw-dca R32 follow-up: the funds step of the SCHEDULED path on both
// providers — a full buy, a partial, a skip — driven through the real runTick,
// exchange.ts and both adapters. Coinbase's client is mocked at its boundary;
// Kraken runs through krakenClient.ts against a stubbed global fetch. Execute-now
// is the same function (index.ts sets the cursor and calls runTick); its route
// case is in catchup.route.test.ts.
//
// Rulings: R32, R34–R40, R45, R47, R48, R50, R51 (bitcorn-research
// decisions/2026-12-04-powerlaw-dca-r32-follow-up-rulings-r34-to-r46.md).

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
  cbMinimum: vi.fn(),
  listAccounts: vi.fn(),
  placeMarketBuy: vi.fn(),
  pollOrder: vi.fn(),
  placeWithdraw: vi.fn(),
  pollWithdraw: vi.fn(),
}));

vi.mock("../price/btcUsdCache", () => ({ getBtcUsd: stubs.getBtcUsd }));
vi.mock("./coinbaseClient", () => ({
  findOrderByClientId: async () => ({ ok: true as const, orderId: null }),
  getPublicProductMinimum: stubs.cbMinimum,
  listAccounts: stubs.listAccounts,
  placeMarketBuy: stubs.placeMarketBuy,
  pollOrder: stubs.pollOrder,
  placeWithdraw: stubs.placeWithdraw,
  pollWithdraw: stubs.pollWithdraw,
}));
vi.mock("./credentials", () => ({ decrypt: () => "kQH5HW/8p1uGOVjbgWA7FunAmGO8lsSUXNsu3eow76sz84Q18fWxnyRzBHCd3pd5nE9qa99HAZtuZuj6F1huXg==" }));
vi.mock("../lightning/lnd", () => ({ createLndChainAddress: vi.fn(async () => ({ address: "bcrt1qstub" })) }));

import { runCatchUp, runTick } from "./scheduler";
import { raiseAlert } from "./alertStore";
import { seedToken, spotForMultiplier, spotRate } from "./__fixtures__/powerLawGates";

const MIGRATIONS = path.join(__dirname, "../db/migrations");
const TXID = "OU22CG-KLAF2-FWUDD7";
/** Mon 2030-01-07 12:00:00 UTC. */
const T0 = 1894017600;

let db: Database.Database;
let kr: { usd: string; usdc: string; pairs: "ok" | "fail"; costmin: string; filled: boolean; addOrder: "ok" | "below_minimum" };
let krCalls: Array<{ path: string; body: string | undefined }>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const ok0 = (result: unknown) => json({ error: [], result });

function krakenFetch(url: string, init: RequestInit = {}): Response {
  const u = new URL(url);
  const key = `${init.method ?? "GET"} ${u.pathname}`;
  krCalls.push({ path: key, body: init.body === undefined ? undefined : String(init.body) });
  switch (key) {
    case "POST /0/private/BalanceEx":
      return ok0({ ZUSD: { balance: kr.usd, hold_trade: "0" }, USDC: { balance: kr.usdc, hold_trade: "0" }, XXBT: { balance: "0", hold_trade: "0" } });
    case "GET /0/public/AssetPairs":
      return kr.pairs === "fail" ? json({}, 503) : ok0({ XXBTZUSD: { altname: "XBTUSD", ordermin: "0", costmin: kr.costmin } });
    case "POST /0/private/OpenOrders": return ok0({ open: {} });
    case "POST /0/private/ClosedOrders": return ok0({ closed: {}, count: 0 });
    case "POST /0/private/AddOrder":
      return kr.addOrder === "below_minimum"
        ? json({ error: ["EOrder:Cost minimum not met"], result: {} })
        : ok0({ descr: { order: "buy" }, txid: [TXID] });
    case "POST /0/private/QueryOrders":
      return ok0({ [TXID]: kr.filled
        ? { status: "closed", vol_exec: "0.0005", cost: "49.60", fee: "0.39", opentm: T0, closetm: T0 + 30 }
        : { status: "open", vol_exec: "0", cost: "0", fee: "0", opentm: T0 } });
    default:
      throw new Error(`unrouted ${key}`);
  }
}

const krAddOrders = () => krCalls.filter((c) => c.path === "POST /0/private/AddOrder").map((c) => new URLSearchParams(c.body));
const runs = () => db.prepare(`SELECT * FROM autobuy_runs ORDER BY id`).all() as any[];
const alertsOf = (type: string) => db.prepare(`SELECT * FROM autobuy_alerts WHERE type = ? ORDER BY id`).all(type) as any[];
const active = (type: string) => alertsOf(type).filter((a) => a.status === "active");
const ctx = (a: any) => JSON.parse(a.context_json);

function cbBalances(usd: number, usdc = 0): void {
  stubs.listAccounts.mockResolvedValue({
    ok: true,
    data: { accounts: [
      { uuid: "u-usd", currency: "USD", available_balance: { value: String(usd), currency: "USD" } },
      { uuid: "u-usdc", currency: "USDC", available_balance: { value: String(usdc), currency: "USDC" } },
    ] },
  });
}

/** A due buy on `provider` at base 100 and the 1x tier, so base × tier = $100. */
function setup(provider: "coinbase" | "kraken", preference = "usd_only"): void {
  db.prepare(
    `UPDATE autobuy_config
        SET enabled = 1, provider = ?, base_unit_usd = 100, frequency = 'weekly', currency_preference = ?,
            withdraw_address = 'bcrt1qnode', withdraw_address_whitelisted_at = ?, next_run_at = ?,
            consecutive_failures = 0, paused_reason = NULL
      WHERE id = 1`,
  ).run(provider, preference, T0 - 86400, T0 - 60);
}

async function tick(): Promise<void> {
  await runTick(db);
}

/** Make the next tick due again, keeping everything else. */
function dueAgain(): void {
  db.prepare(`UPDATE autobuy_config SET next_run_at = ? WHERE id = 1`).run(Math.floor(Date.now() / 1000) - 60);
}

function seedFilledSpend(usd: number): void {
  const now = Math.floor(Date.now() / 1000);
  db.prepare(
    `INSERT INTO autobuy_runs (scheduled_for, base_unit_usd, intended_buy_usd, status, filled_usd, filled_btc, filled_at, created_at, updated_at, provider)
     VALUES (?, 100, ?, 'buy_filled', ?, 0.01, ?, ?, ?, 'coinbase')`,
  ).run(now - 86400, usd, usd, now - 86400, now, now);
}

// One database for the file: the Kraken nonce source binds to the first database
// it is given (scheduler.kraken.test.ts explains); rows are reset per case.
beforeAll(() => {
  db = new Database(":memory:");
  for (const f of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    try { db.exec(fs.readFileSync(path.join(MIGRATIONS, f), "utf8")); } catch (e: any) {
      if (!/duplicate column|already exists/.test(e.message)) throw e;
    }
  }
  db.prepare(
    `INSERT INTO kraken_credentials (id, api_key, encrypted_secret, nonce, connected_at, withdraw_method_id, withdraw_address_id)
     VALUES (1, 'PUBLIC-KEY', x'00', x'00', ?, 'd4ec4d52-b159-428e-ba64-f45455a978a1', 'ABR6SXP-SF6CY-VJMONY')`,
  ).run(T0 - 86400);
  db.prepare(
    `INSERT INTO coinbase_credentials (id, key_name, encrypted_private_key, nonce, connected_at) VALUES (1, 'stub-key', x'00', x'00', ?)`,
  ).run(T0 - 86400);
});

afterAll(() => db.close());

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0 * 1000);
  for (const t of ["autobuy_runs", "autobuy_sweeps", "autobuy_alerts", "autobuy_balance_snapshot"]) db.prepare(`DELETE FROM ${t}`).run();
  seedToken(db, { scope: "full", expiresAtMs: (T0 + 400 * 86400) * 1000 });
  stubs.getBtcUsd.mockImplementation(() => spotRate(spotForMultiplier(1, Date.now())));
  stubs.cbMinimum.mockResolvedValue({ ok: true, quoteMinSize: 1 });
  cbBalances(10_000);
  stubs.placeMarketBuy.mockResolvedValue({ ok: true, order_id: "cb-order-1" });
  stubs.pollOrder.mockResolvedValue({ ok: true, order: { order_id: "cb-order-1", status: "OPEN", filled_size: "0", filled_value: "0" } });
  kr = { usd: "1000", usdc: "0", pairs: "ok", costmin: "10", filled: false, addOrder: "ok" };
  krCalls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => krakenFetch(url, init)));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("a full buy: base × tier, never more (R45)", () => {
  it("F1 Coinbase: $10,000 available → one $100 order; no partial reason, no partial alert", async () => {
    setup("coinbase");
    await tick();
    expect(stubs.placeMarketBuy).toHaveBeenCalledTimes(1);
    expect(stubs.placeMarketBuy.mock.calls[0].slice(1, 3)).toEqual([100, "USD"]);
    expect(runs()).toMatchObject([{ status: "buy_placed", intended_buy_usd: 100, error_code: null, currency_used: "USD" }]);
    expect(alertsOf("AUTOBUY_PARTIAL_BUY")).toEqual([]);
  });

  it("F2 Kraken: $1,000 USD → AddOrder for 100.00, a buy", async () => {
    setup("kraken");
    await tick();
    const [add] = krAddOrders();
    expect(add.get("volume")).toBe("100.00");
    expect(add.get("type")).toBe("buy");
    expect(runs()).toMatchObject([{ status: "buy_placed", intended_buy_usd: 100, error_code: null }]);
  });
});

describe("a partial above the minimum (R32, R35, R40, R45)", () => {
  it("P1 Coinbase: $50 USD → an order for floor(50 ÷ 1.012) = $49.40; intended stays $100; one alert: bought, of, short", async () => {
    setup("coinbase");
    cbBalances(50);
    await tick();
    expect(stubs.placeMarketBuy).toHaveBeenCalledTimes(1);
    expect(stubs.placeMarketBuy.mock.calls[0].slice(1, 3)).toEqual([49.4, "USD"]);
    expect(runs()).toMatchObject([{ status: "buy_placed", intended_buy_usd: 100, error_code: "partial_funds:ordered=49.40", multiplier: 1 }]);
    const [a] = alertsOf("AUTOBUY_PARTIAL_BUY");
    expect(a).toMatchObject({ status: "active", severity: "warning", consecutive_count: 1, latest_run_id: runs()[0].id });
    expect(ctx(a)).toEqual({ intended_buy_usd: 100, ordered_usd: 49.4, short_usd: 50.6, available_usd: 50, currency: "USD", multiplier: 1 });
    expect(alertsOf("AUTOBUY_INSUFFICIENT_FUNDS")).toEqual([]);
  });

  it("P2 Kraken: $50 USD → AddOrder for 49.60 (fee room 0.80%), a buy; the alert carries the provider", async () => {
    setup("kraken");
    kr.usd = "50";
    await tick();
    const adds = krAddOrders();
    expect(adds).toHaveLength(1);
    expect(adds[0].get("volume")).toBe("49.60");
    expect(adds[0].get("type")).toBe("buy");
    expect(runs()).toMatchObject([{ status: "buy_placed", intended_buy_usd: 100, error_code: "partial_funds:ordered=49.60" }]);
    expect(ctx(alertsOf("AUTOBUY_PARTIAL_BUY")[0])).toEqual({
      intended_buy_usd: 100, ordered_usd: 49.6, short_usd: 50.4, available_usd: 50, currency: "USD", multiplier: 1, provider: "kraken",
    });
  });

  it("P3 Kraken: a balance of exactly base × tier is a partial, not an order Kraken would refuse for its fee (R35)", async () => {
    setup("kraken");
    kr.usd = "100";
    await tick();
    expect(krAddOrders()[0].get("volume")).toBe("99.20");
  });

  it("P4 Kraken is USD only: $30 USD beside $10,000 USDC under usdc_preferred → a $29.76 USD partial", async () => {
    setup("kraken", "usdc_preferred");
    kr.usd = "30";
    kr.usdc = "10000";
    await tick();
    expect(krAddOrders()[0].get("volume")).toBe("29.76");
    expect(runs()[0]).toMatchObject({ currency_used: "USD", currencies_checked: "USD" });
  });
});

describe("below the minimum, and nothing at all: no order (R32, R36, R39)", () => {
  it.each([
    ["Coinbase, $5 against a $10 minimum", "coinbase", 5, 10],
    ["Coinbase, $0 (the > 0 check)", "coinbase", 0, 1],
    ["Kraken, $5 against a $10 minimum", "kraken", 5, 10],
    ["Kraken, $0", "kraken", 0, 10],
  ] as const)("B %s: skipped_insufficient_funds, INSUFFICIENT_FUNDS with minimum_usd, no buy call", async (_n, provider, usd, minimum) => {
    setup(provider);
    if (provider === "coinbase") { cbBalances(usd); stubs.cbMinimum.mockResolvedValue({ ok: true, quoteMinSize: minimum }); }
    else { kr.usd = String(usd); kr.costmin = String(minimum); }
    await tick();
    expect(stubs.placeMarketBuy).not.toHaveBeenCalled();
    expect(krAddOrders()).toEqual([]);
    // Not vacuous: the balances were read and the minimum weighed.
    if (provider === "coinbase") expect(stubs.listAccounts).toHaveBeenCalled();
    else expect(krCalls.map((c) => c.path)).toContain("POST /0/private/BalanceEx");
    expect(runs()).toMatchObject([{ status: "skipped_insufficient_funds", intended_buy_usd: 100 }]);
    const [a] = alertsOf("AUTOBUY_INSUFFICIENT_FUNDS");
    expect(ctx(a)).toMatchObject({ intended_buy_usd: 100, minimum_usd: minimum });
    expect(alertsOf("AUTOBUY_PARTIAL_BUY")).toEqual([]);
  });
});

describe("R47: base × tier below the minimum is BELOW_MINIMUM, whatever the funds", () => {
  it.each(["coinbase", "kraken"] as const)("M %s: $150 minimum, $5 available → skipped_below_minimum, BUY_BELOW_MINIMUM, not INSUFFICIENT_FUNDS", async (provider) => {
    setup(provider);
    if (provider === "coinbase") { cbBalances(5); stubs.cbMinimum.mockResolvedValue({ ok: true, quoteMinSize: 150 }); }
    else { kr.usd = "5"; kr.costmin = "150"; }
    await tick();
    expect(runs()).toMatchObject([{ status: "skipped_below_minimum" }]);
    expect(alertsOf("AUTOBUY_BUY_BELOW_MINIMUM")).toHaveLength(1);
    expect(alertsOf("AUTOBUY_INSUFFICIENT_FUNDS")).toEqual([]);
    expect(stubs.placeMarketBuy).not.toHaveBeenCalled();
    expect(krAddOrders()).toEqual([]);
  });
});

describe("R54: Kraken refuses a partial as below its minimum after our check passed", () => {
  it("M2 the row keeps base × tier (R40); the BELOW_MINIMUM alert names the refused partial, $49.60", async () => {
    setup("kraken");
    kr.usd = "50";
    kr.addOrder = "below_minimum";
    await tick();
    expect(krAddOrders().map((f) => f.get("volume"))).toEqual(["49.60"]);
    expect(runs()).toMatchObject([{ status: "skipped_below_minimum", intended_buy_usd: 100 }]);
    expect(ctx(alertsOf("AUTOBUY_BUY_BELOW_MINIMUM")[0])).toMatchObject({ intended_buy_usd: 49.6, source: "exchange_refused" });
    expect(alertsOf("AUTOBUY_PARTIAL_BUY")).toEqual([]);
  });
});

describe("R34: the caps weigh base × tier; a partial never slips under a cap", () => {
  it.each([
    ["a cap below the partial (headroom $10)", 1990],
    ["a cap between the partial and base × tier (headroom $60)", 1940],
  ])("C %s: a cap-hit skip, no order", async (_n, spent) => {
    setup("coinbase");
    cbBalances(50); // the partial would be $49.40
    seedFilledSpend(spent);
    await tick();
    expect(stubs.placeMarketBuy).not.toHaveBeenCalled();
    expect(runs().at(-1)).toMatchObject({ status: "skipped_cap_hit" });
    expect(alertsOf("AUTOBUY_CAP_HIT")).toHaveLength(1);
  });
});

describe("R50: an unreadable minimum stops a partial (Kraken), not a full buy", () => {
  it("U1 AssetPairs fails, $50 USD → no AddOrder; INSUFFICIENT_FUNDS with minimum_usd null", async () => {
    setup("kraken");
    kr.usd = "50";
    kr.pairs = "fail";
    await tick();
    expect(krCalls.map((c) => c.path)).toContain("GET /0/public/AssetPairs");
    expect(krAddOrders()).toEqual([]);
    expect(runs()).toMatchObject([{ status: "skipped_insufficient_funds" }]);
    expect(ctx(alertsOf("AUTOBUY_INSUFFICIENT_FUNDS")[0])).toMatchObject({ minimum_usd: null });
    expect(db.prepare(`SELECT consecutive_failures FROM autobuy_config`).get()).toEqual({ consecutive_failures: 0 });
  });

  it("U2 contrast: AssetPairs fails, $1,000 USD → the full $100 buy, as today", async () => {
    setup("kraken");
    kr.pairs = "fail";
    await tick();
    expect(krAddOrders().map((f) => f.get("volume"))).toEqual(["100.00"]);
  });
});

describe("R38, R48: which alerts a partial clears, and what clears the partial alert", () => {
  it("A1 a partial resolves INSUFFICIENT_FUNDS, ORDER_FAILED, CAP_HIT and BUY_BELOW_MINIMUM, and its own alert stays until a FULL buy", async () => {
    setup("coinbase");
    for (const type of ["AUTOBUY_INSUFFICIENT_FUNDS", "AUTOBUY_ORDER_FAILED", "AUTOBUY_CAP_HIT", "AUTOBUY_BUY_BELOW_MINIMUM"] as const) {
      raiseAlert(db, { type, latestRunId: null, context: {} });
    }
    cbBalances(50);
    await tick();
    for (const type of ["AUTOBUY_INSUFFICIENT_FUNDS", "AUTOBUY_ORDER_FAILED", "AUTOBUY_CAP_HIT", "AUTOBUY_BUY_BELOW_MINIMUM"]) {
      expect(active(type)).toEqual([]);
    }
    expect(active("AUTOBUY_PARTIAL_BUY")).toHaveLength(1);

    // The fill poll's `buy` clear does not touch it.
    stubs.pollOrder.mockResolvedValue({ ok: true, order: { order_id: "cb-order-1", status: "FILLED", filled_size: "0.0005", filled_value: "49.40", filled_at: new Date(T0 * 1000).toISOString() } });
    await tick();
    expect(runs()[0]).toMatchObject({ status: "awaiting_withdraw_hold", filled_usd: 49.4 });
    expect(active("AUTOBUY_PARTIAL_BUY")).toHaveLength(1);

    // A second partial increments it (the shared dedupe rule).
    stubs.pollOrder.mockResolvedValue({ ok: true, order: { order_id: "cb-order-1", status: "OPEN", filled_size: "0", filled_value: "0" } });
    dueAgain();
    stubs.placeMarketBuy.mockResolvedValue({ ok: true, order_id: "cb-order-2" });
    cbBalances(20);
    await tick();
    expect(alertsOf("AUTOBUY_PARTIAL_BUY")).toMatchObject([{ status: "active", consecutive_count: 2 }]);
    expect(ctx(alertsOf("AUTOBUY_PARTIAL_BUY")[0])).toMatchObject({ ordered_usd: 19.76, short_usd: 80.24, available_usd: 20 });

    // A full buy ends it.
    dueAgain();
    stubs.placeMarketBuy.mockResolvedValue({ ok: true, order_id: "cb-order-3" });
    cbBalances(10_000);
    await tick();
    expect(alertsOf("AUTOBUY_PARTIAL_BUY")).toMatchObject([{ status: "resolved" }]);
  });
});

describe("R53: catch-up weighs the same fee room, and refuses rather than send an order the fee would sink", () => {
  /** Two unclaimed missed intervals at the 1x tier: a $200 catch-up. */
  function seedMissed(provider: "coinbase" | "kraken"): void {
    const now = Math.floor(Date.now() / 1000);
    const ins = db.prepare(
      `INSERT INTO autobuy_runs (scheduled_for, base_unit_usd, intended_buy_usd, status, error_code, created_at, updated_at, provider)
       VALUES (?, 100, 100, 'skipped_missed_interval', 'clamped_past_interval', ?, ?, ?)`,
    );
    for (const i of [2, 1]) ins.run(now - i * 7 * 86400, now, now, provider);
  }

  it("K1 Kraken: $200 USD against a $200 catch-up → insufficient_funds, $201.60 needed, NO AddOrder", async () => {
    setup("kraken");
    seedMissed("kraken");
    kr.usd = "200";
    const r = await runCatchUp(db, { intervals: 2, usd: 200 });
    expect(r).toMatchObject({ ok: false, code: "insufficient_funds", funds: { needed_usd: 201.6, considered: ["USD"], usd_balance: 200 } });
    expect(krAddOrders()).toEqual([]);
    expect(krCalls.map((c) => c.path)).toContain("POST /0/private/BalanceEx"); // weighed, not skipped early
  });

  it("K2 Kraken contrast: $201.60 USD covers it → one AddOrder for the full 200.00, no partial", async () => {
    setup("kraken");
    seedMissed("kraken");
    kr.usd = "201.60";
    const r = await runCatchUp(db, { intervals: 2, usd: 200 });
    expect(r).toMatchObject({ ok: true, usd: 200, intervals: 2 });
    expect(krAddOrders().map((f) => f.get("volume"))).toEqual(["200.00"]);
  });

  it("K3 Coinbase: $200 USD against a $200 catch-up → refused, $202.40 needed, no order", async () => {
    setup("coinbase");
    seedMissed("coinbase");
    cbBalances(200);
    const r = await runCatchUp(db, { intervals: 2, usd: 200 });
    expect(r).toMatchObject({ ok: false, code: "insufficient_funds", funds: { needed_usd: 202.4 } });
    expect(stubs.placeMarketBuy).not.toHaveBeenCalled();
  });
});

describe("R51: a partial has no rule of its own for the failure counter", () => {
  it("R placed, it leaves consecutive_failures alone; filled, it resets it, as any buy", async () => {
    setup("kraken");
    db.prepare(`UPDATE autobuy_config SET consecutive_failures = 1 WHERE id = 1`).run();
    kr.usd = "50";
    await tick();
    expect(krAddOrders()).toHaveLength(1);
    expect(db.prepare(`SELECT consecutive_failures FROM autobuy_config`).get()).toEqual({ consecutive_failures: 1 });
    kr.filled = true;
    await tick();
    expect(runs()[0].filled_usd).toBeCloseTo(49.99, 9); // cost 49.60 + fee 0.39: the actual (R40)
    expect(db.prepare(`SELECT consecutive_failures FROM autobuy_config`).get()).toEqual({ consecutive_failures: 0 });
  });
});
