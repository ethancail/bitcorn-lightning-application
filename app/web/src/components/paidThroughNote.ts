/** The note beside a "Paid through" date in the treasury's member list. A row
 *  that never had an on-chain payment carries the day it was created, or the end
 *  of its free credit, so once that is past it did not lapse. */
export function paidThroughNote(paidThroughMs: number, lastPaymentAt: number | null, nowMs: number): string {
  if (lastPaymentAt === null && paidThroughMs <= nowMs) return "(never paid)";
  const days = Math.ceil((paidThroughMs - nowMs) / 86_400_000);
  return days < 0 ? `(lapsed ${-days}d ago)`
    : days === 0 ? "(today)"
    : days === 1 ? "(tomorrow)"
    : `(in ${days}d)`;
}
