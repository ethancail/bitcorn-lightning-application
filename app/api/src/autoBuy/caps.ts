import type Database from "better-sqlite3";
import { ENV } from "../config/env";
import { orderedUsdOf } from "./partialBuy";

export type CapResult = { ok: true } | { ok: false; reason: string };

/** The five Auto-Buy limits: the env name an operator set, and its ENV key. */
const LIMITS = [
  ["AUTOBUY_MAX_SINGLE_BUY_USD", "autoBuyMaxSingleBuyUsd"],
  ["AUTOBUY_MAX_7D_USD", "autoBuyMax7dUsd"],
  ["AUTOBUY_MAX_30D_USD", "autoBuyMax30dUsd"],
  ["AUTOBUY_BASE_UNIT_MAX_USD", "autoBuyBaseUnitMaxUsd"],
  ["AUTOBUY_FAILURE_PAUSE_THRESHOLD", "autoBuyFailurePauseThreshold"],
] as const;

/** Starts the reason, and the paused_reason, of a rejected limit; the env names follow. */
export const INVALID_LIMIT = "invalid_limit:";

/**
 * Is every limit usable? A zero, negative or malformed value is REJECTED
 * (null in ENV; limitEnv), and while any one is, nothing is scheduled or
 * placed: canSchedule refuses, and the scheduler pauses under this reason.
 * F47, rulings 2026-11-16 and 2026-11-17: never "unlimited". Unset and empty
 * are the code default and never get here.
 */
export function checkLimits(): CapResult {
  const rejected = LIMITS.filter(([, key]) => ENV[key] === null).map(([name]) => name);
  return rejected.length === 0 ? { ok: true } : { ok: false, reason: `${INVALID_LIMIT}${rejected.join(",")}` };
}

/** A limit as a number. A rejected one is 0, so it leaves no room: every check below refuses. */
function safeCap(value: number | null): number {
  return value ?? 0;
}

/**
 * Can the scheduler create ANY new scheduled row? Checks:
 *  - env-level kill switch (AUTOBUY_ENABLED)
 *  - per-node enabled flag in autobuy_config
 *  - no pending paused_reason
 *  - no rejected limit (checkLimits)
 *  - consecutive-failure threshold
 */
export function canSchedule(db: Database.Database): CapResult {
  if (!ENV.autoBuyEnabled) return { ok: false, reason: "env_kill_switch" };
  const cfg = db.prepare(`SELECT enabled, paused_reason, consecutive_failures FROM autobuy_config WHERE id = 1`)
    .get() as { enabled: number; paused_reason: string | null; consecutive_failures: number } | undefined;
  if (!cfg) return { ok: false, reason: "config_missing" };
  if (cfg.enabled !== 1) return { ok: false, reason: "disabled" };
  if (cfg.paused_reason) return { ok: false, reason: `paused:${cfg.paused_reason}` };
  const limits = checkLimits();
  if (!limits.ok) return limits;
  const failureThreshold = safeCap(ENV.autoBuyFailurePauseThreshold);
  if (cfg.consecutive_failures >= failureThreshold) {
    return { ok: false, reason: "failure_threshold_exceeded" };
  }
  return { ok: true };
}

/**
 * Is the intended per-run USD amount under the hard cap?
 */
export function checkSingleBuyCap(intendedUsd: number): CapResult {
  const cap = safeCap(ENV.autoBuyMaxSingleBuyUsd);
  if (intendedUsd > cap) {
    return { ok: false, reason: `single_buy_cap:${intendedUsd}>${cap}` };
  }
  return { ok: true };
}

/**
 * What the last `days` days count toward a rolling cap, on both exchanges together:
 *   · a filled buy: what it cost (filled_usd), from when it filled, also when its
 *     bitcoin couldn't be sent home (failed_withdraw): the money is spent all the same
 *     (Ethan, 2026-12-28). A buy is one row with one status, so it counts once;
 *   · a buy that is placed or held (sent, and not known to be filled or refused yet):
 *     what was ordered, from when that was written down. Without it a second buy could
 *     pass a cap while the first is on its way (Ethan's ruling 5, 2026-12-14).
 * skipped_*, failed_buy and buy_not_known count nothing. `exceptRunId` leaves out the
 * held buy that is itself being checked.
 */
