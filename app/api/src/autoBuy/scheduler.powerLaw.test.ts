// guards: money, trust
// powerlaw-dca gates on the SCHEDULED path (spec §3, §9 items 1 and 3;
// rulings R2, R4, R6, R17, R18). Execute-now and catch-up are in
// catchup.route.test.ts; R11's pending/clamp behaviour is in
// scheduler.clamp.test.ts.
//
// Harness: scheduler.clamp.test.ts's — an in-memory DB, the three external
// modules stubbed at their boundary, the exported runTick driven directly.
//
// Negative controls (run by hand, each restored):
//   · delete the tier-0 branch            → T0 goes red (an order is placed)
//   · move the entitlement gate above the due check → E4 goes red (a row on a not-due tick)
//   · compare scope with `=== "payment"`  → E2 goes red (no token buys)
//   · don't raise AUTOBUY_CAP_HIT         → C1 goes red

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import fs from "fs";
import path from "path";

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
  // powerlaw-dca R36: the public product minimum (a $1 quote_min_size).
  getPublicProductMinimum: async () => ({ ok: true as const, quoteMinSize: 1 }),
  listAccounts: stubs.listAccounts,
  placeMarketBuy: stubs.placeMarketBuy,
  pollOrder: stubs.pollOrder,
  placeWithdraw: stubs.placeWithdraw,
  pollWithdraw: stubs.pollWithdraw,
}));
vi.mock("./credentials", () => ({
  decrypt: () => "-----BEGIN EC PRIVATE KEY-----\nstub\n-----END EC PRIVATE KEY-----",
}));
vi.mock("../lightning/lnd", () => ({
  createLndChainAddress: vi.fn(async () => ({ address: "bcrt1qstubaddress" })),
}));

import { runTick } from "./scheduler";
import { applyPowerLawGateMigrations, seedFullToken, seedToken, spotForMultiplier, spotRate } from "./__fixtures__/powerLawGates";

const MIG = (f: string) => fs.readFileSync(path.join(__dirname, "../db/migrations", f), "utf8");
const WEEK = 7 * 86400;
/** 2026-12-01T12:00:00Z. */
const NOW = 1796126400;

let db: Database.Database;

function seedConfig(over: Record<string, unknown> = {}): void {
  const row = { base_unit_usd: 100, next_run_at: NOW - 60, ...over };
  db.prepare(
    `UPDATE autobuy_config
        SET enabled = 1, base_unit_usd = ?, frequency = 'weekly', withdraw_address = 'bcrt1qstubaddress',
            withdraw_address_whitelisted_at = ?, next_run_at = ?
      WHERE id = 1`,
  ).run(row.base_unit_usd, NOW - 10 * WEEK, row.next_run_at);
  db.prepare(
    `INSERT OR REPLACE INTO coinbase_credentials (id, key_name, encrypted_private_key, nonce, connected_at)
     VALUES (1, 'stub-key', ?, ?, ?)`,
  ).run(Buffer.from("x"), Buffer.from("y"), NOW - WEEK);
}

const runs = () => db.prepare(`SELECT * FROM autobuy_runs ORDER BY id`).all() as any[];
const alerts = (type: string) => db.prepare(`SELECT * FROM autobuy_alerts WHERE type = ? ORDER BY id`).all(type) as any[];
const cursor = () => (db.prepare(`SELECT next_run_at FROM autobuy_config WHERE id = 1`).get() as { next_run_at: number }).next_run_at;
const exchangeCalls = () =>
  stubs.listAccounts.mock.calls.length + stubs.placeMarketBuy.mock.calls.length + stubs.pollOrder.mock.calls.length;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW * 1000);
  db = new Database(":memory:");
  for (const f of [
    "034_coinbase_autobuy.sql", "049_currency_adaptive_autobuy.sql", "050_autobuy_alerts.sql",
    "054_autobuy_missed_interval_claim.sql", "084_autobuy_config_provider.sql",
    "085_autobuy_runs_provider.sql", "086_autobuy_sweeps_provider.sql",
  ]) db.exec(MIG(f));
  applyPowerLawGateMigrations(db);
  seedFullToken(db, NOW * 1000);
  stubs.getBtcUsd.mockImplementation(() => spotRate(spotForMultiplier(1, NOW * 1000)));
  stubs.listAccounts.mockResolvedValue({
    ok: true,
    data: { accounts: [{ currency: "USDC", available_balance: { value: "100000" } }] },
  });
  stubs.placeMarketBuy.mockResolvedValue({ ok: true, order_id: "order-1" });
  stubs.pollOrder.mockResolvedValue({ ok: true, order: { status: "OPEN" } });
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  db.close();
});

