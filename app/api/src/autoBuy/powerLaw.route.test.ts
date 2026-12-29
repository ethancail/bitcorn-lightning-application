// guards: money
// powerlaw-dca routes: GET /api/autobuy/model (S4), PATCH /api/autobuy/config
// refusing multipliers (R13, spec §9 item 4) with the pace-aware cap warning
// (R4, R21), and what status and history serve (R16, R24).
//
// Harness: catchup.route.test.ts's — the real handleRequest over a temp-dir
// DB the migration runner builds.
//
// Negative controls (run by hand, each restored): move the multipliers
// refusal below the base-unit write → P2 goes red (base_unit_usd changed);
// delete the refusal → P1 goes red (status 200).

import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";
import type http from "http";
import Database from "better-sqlite3";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP_DB = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-powerlaw-route-test-"));

vi.hoisted(() => {
  process.env.AUTOBUY_ENABLED = "true";
  process.env.AUTOBUY_MAX_SINGLE_BUY_USD = "1000";
  process.env.AUTOBUY_MAX_7D_USD = "2000";
  process.env.AUTOBUY_MAX_30D_USD = "5000";
  process.env.AUTOBUY_MAX_BASE_UNIT_USD = "500";
});
process.env.DB_DIR = TMP_DB;

const stubs = vi.hoisted(() => ({ getBtcUsd: vi.fn(), fetch: vi.fn() }));
vi.mock("../price/btcUsdCache", () => ({ getBtcUsd: stubs.getBtcUsd, startBtcUsdRefresh: vi.fn() }));
vi.mock("./coinbaseClient", () => ({
  findOrderByClientId: async () => ({ ok: true as const, orderId: null }),
  listAccounts: vi.fn(), placeMarketBuy: vi.fn(), pollOrder: vi.fn(), placeWithdraw: vi.fn(), pollWithdraw: vi.fn(),
}));

import { seedToken, spotRate } from "./__fixtures__/powerLawGates";
import { POWER_LAW_A, POWER_LAW_B, fairValueUsd } from "./powerLaw";

type Captured = { status: number; body: any };
let handleRequest: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
let db: Database.Database;

function call(method: string, url: string, body?: unknown): Promise<Captured> {
  const raw = body === undefined ? "" : JSON.stringify(body);
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as any).method = method;
  (req as any).url = url;
  (req as any).headers = { "content-type": "application/json" };
  (req as any).socket = { remoteAddress: "127.0.0.1" };
  return new Promise((resolve) => {
    let status = 0;
    let chunks = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      let parsed: any = null;
      try { parsed = chunks ? JSON.parse(chunks) : null; } catch { parsed = null; }
      resolve({ status, body: parsed });
    };
    const res = {
      setHeader() {}, getHeader() {},
      writeHead(s: number) { status = s; return res; },
      end(c?: any) { if (c) chunks += c.toString(); finish(); },
      write(c: any) { if (c) chunks += c.toString(); return true; },
    } as unknown as http.ServerResponse;
    void handleRequest(req, res);
    setImmediate(() => { (req as unknown as PassThrough).end(raw); });
    setTimeout(() => { if (!done) { status = -1; finish(); } }, 6000);
  });
}

const config = () => db.prepare(`SELECT * FROM autobuy_config WHERE id = 1`).get() as any;

beforeAll(async () => {
  ({ handleRequest } = await import("../index"));
  const { runMigrations } = await import("../db/migrate");
  runMigrations();
  db = new Database(path.join(TMP_DB, "bitcorn.sqlite"));
  db.prepare(
    `INSERT OR REPLACE INTO lnd_node_info (id, pubkey, alias, network, updated_at, node_role)
     VALUES (1, 'pk', 'test', 'regtest', ?, 'member')`,
  ).run(Math.floor(Date.now() / 1000));
  // A real exchange address on file, so /status does not try to make one.
  db.prepare(`UPDATE autobuy_config SET withdraw_address = 'bcrt1qstub' WHERE id = 1`).run();
});