function spentSince(db: Database.Database, days: number, exceptRunId = -1): number {
  const since = Math.floor(Date.now() / 1000) - days * 86400;
  const filled = db.prepare(
    `SELECT COALESCE(SUM(filled_usd), 0) AS total
     FROM autobuy_runs
     WHERE status IN ('buy_filled', 'awaiting_withdraw_hold', 'sweep_assigned', 'withdraw_placed', 'withdraw_confirmed', 'failed_withdraw')
       AND filled_at >= ?`,
  ).get(since) as { total: number };
  const open = db.prepare(
    `SELECT error_code, intended_buy_usd FROM autobuy_runs
     WHERE status IN ('buy_placed', 'buy_outcome_unknown') AND updated_at >= ? AND id <> ?`,
  ).all(since, exceptRunId) as Array<{ error_code: string | null; intended_buy_usd: number }>;
  return open.reduce((sum, row) => sum + orderedUsdOf(row), filled.total);
}

/** Do both rolling caps have room for this amount? */
export function checkRollingCaps(db: Database.Database, intendedUsd: number, exceptRunId?: number): CapResult {
  const cap7 = safeCap(ENV.autoBuyMax7dUsd);
  const total7 = spentSince(db, 7, exceptRunId) + intendedUsd;
  if (total7 > cap7) return { ok: false, reason: `7d_cap:${total7.toFixed(2)}>${cap7}` };

  const cap30 = safeCap(ENV.autoBuyMax30dUsd);
  const total30 = spentSince(db, 30, exceptRunId) + intendedUsd;
  if (total30 > cap30) return { ok: false, reason: `30d_cap:${total30.toFixed(2)}>${cap30}` };

  return { ok: true };
}

/** Cap, spend-so-far and remaining room for one rolling window. */
export type WindowHeadroom = { cap: number; spent: number; headroom: number };

/**
 * How much room is LEFT under each rolling cap, right now.
 *
 * checkRollingCaps answers yes/no for one amount. The member-elected catch-up
 * needs the quantity itself: when the caps bind, it offers the largest whole
 * number of missed intervals that FITS and retains the rest as claimable
 * (decisions/2026-09-14-partial-catchup-with-remainder-retained.md, D5). That
 * question cannot be asked of a boolean.
 *
 * Counts as checkRollingCaps does (spentSince), so the two cannot disagree about
 * what has been spent.
 *
 * `cap` and `headroom` are always finite: a rejected cap is 0, with no room.
 */
export function rollingHeadroom(db: Database.Database): { d7: WindowHeadroom; d30: WindowHeadroom } {
  const cap7 = safeCap(ENV.autoBuyMax7dUsd);
  const spent7 = spentSince(db, 7);
  const cap30 = safeCap(ENV.autoBuyMax30dUsd);
  const spent30 = spentSince(db, 30);

  return {
    d7: { cap: cap7, spent: spent7, headroom: Math.max(0, cap7 - spent7) },
    d30: { cap: cap30, spent: spent30, headroom: Math.max(0, cap30 - spent30) },
  };
}

/**
 * Is the requested base_unit_usd (from a user PATCH request) under the hard cap?
 */
export function checkBaseUnitCap(proposedUsd: number): CapResult {
  if (ENV.autoBuyBaseUnitMaxUsd === null) return { ok: false, reason: `${INVALID_LIMIT}AUTOBUY_BASE_UNIT_MAX_USD` };
  const cap = ENV.autoBuyBaseUnitMaxUsd;
  if (proposedUsd > cap) {
    return { ok: false, reason: `base_unit_cap:${proposedUsd}>${cap}` };
  }
  return { ok: true };
}

const INTERVAL_DAYS: Record<string, number> = { daily: 1, weekly: 7, biweekly: 14, monthly: 30 };

export type CapWarning = {
  /** The multiplier the warning assumes: the largest tier, 3× (R4). */
  multiplier: number;
  /** Each cap a run of buys at that multiplier would exceed. */
  exceeded: Array<{
    cap: "single" | "7d" | "30d";
    cap_usd: number;
    /** The spend that would meet the cap: one buy, or every buy the window can hold. */
    spend_usd: number;
    /** How many buys that spend is: 1 for the single-buy cap. */
    buys: number;
  }>;
};

