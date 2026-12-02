// The power-law model's presentation helpers (powerlaw-dca). Pure: no DOM, no
// network.
//
// ⚠ S4: NOTHING HERE HOLDS A, B, A TIER OR A THRESHOLD. Every number these
// functions word comes in as an argument, read from GET /api/autobuy/model or
// GET /api/autobuy/status. A copy here would drift from the API's the first
// 1 January Cael refits the model.
//
// ⚠ R25: every user-facing string in this file is DRAFT copy for Ethan's
// review.

import type { AutoBuyCapWarning, AutoBuyEntitlement, AutoBuyModel, AutoBuyTier } from "../api/client";
import { fmtUsd } from "../components/actionConfirm/confirmAction";

/**
 * A ratio as a whole percent of fair value, rounded DOWN.
 *
 * Down, not to nearest, because every tier boundary is a whole percent and a
 * lower bound is inclusive: a ratio of 0.6996 is in the 2× tier, and "70%"
 * would put it, in words, at the 1× tier's lower bound. Flooring keeps the
 * number on the same side of every boundary as the tier the API chose.
 */
export function pctOfFairValue(ratio: number): string {
  return `${Math.floor(ratio * 100)}%`;
}

/** A multiplier as the page writes it: "3×", "0.25×". */
export function fmtMultiplier(m: number): string {
  return `${m}×`;
}

/** A ratio bound as a whole percent: 0.5 → "50%". Bounds are whole percents. */
export function boundPct(r: number): string {
  return `${Math.round(r * 100)}%`;
}

/** A tier's range in percent of fair value (DRAFT copy). */
export function tierRangeLabel(t: AutoBuyTier): string {
  if (t.from <= 0 && t.below !== null) return `Below ${boundPct(t.below)}`;
  if (t.below === null) return `${boundPct(t.from)} and above`;
  return `${boundPct(t.from)} to ${boundPct(t.below)}`;
}

/**
 * A tier's range in today's dollars, from the API's own thresholds (DRAFT
 * copy). A bound the API did not serve reads "—" rather than being computed
 * here.
 */
export function tierPriceLabel(t: AutoBuyTier, thresholds: Array<{ ratio: number; price_usd: number }>): string {
  const at = (r: number): string => {
    const hit = thresholds.find((x) => x.ratio === r);
    return hit ? fmtUsd(hit.price_usd) : "—";
  };
  if (t.from <= 0 && t.below !== null) return `Below ${at(t.below)}`;
  if (t.below === null) return `${at(t.from)} and above`;
  return `${at(t.from)} to ${at(t.below)}`;
}

/** Is `ratio` inside tier `t`? Lower bound inclusive, as the API decides. */
export function inTier(t: AutoBuyTier, ratio: number): boolean {
  return ratio >= t.from && (t.below === null || ratio < t.below);
}

/** The largest multiplier the served tiers hold, or null with no tiers. */
export function largestMultiplier(tiers: AutoBuyTier[]): number | null {
  return tiers.length === 0 ? null : Math.max(...tiers.map((t) => t.multiplier));
}

// ── R16: the entitlement notice ─────────────────────────────────────────────

/**
 * Why Auto-Buy is not allowed to buy, or null when it is (R16, DRAFT copy).
 * Read from GET /api/autobuy/status's `entitlement`; the reason is the gate's
 * own, never inferred here.
 */
export function entitlementNotice(e: AutoBuyEntitlement | null | undefined): { title: string; message: string } | null {
  if (!e || e.entitled) return null;
  switch (e.reason) {
    case "payment_scope":
      return {
        title: "Auto-Buy can't buy: membership not paid",
        message:
          "Auto-Buy buys only while this node's membership is paid. Its subscription token now covers payments only, " +
          "so scheduled buys are skipped. Pay the monthly subscription, and buys resume once the node picks up the renewed token.",
      };
    case "no_token":
      return {
        title: "Auto-Buy can't buy: no subscription token",
        message:
          "This node hasn't received its subscription token, so scheduled buys are skipped. A new node fetches it " +
          "shortly after it starts. If this notice stays, check that the node's subscription is set up on the treasury.",
      };
    case "expired": {
      const when = e.expires_at != null ? ` on ${new Date(e.expires_at).toLocaleString()}` : "";
      return {
        title: "Auto-Buy can't buy: subscription token expired",
        message:
          `This node's subscription token expired${when} and hasn't been renewed, so scheduled buys are skipped. ` +
          "The node keeps trying to renew it. If this notice stays, check the node's connection to the treasury.",
      };
    }
    default:
      return {
        title: "Auto-Buy can't buy",
        message: "This node's subscription doesn't allow Auto-Buy right now, so scheduled buys are skipped.",
      };
  }
}

// ── R4/R21: the cap warning ─────────────────────────────────────────────────

const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);

/** One sentence per cap the served warning says would be exceeded (DRAFT copy). */
export function capWarningLines(w: AutoBuyCapWarning): string[] {
  const m = fmtMultiplier(w.multiplier);
  return w.exceeded.map((x) => {
    if (x.cap === "single") {
      return `At ${m}, one buy would be ${fmtUsd(x.spend_usd)}, over the ${fmtUsd(x.cap_usd)} single-buy limit.`;
    }
    const days = x.cap === "7d" ? "7" : "30";
    return `At ${m}, ${x.buys} ${plural(x.buys, "buy", "buys")} in ${days} days would total ${fmtUsd(x.spend_usd)}, over the ${fmtUsd(x.cap_usd)} ${days}-day limit.`;
  });
}

export const CAP_WARNING_TITLE = "Your settings can go over a spending limit";

export function capWarningFooter(w: AutoBuyCapWarning): string {
  return (
    `When Bitcoin is far below fair value, every buy is ${fmtMultiplier(w.multiplier)} your base amount. ` +
    "A buy that would go over a limit is skipped, not reduced. To stay under the limits, lower your base amount or buy less often."
  );
}

/**
 * The Strategy tab's next-buy line (Ethan's ruling on the copy follow-up,
 * item 4), worded from the served model only. Null while the model has not
 * loaded or failed: the page's notice covers that case.
 */
export function nextBuyLine(model: AutoBuyModel | null): string | null {
  if (!model) return null;
  const { spot, ratio, multiplier, next_buy_usd } = model.today;
  if (!spot.usable || ratio === null || multiplier === null) return "Next buy: waiting for a Bitcoin price.";
  if (multiplier === 0) return "Next buy: none — at this price the tier is 0×.";
  if (next_buy_usd === null) return null;
  return `Next buy: ${fmtUsd(next_buy_usd)} — ${fmtMultiplier(multiplier)} your base amount, Bitcoin at ${pctOfFairValue(ratio)} of fair value.`;
}
