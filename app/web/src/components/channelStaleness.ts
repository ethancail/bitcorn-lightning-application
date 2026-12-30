// Copy for "these channel numbers may be old", derived not inlined.
//
// ─── WHY THIS EXISTS ────────────────────────────────────────────────────────
//
// During the 2026-08-17 cert expiry the member dashboard rendered a channel
// balance while every live Lightning read was failing, and the farmer read it
// as their money being gone. The numbers came from SQLite via
// /api/member/stats, which answers 200 even when LND is unreachable (its two
// live reads were swallowed as "non-fatal"), so nothing on the page said the
// figures were frozen.
//
// ⚠ ./freshness.ts CANNOT COVER THIS. It is POLL-OUTCOME driven — it counts
// consecutive failed fetches — and this endpoint's poll SUCCEEDS. Wiring the
// stats poll into it would change nothing. The staleness has to come from the
// DATA'S AGE, which the API now supplies (lnd_channels.updated_at, classified
// with the API's base/staleness.ts thresholds).
//
// Pure + clock-injected, like ./freshness.ts and ./subscriptionBanner.ts, so
// the copy is unit-testable rather than asserted about by reading JSX.
//
// ⚠ COPY CONSTRAINT: nothing here may say "ask your node operator" or "contact
// your operator". On a member node the farmer IS the node operator, so that
// phrasing routes them back to themselves. Same rule as
// ./actionConfirm/confirmAction.ts:96, pinned by a test in the same shape as
// ./actionConfirm/confirmMachine.test.ts:153-154.
//
// ⚠ AND IT MUST READ CORRECTLY TO SOMEONE WHOSE NODE IS FINE. This ships as a
// release and members update by clicking, so it lands on a large majority of
// healthy nodes. For them this returns null and the dashboard is pixel-identical
// to before.

import { ageLabel, ageWords } from "./freshness";

/** What to do while the node's Lightning app is silent: the same everywhere (Ethan, 2026-12-30). */
export const RESTART_LIGHTNING = "Restart the Lightning app.";

// "never_synced" can't reach this page: a channel's row always has the time it was
// written (lnd_channels.updated_at is NOT NULL), so it gets no words of its own.
export type ChannelStaleness = "fresh" | "stale" | "very_stale" | "never_synced";

export interface ChannelFreshnessInput {
  updated_at_ms: number | null;
  age_seconds: number | null;
  staleness: ChannelStaleness;
}

export interface StalenessNotice {
  severity: "warning" | "critical";
  text: string;
}

/**
 * Pure. Decide whether to say anything about the age of the channel numbers.
 *
 * Returns null when there is nothing to say — a synced node with a reachable
 * LND. `nowMs` is injected by the caller.
 */
export function channelStalenessNotice(
  freshness: ChannelFreshnessInput | null | undefined,
  lndLiveReadOk: boolean,
  nowMs: number,
): StalenessNotice | null {
  if (!freshness) return null;

  const { staleness, updated_at_ms } = freshness;

  const aged = staleness === "stale" || staleness === "very_stale";
  if (!aged && lndLiveReadOk) return null;

  const when = updated_at_ms != null ? ageLabel(updated_at_ms, nowMs) : "an unknown time ago";
  const long = updated_at_ms != null ? ageWords(updated_at_ms, nowMs) : "an unknown time";

  // Both signals present: the numbers are old AND we know why.
  if (aged && !lndLiveReadOk) {
    return {
      severity: staleness === "very_stale" ? "critical" : "warning",
      // Ethan, 2026-12-30 (W8). The figures' age is the silence's length: they are
      // written at every answer.
      text:
        `Your node's Lightning app hasn't answered for ${long}. ${RESTART_LIGHTNING} ` +
        `Until it answers you can't withdraw. That alone doesn't move your bitcoin. ` +
        `The figures below are from ${long} ago.`,
    };
  }

  // Old, but the live reads are working — a sync loop that is behind.
  if (aged) {
    return {
      severity: staleness === "very_stale" ? "critical" : "warning",
      text:
        `Last updated ${when}, so these figures may not be current. ` +
        `Your channel and funds are unaffected by this display problem.`,
    };
  }

  // Fresh numbers, but a live read failed this poll — worth a quiet note only.
  return {
    severity: "warning",
    text:
      `Your node's Lightning app didn't respond just now. These figures are ` +
      `from ${when} and may stop updating. Your channel and funds are unaffected.`,
  };
}