afterAll(() => {
  db?.close();
  fs.rmSync(TMP_DB, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", stubs.fetch);
  db.prepare(`UPDATE autobuy_config SET base_unit_usd = 100, frequency = 'weekly', provider = 'coinbase' WHERE id = 1`).run();
  db.prepare(`DELETE FROM autobuy_runs`).run();
  seedToken(db, { scope: "full", expiresAtMs: Date.now() + 2 * 3_600_000 });
});

describe("GET /api/autobuy/model (S4)", () => {
  it("serves A, B, the genesis date, the fixed tiers and today's figures, from the spot cache only", async () => {
    const fv = fairValueUsd(Date.now());
    stubs.getBtcUsd.mockImplementation(() => spotRate(0.6 * fv));
    const r = await call("GET", "/api/autobuy/model");
    expect(r.status).toBe(200);
    expect(r.body.model).toEqual({ a: POWER_LAW_A, b: POWER_LAW_B, genesis_date: "2009-01-03", days_per_year: 365.25, spot_max_age_minutes: 15 });
    expect(r.body.tiers.map((t: any) => t.multiplier)).toEqual([3, 2, 1, 0.5, 0.25, 0]);
    expect(r.body.today.fair_value_usd).toBeCloseTo(fv, 6);
    expect(r.body.today.thresholds.map((t: any) => t.ratio)).toEqual([0.5, 0.7, 1.4, 2.0, 3.0]);
    expect(r.body.today.thresholds[0].price_usd).toBeCloseTo(0.5 * fv, 6);
    expect(r.body.today).toMatchObject({ ratio: expect.closeTo(0.6, 6), multiplier: 2, next_buy_usd: 200 });
    expect(r.body.today.spot.usable).toBe(true);
    expect(stubs.fetch).not.toHaveBeenCalled();
  });

  it("with no usable price: fair value and thresholds still stand; ratio, tier and amount are null", async () => {
    stubs.getBtcUsd.mockImplementation(() => spotRate(90_000, 16 * 60_000));
    const r = await call("GET", "/api/autobuy/model");
    expect(r.body.today).toMatchObject({ ratio: null, multiplier: null, next_buy_usd: null, spot: { usable: false, usd: 90_000 } });
    expect(r.body.today.fair_value_usd).toBeGreaterThan(0);
  });
});

describe("PATCH /api/autobuy/config refuses multipliers (R13, spec §9 item 4)", () => {
  const ZM = { extreme_buy: 3, undervalued: 2, fair_value: 1, elevated: 0.5, overvalued: 0.25, extreme_sell: 0 };

  it("P1 zone_multipliers alone → 400 multipliers_fixed, the stored column unchanged", async () => {
    const before = config().zone_multipliers;
    const r = await call("PATCH", "/api/autobuy/config", { zone_multipliers: { ...ZM, fair_value: 9 } });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: "multipliers_fixed" });
    expect(config().zone_multipliers).toBe(before);
  });

  it("P2 with a valid base amount alongside → 400, and NOTHING is written (no partial update)", async () => {
    const r = await call("PATCH", "/api/autobuy/config", { base_unit_usd: 50, zone_multipliers: ZM });
    expect(r.status).toBe(400);
    expect(config().base_unit_usd).toBe(100);
  });

  it("P3 the other spellings are refused too", async () => {
    for (const key of ["multipliers", "tiers"]) {
      const r = await call("PATCH", "/api/autobuy/config", { [key]: [3, 2, 1] });
      expect(r.body?.error, key).toBe("multipliers_fixed");
    }
  });

  it("P4 without multipliers the same save succeeds, and the response serves no zone_multipliers (R24)", async () => {
    const r = await call("PATCH", "/api/autobuy/config", { base_unit_usd: 50, frequency: "weekly", currency_preference: "usd_only" });
    expect(r.status).toBe(200);
    expect(config().base_unit_usd).toBe(50);
    expect(r.body.config).not.toHaveProperty("zone_multipliers");
    expect(r.body.cap_warning).toBeNull();
  });
});

describe("the pace-aware cap warning (R4, R21)", () => {
  it("daily $100: 3× is $300 a buy, $2,100 a week against the $2,000 7-day cap, $9,000 against $5,000", async () => {
    const r = await call("PATCH", "/api/autobuy/config", { base_unit_usd: 100, frequency: "daily" });
    expect(r.body.cap_warning).toEqual({
      multiplier: 3,
      exceeded: [
        { cap: "7d", cap_usd: 2000, spend_usd: 2100, buys: 7 },
        { cap: "30d", cap_usd: 5000, spend_usd: 9000, buys: 30 },
      ],
    });
  });

  it("weekly $400: 3× is $1,200, over the $1,000 single-buy cap; 5 buys in 30 days is $6,000", async () => {
    const r = await call("PATCH", "/api/autobuy/config", { base_unit_usd: 400, frequency: "weekly" });
    expect(r.body.cap_warning.exceeded).toEqual([
      { cap: "single", cap_usd: 1000, spend_usd: 1200, buys: 1 },
      { cap: "30d", cap_usd: 5000, spend_usd: 6000, buys: 5 },
    ]);
  });

  it("monthly $300: nothing exceeded, so no warning", async () => {
    const r = await call("PATCH", "/api/autobuy/config", { base_unit_usd: 300, frequency: "monthly" });
    expect(r.body.cap_warning).toBeNull();
  });
});

describe("what status and history serve (R16, R24)", () => {
  beforeEach(() => {
    stubs.getBtcUsd.mockImplementation(() => spotRate(90_000));
    db.prepare(
      `INSERT INTO autobuy_runs (scheduled_for, z_score, zone, multiplier, base_unit_usd, intended_buy_usd, status, created_at, updated_at,
         decision_price_usd, model_a, model_b, fair_value_usd, ratio)
       VALUES (1, -0.4, 'fair_value', 2, 100, 200, 'buy_filled', 1, 1, 90000, ?, ?, 150000, 0.6)`,
    ).run(POWER_LAW_A, POWER_LAW_B);
  });

  it("status: no zone_multipliers, no z_score or zone on runs; the decision columns are there", async () => {
    const r = await call("GET", "/api/autobuy/status");
    expect(r.status).toBe(200);
    expect(r.body.config).not.toHaveProperty("zone_multipliers");
    const [run] = r.body.recent;
    expect(run).not.toHaveProperty("z_score");
    expect(run).not.toHaveProperty("zone");
    expect(run).toMatchObject({ multiplier: 2, decision_price_usd: 90000, model_a: POWER_LAW_A, model_b: POWER_LAW_B, fair_value_usd: 150000, ratio: 0.6 });
  });

  it("status: the entitlement block (R16) — entitled, then a lapsed member's payment scope", async () => {
    let r = await call("GET", "/api/autobuy/status");
    expect(r.body.entitlement).toMatchObject({ entitled: true, scope: "full" });
    seedToken(db, { scope: "payment", expiresAtMs: Date.now() + 2 * 3_600_000 });
    r = await call("GET", "/api/autobuy/status");
    expect(r.body.entitlement).toMatchObject({ entitled: false, reason: "payment_scope", scope: "payment" });
  });

  it("history: the same columns", async () => {
    const r = await call("GET", "/api/autobuy/history");
    const [row] = r.body.rows;
    expect(row).not.toHaveProperty("z_score");
    expect(row).not.toHaveProperty("zone");
    expect(row).toMatchObject({ multiplier: 2, ratio: 0.6, fair_value_usd: 150000 });
  });
});
