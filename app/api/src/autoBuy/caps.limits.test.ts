// guards: money
// F47 (rulings 2026-11-16 and 2026-11-17): a REJECTED Auto-Buy limit (null in
// ENV: zero, negative or malformed) refuses. It never means "unlimited".
// The parse is numberEnv.test.ts's; the tick is scheduler.sweep.test.ts's and
// scheduler.krakenUnknown.test.ts's.

import fs from "fs";
import path from "path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.AUTOBUY_ENABLED = "true";
});

import { ENV } from "../config/env";
import * as caps from "./caps";

const LIMITS = [
  ["AUTOBUY_MAX_SINGLE_BUY_USD", "autoBuyMaxSingleBuyUsd"],
  ["AUTOBUY_MAX_7D_USD", "autoBuyMax7dUsd"],
  ["AUTOBUY_MAX_30D_USD", "autoBuyMax30dUsd"],
  ["AUTOBUY_BASE_UNIT_MAX_USD", "autoBuyBaseUnitMaxUsd"],
  ["AUTOBUY_FAILURE_PAUSE_THRESHOLD", "autoBuyFailurePauseThreshold"],
] as const;
const ORIGINAL = { ...ENV };

let db: Database.Database;
beforeEach(() => {
  db = new Database(":memory:");
  db.exec(fs.readFileSync(path.join(__dirname, "../db/migrations/034_coinbase_autobuy.sql"), "utf8"));
  db.prepare(`UPDATE autobuy_config SET enabled = 1 WHERE id = 1`).run();
});
afterEach(() => {
  Object.assign(ENV, ORIGINAL);
  db.close();
});

describe("canSchedule, the gate of the scheduled buy and of the catch-up", () => {
  it.each(LIMITS)("%s rejected → refuses, naming the setting", (name, key) => {
    ENV[key] = null;
    expect(caps.canSchedule(db)).toEqual({ ok: false, reason: `invalid_limit:${name}` });
  });

  it("control: every limit valid → permits", () => {
    expect(caps.canSchedule(db)).toEqual({ ok: true });
  });
});

it("a rejected base-unit limit refuses any base amount; a valid one permits up to it", () => {
  ENV.autoBuyBaseUnitMaxUsd = 50;
  expect(caps.checkBaseUnitCap(50).ok).toBe(true);
  ENV.autoBuyBaseUnitMaxUsd = null;
  expect(caps.checkBaseUnitCap(1)).toEqual({ ok: false, reason: "invalid_limit:AUTOBUY_BASE_UNIT_MAX_USD" });
});

it("a rejected rolling cap leaves no room, so the missed-buys offer never claims a buy fits", () => {
  ENV.autoBuyMax7dUsd = null;
  const h = caps.rollingHeadroom(db);
  expect(h.d7.headroom).toBe(0);
  expect(h.d30.headroom).toBeGreaterThan(0);
});

it("a rejected failure threshold pauses on a failure, under the setting's own reason; a valid one waits for its count", () => {
  ENV.autoBuyFailurePauseThreshold = 2;
  expect(caps.recordFailure(db).paused).toBe(false);
  ENV.autoBuyFailurePauseThreshold = null;
  caps.recordFailure(db);
  expect(db.prepare(`SELECT enabled, paused_reason FROM autobuy_config WHERE id = 1`).get()).toEqual({
    enabled: 0,
    paused_reason: "invalid_limit:AUTOBUY_FAILURE_PAUSE_THRESHOLD",
  });
});

describe("what the 7 and 30 day limits count", () => {
  // catches: a second buy let through while the first is on its way, and spending past the limit
  const DAY = 86400;
  const now = () => Math.floor(Date.now() / 1000);
  function run(status: string, r: { usd?: number; filled?: number; at?: number; provider?: string; code?: string }): number {
    const at = r.at ?? now();
    return Number(db.prepare(
      `INSERT INTO autobuy_runs (scheduled_for, status, intended_buy_usd, filled_usd, filled_at, error_code, created_at, updated_at, provider)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(at, status, r.usd ?? 100, r.filled ?? null, r.filled == null ? null : at, r.code ?? null, at, at, r.provider ?? "coinbase").lastInsertRowid);
  }
  beforeEach(() => {
    db.exec(`ALTER TABLE autobuy_runs ADD COLUMN provider TEXT NOT NULL DEFAULT 'coinbase'`);
    ENV.autoBuyMax7dUsd = 250;
    ENV.autoBuyMax30dUsd = 1000;
  });

  it.each(["coinbase", "kraken"])("a placed and a held buy count for what was ordered, a partial for its own amount (%s)", (provider) => {
    run("buy_placed", { provider });
    run("buy_outcome_unknown", { provider, code: "partial_funds:ordered=40.00" });
    expect(caps.rollingHeadroom(db).d7).toEqual({ cap: 250, spent: 140, headroom: 110 });
    expect(caps.checkRollingCaps(db, 111).ok).toBe(false);
    expect(caps.checkRollingCaps(db, 110).ok).toBe(true);
  });

  it("a filled buy counts once, for what it cost; one that bought nothing doesn't count", () => {
    run("awaiting_withdraw_hold", { filled: 99 });
    for (const s of ["failed_buy", "skipped_cap_hit", "buy_not_known", "skipped_missed_interval"]) run(s, {});
    expect(caps.rollingHeadroom(db).d7.spent).toBe(99);
  });

  it.each(["coinbase", "kraken"])("a buy whose bitcoin couldn't be sent home still counts, for what it cost (%s)", (provider) => {
    run("failed_withdraw", { filled: 101, provider });
    expect(caps.rollingHeadroom(db).d7.spent).toBe(101);
    expect(caps.checkRollingCaps(db, 150).ok).toBe(false);
  });

  it("an order leaves each window with its age", () => {
    run("buy_placed", { at: now() - 8 * DAY });
    const h = caps.rollingHeadroom(db);
    expect([h.d7.spent, h.d30.spent]).toEqual([0, 100]);
  });
});
