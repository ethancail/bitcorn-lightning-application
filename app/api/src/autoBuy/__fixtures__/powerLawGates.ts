// Test fixtures for the powerlaw-dca gates: the entitlement token row, the
// 090 columns, and spot prices that land in a chosen tier. Used by the
// scheduler and route tests; not imported by production code.
import fs from "fs";
import path from "path";
import type Database from "better-sqlite3";
import type { BtcUsdRate } from "../../price/btcUsdCache";
import { fairValueUsd } from "../powerLaw";

const MIG = (f: string) => fs.readFileSync(path.join(__dirname, "../../db/migrations", f), "utf8");

/** The migrations the gates read: the token table (039, 040) and 090's run columns. */
export function applyPowerLawGateMigrations(db: Database.Database, opts: { runs?: boolean } = {}): void {
  db.exec(MIG("039_subscription_local_token.sql"));
  db.exec(MIG("040_subscription_local_token_payment_scope.sql"));
  if (opts.runs === false) return;
  db.exec(MIG("090_autobuy_runs_power_law.sql"));
  // What a withdrawal and a changed key or wallet are recorded with (2026-12-28).
  for (const f of ["100_autobuy_sweeps_written_down", "101_autobuy_config_address_wallet", "102_autobuy_runs_account_key", "112_autobuy_withdrawal_checks"]) db.exec(MIG(`${f}.sql`));
}

/** Write the singleton token row. `expiresAtMs` is in milliseconds, as stored. */
export function seedToken(
  db: Database.Database,
  t: { scope: "full" | "payment"; expiresAtMs: number; jwt?: string },
): void {
  db.prepare(
    `INSERT OR REPLACE INTO subscription_local_token
       (id, member_pubkey, jwt, scope, issued_at, expires_at, fetched_at, updated_at)
     VALUES (1, '02stub', ?, ?, 0, ?, 0, 0)`,
  ).run(t.jwt ?? "header.payload.sig", t.scope, t.expiresAtMs);
}

/** A full-scope token with two hours left: the gate passes. */
export function seedFullToken(db: Database.Database, nowMs: number = Date.now()): void {
  seedToken(db, { scope: "full", expiresAtMs: nowMs + 2 * 3_600_000 });
}

/** A cache read: `usd` fetched `ageMs` ago. */
export function spotRate(usd: number | null, ageMs: number | null = 30_000): BtcUsdRate {
  return {
    usd,
    source: "coinbase",
    fetched_at: ageMs == null ? null : Date.now() - ageMs,
    age_ms: ageMs,
    state: ageMs == null ? "none" : ageMs <= 10 * 60_000 ? "fresh" : "stale",
    last_attempt_at: null,
    last_error: null,
  };
}

/** A ratio in the middle of each tier. */
const MID_RATIO: Record<number, number> = { 3: 0.4, 2: 0.6, 1: 1.0, 0.5: 1.7, 0.25: 2.5, 0: 3.5 };

/** A spot price that lands in `multiplier`'s tier on `nowMs`'s UTC date, rounded to the cent. */
export function spotForMultiplier(multiplier: number, nowMs: number = Date.now()): number {
  const r = MID_RATIO[multiplier];
  if (r === undefined) throw new Error(`no tier with multiplier ${multiplier}`);
  return Math.round(r * fairValueUsd(nowMs) * 100) / 100;
}