describe("the tier decides the amount (spec §2)", () => {
  it.each([[3, 300], [2, 200], [1, 100], [0.5, 50], [0.25, 25]])("tier %s → a $%s order", async (tier, usd) => {
    seedConfig();
    stubs.getBtcUsd.mockImplementation(() => spotRate(spotForMultiplier(tier, NOW * 1000)));
    await runTick(db);
    expect(stubs.placeMarketBuy).toHaveBeenCalledTimes(1);
    expect(stubs.placeMarketBuy.mock.calls[0][1]).toBe(usd);
    expect(runs()[0]).toMatchObject({ status: "buy_placed", multiplier: tier, intended_buy_usd: usd });
  });

  it("T0 a ratio of 3.0 or more: a skip row, NO exchange call of any kind, and the slot advances", async () => {
    seedConfig();
    const spot = spotForMultiplier(0, NOW * 1000);
    stubs.getBtcUsd.mockImplementation(() => spotRate(spot));
    await runTick(db);
    const [row] = runs();
    expect(row.ratio).toBeGreaterThanOrEqual(3); // precondition: the ratio really is at or above 3.0
    expect(row).toMatchObject({ status: "skipped_zero_multiplier", multiplier: 0, decision_price_usd: spot });
    expect(exchangeCalls()).toBe(0);
    expect(cursor()).toBe(NOW + WEEK);
  });
});

describe("the entitlement gate (R2, R17, R18)", () => {
  it("E1 a full-scope token with two hours left buys", async () => {
    seedConfig();
    await runTick(db);
    expect(runs()).toMatchObject([{ status: "buy_placed" }]);
  });

  // 2026-12-28: a paid-up member whose node was off read "membership inactive" and lost the buy.
  it.each([
    ["E2 no token", () => db.prepare(`DELETE FROM subscription_local_token`).run(), "no_token"],
    ["E2c an expired token", () => seedToken(db, { scope: "full", expiresAtMs: NOW * 1000 - 1 }), "expired"],
    ["E2d a full-scope token with 59 s left", () => seedToken(db, { scope: "full", expiresAtMs: NOW * 1000 + 59_000 }), "expired"],
  ])("%s: the due buy waits, with one alert, and is made once when the token is back", async (_n, arrange, reason) => {
    seedConfig();
    const slot = cursor();
    arrange();
    await runTick(db);
    await runTick(db);
    expect(runs()).toEqual([]);
    expect(cursor()).toBe(slot);
    expect(exchangeCalls()).toBe(0);
    const waiting = alerts("AUTOBUY_MEMBERSHIP_UNCONFIRMED");
    expect(waiting).toMatchObject([{ status: "active" }]);
    expect(JSON.parse(waiting[0].context_json)).toMatchObject({ reason, due_at: slot });

    seedFullToken(db, NOW * 1000);
    await runTick(db);
    await runTick(db);
    expect(runs()).toMatchObject([{ status: "buy_placed" }]);
    expect(alerts("AUTOBUY_MEMBERSHIP_UNCONFIRMED")[0].status).toBe("resolved");
  });

  it("E2e a buy that waits past its own next slot is made once, and the slot it passed over is offered as missed", async () => {
    seedConfig();
    const slot = cursor();
    db.prepare(`DELETE FROM subscription_local_token`).run();
    await runTick(db);
    const later = NOW + WEEK + 3600;
    vi.setSystemTime(later * 1000);
    seedFullToken(db, later * 1000);
    await runTick(db);
    expect(runs().map((r) => [r.status, r.scheduled_for])).toEqual([["buy_placed", later], ["skipped_missed_interval", slot + WEEK]]);
    expect(cursor()).toBe(later + WEEK);
  });

  it("E2f a buy that waited for a member who turns out to have lapsed is skipped", async () => {
    seedConfig();
    db.prepare(`DELETE FROM subscription_local_token`).run();
    await runTick(db);
    seedToken(db, { scope: "payment", expiresAtMs: NOW * 1000 + 7_200_000 });
    await runTick(db);
    expect(runs().map((r) => r.status)).toEqual(["skipped_not_entitled"]);
    expect(alerts("AUTOBUY_MEMBERSHIP_UNCONFIRMED")[0].status).toBe("resolved");
  });

  it("E2b a payment-scope token (lapsed): a skipped_not_entitled row, one alert, the slot advances, no exchange call, no price read", async () => {
    seedConfig();
    seedToken(db, { scope: "payment", expiresAtMs: NOW * 1000 + 7_200_000 });
    await runTick(db);
    expect(runs()).toMatchObject([{ status: "skipped_not_entitled", error_code: "payment_scope", multiplier: null, decision_price_usd: null }]);
    expect(alerts("AUTOBUY_NOT_ENTITLED")).toMatchObject([{ status: "active", latest_run_id: runs()[0].id }]);
    expect(cursor()).toBe(NOW + WEEK); // the clamp: max(stored, now) + one interval
    expect(exchangeCalls()).toBe(0);
    expect(stubs.getBtcUsd).not.toHaveBeenCalled();
  });

  it("E3 the next due buy with a full token resolves the alert", async () => {
    seedConfig();
    seedToken(db, { scope: "payment", expiresAtMs: NOW * 1000 + 7_200_000 });
    await runTick(db);
    seedFullToken(db, NOW * 1000);
    db.prepare(`UPDATE autobuy_config SET next_run_at = ? WHERE id = 1`).run(NOW - 1);
    await runTick(db);
    expect(alerts("AUTOBUY_NOT_ENTITLED")[0].status).toBe("resolved");
    expect(runs().map((r) => r.status)).toEqual(["skipped_not_entitled", "buy_placed"]);
  });

  it("E4 a tick with nothing due writes nothing, even without a token (R17: the gate sits after the due check)", async () => {
    seedConfig({ next_run_at: NOW + 3600 });
    db.prepare(`DELETE FROM subscription_local_token`).run();
    await runTick(db);
    expect(runs()).toEqual([]);
    expect(alerts("AUTOBUY_NOT_ENTITLED")).toEqual([]);
  });
});

