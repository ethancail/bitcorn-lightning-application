/**
 * The power-law DCA model: the one place A, B and the tier table live
 * (powerlaw-dca spec §2, rulings R1, R2, R10, Q4).
 *
 *   t          = (UTC calendar date − 2009-01-03) in whole days ÷ 365.25
 *   fair value = A × t^B                      (US dollars)
 *   ratio      = spot ÷ fair value
 *   multiplier = the fixed tier for that ratio (lower bounds inclusive)
 *
 * A and B are pinned per release. Cael refits them each 1 January and the new
 * pair ships in a release; nothing at runtime changes them. The tiers are
 * fixed: farmers change only their base amount and schedule (Q4).
 *
 * The web bundle holds no copy of any of this: it reads GET /api/autobuy/model
 * (S4).
 */
import type { BtcUsdRate } from "../price/btcUsdCache";

export const POWER_LAW_A = 0.012756;
export const POWER_LAW_B = 5.6413;

/** 2009-01-03, the genesis block's date, at 00:00 UTC. */
export const GENESIS_DATE = "2009-01-03";
export const GENESIS_UTC_MS = Date.UTC(2009, 0, 3);
export const DAYS_PER_YEAR = 365.25;
const DAY_MS = 86_400_000;

/**
 * The decision price must have been fetched at most this long before the
 * decision (R6). Computed on the cache's age, not its `state`, whose "fresh"
 * ends at 10 minutes.
 */
export const SPOT_MAX_AGE_MS = 15 * 60_000;

export type Tier = {
  /** Lower bound, inclusive. */
  from: number;
  /** Upper bound, exclusive; null for the last tier. */
  below: number | null;
  multiplier: number;
};

/** Fixed (Q4). Ordered by ratio; each lower bound is inclusive. */
export const TIERS: readonly Tier[] = Object.freeze([
  { from: 0, below: 0.5, multiplier: 3 },
  { from: 0.5, below: 0.7, multiplier: 2 },
  { from: 0.7, below: 1.4, multiplier: 1 },
  { from: 1.4, below: 2.0, multiplier: 0.5 },
  { from: 2.0, below: 3.0, multiplier: 0.25 },
  { from: 3.0, below: null, multiplier: 0 },
]);

/** The smallest multiplier that still places an order. */
export const SMALLEST_BUYING_MULTIPLIER = 0.25;

/** The largest multiplier: the one setup's warnings assume (R4, R21). */
export const LARGEST_MULTIPLIER = 3;

/** Whole UTC calendar days from 2009-01-03 to `nowMs`'s UTC date. */
export function daysSinceGenesis(nowMs: number): number {
  const d = new Date(nowMs);
  const utcMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return Math.round((utcMidnight - GENESIS_UTC_MS) / DAY_MS);
}

/** t, in years, for the UTC calendar date of `nowMs`. */
export function yearsSinceGenesis(nowMs: number): number {
  return daysSinceGenesis(nowMs) / DAYS_PER_YEAR;
}

/** Fair value in US dollars for the UTC calendar date of `nowMs`. */
export function fairValueUsd(nowMs: number): number {
  return POWER_LAW_A * Math.pow(yearsSinceGenesis(nowMs), POWER_LAW_B);
}

/** The fixed tier multiplier for a ratio. Lower bounds are inclusive. */
export function tierForRatio(ratio: number): number {
  for (const t of TIERS) {
    if (t.below === null || ratio < t.below) return t.multiplier;
  }
  return 0;
}

export type Decision = {
  decision_price_usd: number;
  model_a: number;
  model_b: number;
  fair_value_usd: number;
  ratio: number;
  multiplier: number;
};

/** The whole buy decision for a spot price on `nowMs`'s UTC date. */
export function decide(spotUsd: number, nowMs: number): Decision {
  const fv = fairValueUsd(nowMs);
  const ratio = spotUsd / fv;
  return {
    decision_price_usd: spotUsd,
    model_a: POWER_LAW_A,
    model_b: POWER_LAW_B,
    fair_value_usd: fv,
    ratio,
    multiplier: tierForRatio(ratio),
  };
}

/**
 * The spot price, if the cache's value is usable as a decision price: present
 * and fetched at most SPOT_MAX_AGE_MS ago (inclusive). Otherwise null.
 */
export function usableSpotUsd(rate: Pick<BtcUsdRate, "usd" | "age_ms">): number | null {
  if (rate.usd == null || rate.age_ms == null) return null;
  if (!Number.isFinite(rate.usd) || rate.usd <= 0) return null;
  return rate.age_ms <= SPOT_MAX_AGE_MS ? rate.usd : null;
}
