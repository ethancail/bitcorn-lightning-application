// The day a buy's bitcoin leaves the exchange for the node: the first withdrawal
// day on or after the end of the exchange's hold. An estimate, so every text says "~" or "about".

/** First UTC calendar day with getUTCDay() === sweepDow on/after `fromSec`. The
 *  sweep step (stepRunSweep) is gated to that UTC day. */
export function nextSweepDateUtc(fromSec: number, sweepDow: number): Date {
  const d = new Date(fromSec * 1000);
  const candidate = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  while (candidate.getUTCDay() !== sweepDow) candidate.setUTCDate(candidate.getUTCDate() + 1);
  return candidate;
}