describe("the spot gate on the scheduled path (R6)", () => {
  it("S1 a price 14:59 and exactly 15:00 old buys; 12 minutes old (the cache's 'stale') buys", async () => {
    for (const age of [14 * 60_000 + 59_000, 15 * 60_000, 12 * 60_000]) {
      db.prepare(`DELETE FROM autobuy_runs`).run();
      seedConfig();
      stubs.getBtcUsd.mockImplementation(() => spotRate(spotForMultiplier(1, NOW * 1000), age));
      await runTick(db);
      expect(runs().map((r) => r.status), String(age)).toEqual(["buy_placed"]);
    }
  });
});

describe("caps raise an alert (R4)", () => {
  it("C1 a single-buy cap hit: skipped_cap_hit, AUTOBUY_CAP_HIT, the slot advances", async () => {
    seedConfig({ base_unit_usd: 400 }); // 3 × 400 = 1200 > the $1,000 single-buy cap
    stubs.getBtcUsd.mockImplementation(() => spotRate(spotForMultiplier(3, NOW * 1000)));
    await runTick(db);
    expect(runs()).toMatchObject([{ status: "skipped_cap_hit", multiplier: 3, intended_buy_usd: 1200 }]);
    expect(alerts("AUTOBUY_CAP_HIT")).toMatchObject([{ status: "active" }]);
    expect(JSON.parse(alerts("AUTOBUY_CAP_HIT")[0].context_json)).toMatchObject({ cap: "single", intended_buy_usd: 1200 });
    expect(stubs.placeMarketBuy).not.toHaveBeenCalled();
    expect(cursor()).toBe(NOW + WEEK); // the clamp: max(stored, now) + one interval
  });

  it("C2 a rolling cap hit raises it too", async () => {
    seedConfig({ base_unit_usd: 300 });
    db.prepare(
      `INSERT INTO autobuy_runs (scheduled_for, base_unit_usd, intended_buy_usd, status, filled_usd, filled_btc, filled_at, created_at, updated_at)
       VALUES (?, 300, 1900, 'buy_filled', 1900, 0.02, ?, ?, ?)`,
    ).run(NOW - 86400, NOW - 86400, NOW - 86400, NOW - 86400);
    await runTick(db);
    expect(runs().at(-1)).toMatchObject({ status: "skipped_cap_hit" });
    expect(JSON.parse(alerts("AUTOBUY_CAP_HIT")[0].context_json)).toMatchObject({ cap: "rolling" });
  });
});
