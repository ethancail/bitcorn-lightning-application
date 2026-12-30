// The day a buy's bitcoin leaves the exchange for the node: the first withdrawal
// day on or after the end of the exchange's hold. An estimate, so every text says "~" or "about".

import type { AutoBuyRun } from "../api/client";

/**
 * When `run`'s bitcoin leaves, given the hold's end. There is one withdrawal on a
 * withdrawal day, soon after it begins (UTC). A hold that ends later that day
 * misses it if other bitcoin (in `runs`) was free by then; alone, it is sent the same day.
 */
export function withdrawalDay(run: AutoBuyRun, runs: AutoBuyRun[], sweepDow: number, nowSec: number): Date {
  const free = Math.max(run.hold_ends_at ?? 0, nowSec);
  const day = nextSweepDateUtc(free, sweepDow);
  const start = day.getTime() / 1000;
  const others = runs.some((r) =>
    r.id !== run.id && ["buy_filled", "awaiting_withdraw_hold", "sweep_assigned"].includes(r.status) && r.hold_ends_at != null && r.hold_ends_at <= start);
  if ((run.hold_ends_at ?? 0) > start && others) day.setUTCDate(day.getUTCDate() + 7);
  return day;
}

/** First UTC calendar day with getUTCDay() === sweepDow on/after `fromSec`. The
 *  sweep step (stepRunSweep) is gated to that UTC day. */
export function nextSweepDateUtc(fromSec: number, sweepDow: number): Date {
  const d = new Date(fromSec * 1000);
  const candidate = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  while (candidate.getUTCDay() !== sweepDow) candidate.setUTCDate(candidate.getUTCDate() + 1);
  return candidate;
}
