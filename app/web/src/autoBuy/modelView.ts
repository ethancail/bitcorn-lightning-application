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

import type { AutoBuyCapWarning, AutoBuyEntitlement, AutoBuyModel, AutoBuyStatus, AutoBuyTier } from "../api/client";
import { fmtUsd } from "../components/actionConfirm/confirmAction";
import { exchangeName, type ExchangeName } from "./exchangeCopy";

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
 * Whole US dollars with commas: 74802.4 → "$74,802" (Ethan's ruling, capture
 * review item 8: tier prices in whole dollars; the fair-value card keeps
 * fmtUsd's cents).
 */
export function fmtUsdWhole(usd: number): string {
  return `$${usd.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
}

/**
 * A tier's range in today's dollars, from the API's own thresholds, in whole
 * dollars. A bound the API did not serve reads "—" rather than being computed
 * here.
 */
export function tierPriceLabel(t: AutoBuyTier, thresholds: Array<{ ratio: number; price_usd: number }>): string {
  const at = (r: number): string => {
    const hit = thresholds.find((x) => x.ratio === r);
    return hit ? fmtUsdWhole(hit.price_usd) : "—";
  };
  if (t.from <= 0 && t.below !== null) return `Below ${at(t.below)}`;
  if (t.below === null) return `${at(t.from)} and above`;
  return `${at(t.from)} to ${at(t.below)}`;
}

/**
 * A tier as one narrow-screen row, multiplier first (Ethan's ruling, capture
 * review item 1): "3× · below 50% · below $74,802".
 */
export function tierRowLabel(t: AutoBuyTier, thresholds: Array<{ ratio: number; price_usd: number }>): string {
  const lower = (x: string): string => x.charAt(0).toLowerCase() + x.slice(1);
  return `${fmtMultiplier(t.multiplier)} · ${lower(tierRangeLabel(t))} · ${lower(tierPriceLabel(t, thresholds))}`;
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
 * Does this reason only say that the node's token is missing or out of date? Then
 * nothing is known about the membership, and a due buy waits (Ethan, 2026-12-28).
 */
export function isMembershipUnconfirmed(reason: string | null | undefined): boolean {
  return reason === "no_token" || reason === "expired";
}

/** The title for one of the gate's reasons, on the page notice and the alert alike. */
export function membershipTitle(reason: string | null | undefined): string {
  return isMembershipUnconfirmed(reason)
    ? "Auto-Buy is waiting: membership not confirmed"
    : "Auto-Buy paused: membership inactive";
}

/**
 * The membership-inactive body for one of the gate's reasons (Ethan's ruling,
 * capture review item 6), or null for a reason this bundle has no words for.
 * One source for the page notice, the alert and the catch-up refusal.
 */
export function membershipInactiveBody(reason: string | null | undefined): string | null {
  switch (reason) {
    case "payment_scope":
      return "Pay the monthly membership and buys resume within a few hours.";
    case "no_token":
      return "This node hasn't received its membership yet, and a buy that falls due waits for it. " +
        "A new node gets it shortly after it starts; " +
        "if this stays, check the node's membership on the treasury.";
    case "expired":
      return "This node couldn't renew its membership, and a buy that falls due waits for that. It keeps trying; if this stays, check its connection to the treasury.";
    default:
      return null;
  }
}

/** The body for a reason with no words of its own. */
const MEMBERSHIP_INACTIVE_FALLBACK = "This node's membership is inactive, so scheduled buys are skipped.";

/**
 * Why Auto-Buy is not allowed to buy, or null when it is (R16). Read from
 * GET /api/autobuy/status's `entitlement`; the reason is the gate's own, never
 * inferred here.
 */
export function entitlementNotice(e: AutoBuyEntitlement | null | undefined): { title: string; message: string } | null {
  if (!e || e.entitled) return null;
  return {
    title: membershipTitle(e.reason),
    message: membershipInactiveBody(e.reason) ?? MEMBERSHIP_INACTIVE_FALLBACK,
  };
}

/** True when the status says this node's membership does not allow buying. */
export function isMembershipInactive(e: AutoBuyEntitlement | null | undefined): boolean {
  return e != null && !e.entitled;
}

/** True when a due buy waits, because the node can't tell what its membership is. */
export function waitsForMembership(e: AutoBuyEntitlement | null | undefined): boolean {
  return e != null && !e.entitled && isMembershipUnconfirmed(e.reason);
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

/** The chosen exchange while it has no key, or null once it has one (or before the status loads). */
export function missingKeyFor(status: AutoBuyStatus | null): ExchangeName | null {
  if (!status?.config) return null;
  const { provider } = status.config;
  const key = provider === "kraken" ? status.kraken_credentials : status.credentials;
  return key ? null : exchangeName(provider);
}

/**
 * The Strategy tab's next-buy line (Ethan's ruling on the copy follow-up,
 * item 4), worded from the served model only. Null while the model has not
 * loaded or failed: the page's notice covers that case. An inactive
 * membership comes first (capture review item 3): no buy is placed at all.
 * Then `missingKeyFor`, the chosen exchange while it has no key: an amount there
 * would promise a buy that can't happen (4622eaa3f4).
 */
export function nextBuyLine(
  model: AutoBuyModel | null,
  entitlement?: AutoBuyEntitlement | null,
  missingKeyFor: ExchangeName | null = null,
): string | null {
  if (isMembershipInactive(entitlement)) {
    return waitsForMembership(entitlement)
      ? "Next buy: waits until your membership is confirmed."
      : "Next buy: paused — membership inactive.";
  }
  if (missingKeyFor) return `Next buy: none until you connect ${missingKeyFor}.`;
  if (!model) return null;
  const { spot, ratio, multiplier, next_buy_usd } = model.today;
  if (!spot.usable || ratio === null || multiplier === null) return "Next buy: waiting for a Bitcoin price.";
  if (multiplier === 0) return "Next buy: none — at this price the tier is 0×.";
  if (next_buy_usd === null) return null;
  return `Next buy: ${fmtUsd(next_buy_usd)} — ${fmtMultiplier(multiplier)} your base amount, Bitcoin at ${pctOfFairValue(ratio)} of fair value.`;
}

/**
 * The model display's "This buy" card (capture review items 3 and 7): an
 * inactive membership first, then an exchange with no key, as in nextBuyLine,
 * then the 0× tier, then the served amount. The 0× bound is the served tier's
 * own lower bound, never a copy.
 */
export function thisBuyCard(
  model: AutoBuyModel,
  entitlement: AutoBuyEntitlement | null | undefined,
  missingKeyFor: ExchangeName | null = null,
): { value: string; sub: string } {
  if (isMembershipInactive(entitlement)) return { value: "Paused", sub: "Membership inactive" };
  if (missingKeyFor) return { value: "None", sub: `Until you connect ${missingKeyFor}` };
  const { ratio, multiplier, next_buy_usd } = model.today;
  if (multiplier === 0 && ratio !== null) {
    const tier = model.tiers.find((t) => inTier(t, ratio));
    return {
      value: "No buy",
      sub: tier ? `Bitcoin is above ${boundPct(tier.from)} of fair value` : "Bitcoin is far above fair value",
    };
  }
  return {
    value: next_buy_usd != null ? fmtUsd(next_buy_usd) : "—",
    sub: multiplier != null ? `${fmtMultiplier(multiplier)} your base amount` : "Tier unknown without a price",
  };
}

// ── The history table's Reason column ───────────────────────────────────────

/**
 * A run's stored reason code as words (Ethan's ruling, capture review item 2).
 * `raw` is the code itself, for the cell's tooltip, when it was reworded; a
 * code with no words here is shown as it is, with `raw` null. Codes are the
 * API's (app/api/src/autoBuy/caps.ts, entitlement.ts): the amounts are parsed
 * from the code, not recomputed.
 */
export function runReasonText(code: string | null | undefined): { text: string; raw: string | null } {
  if (!code) return { text: "", raw: null };
  if (code === "payment_scope") return { text: "Membership inactive", raw: code };
  // Rows from before 2026-12-28, when such a buy was skipped.
  if (isMembershipUnconfirmed(code)) return { text: "Membership not confirmed", raw: code };
  // The scheduler's record of the balances it found, and of a slot that no run looked at.
  if (/^usdc?_balance=/.test(code)) return { text: "Insufficient funds", raw: code };
  if (code === "clamped_past_interval") return { text: "No buy was tried at that time", raw: code };
  if (code === "in_old_account") return { text: "In your old account", raw: code };
  if (code === "not_placed_while_paused") return { text: "Never reached the exchange; not sent again because Auto-Buy was paused", raw: code };
  const single = /^single_buy_cap:[^>]*>(\d+(?:\.\d+)?)$/.exec(code);
  if (single) return { text: `Over the ${fmtUsd(Number(single[1]))} single-buy limit`, raw: code };
  // powerlaw-dca R40: a partial buy's row carries the amount ordered.
  const partial = /^partial_funds:ordered=(\d+(?:\.\d+)?)$/.exec(code);
  if (partial) return { text: `Partial buy: ${fmtUsd(Number(partial[1]))} ordered`, raw: code };
  if (/^7d_cap:/.test(code)) return { text: "Over the 7-day limit", raw: code };
  if (/^30d_cap:/.test(code)) return { text: "Over the 30-day limit", raw: code };
  return { text: code, raw: null };
}