/**
 * The setup warning (powerlaw-dca R4, R21): would base × 3 exceed the
 * single-buy cap, or base × 3 × the buys a rolling window holds at this
 * frequency exceed that window's cap? Pace-aware, because the tier can sit at
 * 3× for months. Advisory only: the caps stay the backstop, and a cap-hit
 * skip raises AUTOBUY_CAP_HIT. Null when no cap would be exceeded, and while a
 * limit is rejected: nothing is bought then, and the pause names the setting.
 */
export function capWarning(baseUnitUsd: number, frequency: string, multiplier: number): CapWarning | null {
  if (!checkLimits().ok) return null;
  const intervalDays = INTERVAL_DAYS[frequency] ?? 7;
  const perBuy = Math.round(baseUnitUsd * multiplier * 100) / 100;
  const exceeded: CapWarning["exceeded"] = [];
  const single = safeCap(ENV.autoBuyMaxSingleBuyUsd);
  if (perBuy > single) exceeded.push({ cap: "single", cap_usd: single, spend_usd: perBuy, buys: 1 });
  for (const [cap, days, value] of [
    ["7d", 7, safeCap(ENV.autoBuyMax7dUsd)],
    ["30d", 30, safeCap(ENV.autoBuyMax30dUsd)],
  ] as const) {
    const buys = Math.ceil(days / intervalDays);
    const spend = Math.round(perBuy * buys * 100) / 100;
    if (spend > value) exceeded.push({ cap, cap_usd: value, spend_usd: spend, buys });
  }
  return exceeded.length > 0 ? { multiplier, exceeded } : null;
}
/**
 * On a failed_* transition, increment the counter and auto-pause if threshold
 * hit. Returns the new count. A pause that already names what to fix (the address,
 * the key, a new wallet) keeps its reason. While a limit is rejected the pause keeps that
 * reason: it is what the operator must fix, and the scheduler goes on looking
 * up a held buy under it.
 */
export function recordFailure(db: Database.Database): { consecutive_failures: number; paused: boolean } {
  const threshold = safeCap(ENV.autoBuyFailurePauseThreshold);
  const limits = checkLimits();
  const reason = limits.ok ? "consecutive_failures" : limits.reason;
  const row = db.prepare(
    `UPDATE autobuy_config
     SET consecutive_failures = consecutive_failures + 1,
         paused_reason = CASE
           WHEN consecutive_failures + 1 < ? THEN paused_reason
           WHEN paused_reason IN ('address_not_whitelisted', 'credentials_invalid', 'wallet_changed') THEN paused_reason
           ELSE ?
         END,
         enabled = CASE
           WHEN consecutive_failures + 1 >= ? THEN 0
           ELSE enabled
         END
     WHERE id = 1
     RETURNING consecutive_failures, paused_reason`,
  ).get(threshold, reason, threshold) as
    | { consecutive_failures: number; paused_reason: string | null }
    | undefined;
  if (!row) return { consecutive_failures: 0, paused: false };
  return {
    consecutive_failures: row.consecutive_failures,
    paused: row.consecutive_failures >= threshold,
  };
}

/**
 * On a filled buy (Ethan, 2026-12-28), a found or re-placed held one, or a withdrawal that
 * arrived: the count of failures starts again. It never ends a pause.
 */
export function resetFailureCounter(db: Database.Database): void {
  db.prepare(`UPDATE autobuy_config SET consecutive_failures = 0 WHERE id = 1`).run();
}

/**
 * The withdrawal address is confirmed, by the member (Coinbase) or by Kraken's own list:
 * after a refusal the wait ends, and so does the pause that named the address. Auto-Buy
 * itself stays off, so that nothing is bought only to get the bitcoin home.
 */
export function addressConfirmed(db: Database.Database): void {
  db.prepare(
    `UPDATE autobuy_config SET withdraw_address_whitelisted_at = ?, withdrawals_wait = 0,
        paused_reason = CASE WHEN paused_reason = 'address_not_whitelisted' THEN NULL ELSE paused_reason END
      WHERE id = 1`,
  ).run(Math.floor(Date.now() / 1000));
}

/** The member turns Auto-Buy on (POST /enable): the pause, the count of failures and a wait for the address end. */
export function turnOn(db: Database.Database): void {
  db.prepare(`UPDATE autobuy_config SET enabled = 1, paused_reason = NULL, consecutive_failures = 0, withdrawals_wait = 0 WHERE id = 1`).run();
}
