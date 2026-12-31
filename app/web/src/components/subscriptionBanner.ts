// Pure descriptors for the ambient subscription surfaces: the dashboard
// banner (bannerFor) and the Settings nav badge (settingsBadgeFor).
//
// Source of truth:
//   - specs/2026-06-11-subscription-discoverability-implementation.md §3, §5
//   - specs/2026-05-12-subscription-panel-state-signal-system.md §2 (tier colors)
//
// This is the actionsFor(tier) mold (subscriptionActions.ts) applied to
// the banner + badge: keep the logic as data, not JSX, so the per-tier
// mapping is the unit-tested surface and the components stay thin
// renderers. Both descriptors share ONE tier→severity map (below) so the
// banner and badge can't drift in color.
//
// Only the four payment-action tiers render. `current`, every
// applicable:false reason, and a null (not-yet-fetched) status all
// produce render:false / show:false — absence is the signal for a
// healthy member.

import { fmtSats, type SubscriptionStatus, type AutoPayConfig } from "../api/client";
import { trustCopy, trustStateOfRefusal } from "./paymentTrust";
import { formatSats, formatUsd } from "./amount/amountDescriptor";
import type { IconName } from "./icons";

export type GatedTier = "prepay" | "worker_lapsed" | "routing_lapsed" | "close_due";
export type BannerSeverity = "info" | "amber" | "orange" | "red";
export type BadgeSeverity = "blue" | "amber" | "orange" | "red";

// The single source of truth for tier→severity. The lapsed-tier rows are
// identical across banner and badge; prepay differs only in name (the
// banner's quiet "info" strip vs the badge's "blue" glyph), both the
// signal system's pre-activation register. Co-locating the rows is what
// prevents drift.
const SEVERITY_BY_TIER: Record<GatedTier, { banner: BannerSeverity; badge: BadgeSeverity }> = {
  prepay: { banner: "info", badge: "blue" },
  worker_lapsed: { banner: "amber", badge: "amber" },
  routing_lapsed: { banner: "orange", badge: "orange" },
  // L2: routing_lapsed's severity, not red. Tier 3 issues no close, so nothing
  // escalates at close_due; Stage 6 restores red only once a close is real.
  close_due: { banner: "orange", badge: "orange" },
};

/** Banner severity for a gated tier — imported by the rail notice
 *  (stablecoin/railAccess.ts) so it derives color from the same map. */
export function bannerSeverityForTier(tier: GatedTier): BannerSeverity {
  return SEVERITY_BY_TIER[tier].banner;
}

// Presentation glue. Banner severity →
// dashboard .alert variant class; → icon glyph (signal system §3: `i` for
// the quiet info strip, `⚠` for action-needed, `✕` reserved for red).
export const ALERT_VARIANT_CLASS: Record<BannerSeverity, string> = {
  info: "info",
  amber: "warning",
  orange: "orange",
  red: "critical",
};
export const SEVERITY_ICON = {
  info: "info",
  amber: "warn",
  orange: "warn",
  red: "stop",
} as const satisfies Record<BannerSeverity, IconName>;

/** Narrows a status to its gated tier, or null for healthy/unknown/
 *  not-applicable states. The single not-applicable + current + null
 *  filter both descriptors share. */
export function gatedTierOf(status: SubscriptionStatus | null): GatedTier | null {
  if (!status || status.applicable !== true) return null;
  const t = status.current_tier;
  if (t === "prepay" || t === "worker_lapsed" || t === "routing_lapsed" || t === "close_due") {
    return t;
  }
  return null; // current
}

function formatDate(ms: number | null | undefined): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleDateString(undefined, {
    year: "numeric", month: "short", day: "numeric",
  });
}

export interface BannerDescriptor {
  render: boolean;
  severity?: BannerSeverity;
  headline?: string;
  body?: string;
  /** The body without its sentence asking for payment, for a status this node
   *  won't pay (G3 finding 2, ruled 2026-11-11). Absent when the body is only
   *  that sentence. */
  context?: string;
  actionLabel?: string;
}

/** An amount for the renewal copy: dollars with the sats beside them, or the
 *  sats alone with no rate (drive-mode P2 items 11-12). Also the pay-from-node
 *  modal's amounts (dollars first, R2). */
export function renewalAmount(sats: number, usdRate: number | null): { text: string; label: string } {
  if (!usdRate) return { text: fmtSats(sats), label: fmtSats(sats) };
  const usd = `$${((sats / 100_000_000) * usdRate).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return { text: `${usd} (${fmtSats(sats)})`, label: usd };
}

/**
 * The dashboard banner descriptor. Takes the full status (so the
 * not-applicable / current / null filtering is inside the tested
 * function). Amounts always come from status.price_sats via fmtSats —
 * never a hard-coded price.
 *
 * nowMs places the pre-pause warning (drive-mode P2 item 11): from P
 * (paid_through) until grace.worker_until the tier is still "current", and
 * the banner says when hosted services pause. Both dates are the status's
 * own, never a literal 7 days. usdRate, when there is one, puts dollars
 * first in that warning and in the services-paused banner (item 12).
 * No banner shows a close countdown: Tier 3 issues no close (L2), so
 * close_due carries routing_lapsed's copy.
 */
export function bannerFor(
  status: SubscriptionStatus | null,
  nowMs: number,
  usdRate: number | null = null,
): BannerDescriptor {
  // Item 11 (R6(a), D2.4): the warning before services pause. Starts at P
  // (R27(11)); past worker_until the server's tier is worker_lapsed.
  if (
    status?.applicable === true &&
    status.current_tier === "current" &&
    nowMs >= status.paid_through &&
    nowMs < status.grace.worker_until
  ) {
    const amount = renewalAmount(status.price_sats, usdRate);
    return {
      render: true,
      severity: "amber",
      // A headline, so no full stop, like the others (R34 item 6).
      headline: `Hosted services pause on ${formatDate(status.grace.worker_until)}`,
      body: `Renew for ${amount.text} before then to keep them running.`,
      actionLabel: `Renew ${amount.label}`,
    };
  }

  const tier = gatedTierOf(status);
  if (!tier || status?.applicable !== true) return { render: false };

  const lapsedOn = formatDate(status.paid_through);

  switch (tier) {
    case "prepay": {
      // R45 A1 (ruling 2, Q3): the button and the body follow the amount
      // rules — dollars with a rate, sats with none.
      const amount = renewalAmount(status.price_sats, usdRate);
      return {
        render: true,
        severity: "info",
        headline: "Welcome to BitCorn — activate your membership",
        body: `Pay ${amount.text} to unlock Auto\u2011Buy, with its Valuation Chart, and Stablecoin settlements.`,
        actionLabel: `Pay ${amount.label}`,
      };
    }
    case "worker_lapsed": {
      // Item 12: the dollar amount, with the sats beside it.
      const amount = renewalAmount(status.price_sats, usdRate);
      const context =
        `Your membership lapsed on ${lapsedOn}. Hosted services are ` +
        `paused; your channel and routing still work.`;
      return {
        render: true,
        severity: "amber",
        headline: "Action needed: hosted services lapsed",
        body: `${context} Renew for ${amount.text} to restore.`,
        context,
        actionLabel: `Renew ${amount.label}`,
      };
    }
    case "routing_lapsed":
      // Membership-gating M2 item 3 (R3; pass 10 item 1, split into headline
      // and body by Ethan's Phase 2 ruling). What actually stops at + 30 is the
      // hosted services; the old copy ("routing access blocked", "payments
      // through the hub are refused") claimed a routing loss that does not
      // happen. The banner file's long-term owner is still open (spec §8).
    case "close_due": {
      // L2: close_due's copy matches routing_lapsed's because Tier 3 issues no
      // close (tier3Scheduler.ts is dry-run only and returns would_close). Stage 6
      // restores close copy only once a close is real. The severity is the same too.
      // The body's amount is dollars first with the sats, or sats alone with no
      // rate (drive-mode's amount rules, as item 12). So is the action's, since
      // R45 A1 (ruling 2), which replaced P2's sats-only pin.
      const amount = renewalAmount(status.price_sats, usdRate);
      // R45 Q5 (ruling 5): the services by the names a member sees.
      // R56 (1): "Auto‑Buy" with a NON-BREAKING hyphen (U+2011), so a narrow
      // screen never splits it at the hyphen.
      const context = "Hosted services are paused: Auto\u2011Buy, with its Valuation Chart, and Stablecoin settlements.";
      return {
        render: true,
        severity: bannerSeverityForTier(tier),
        headline: "Your membership payment is overdue",
        body: `${context} Pay ${amount.text} to restore them.`,
        context,
        actionLabel: `Renew ${amount.label}`,
      };
    }
  }
}

// ─── Auto-pay surfaces (spec 2026-06-12 §6, §7B, §7C) ──────────────────────
//
// Kept here, alongside the tier banner/badge, so the auto-pay banner and nav
// badge derive from the same pure-descriptor discipline and can't drift. The
// MemberSubscriptionBanner composes these with bannerFor: the lapsed-tier
// banner takes visual priority; the price-change banner is independent and may
// stack; the per-alert banners are dismissible.

const NEEDS_A_PRICE = "Auto-pay needs you to accept the price";

export interface PriceChangeBannerDescriptor {
  render: boolean;
  headline?: string;
  body?: string;
}

/** While a higher price waits for the member's yes, auto-pay sends nothing (payFromNode.ts,
 *  the price ceiling). Ethan, 2026-12-31. */
export const autoPayWaits = (amount: string): string => `Auto-pay waits until you accept ${amount}.`;

/** Non-dismissible price-change banner (§6). Renders only while the member is
 *  opted in and the live price differs from the last acknowledged one (the
 *  server computes price_change_pending; this turns it into copy). */
export function priceChangeBannerFor(cfg: AutoPayConfig | null): PriceChangeBannerDescriptor {
  if (!cfg || !cfg.price_change_pending || cfg.current_price == null) return { render: false };
  const waits = autoPayWaits(fmtSats(cfg.current_price));
  // No price was ever accepted: there is none to compare with, so none has changed.
  if (cfg.last_acknowledged_price == null) return { render: true, headline: NEEDS_A_PRICE, body: waits };
  return {
    render: true,
    headline: "Membership price has changed",
    body: `${waits} Previously: ${fmtSats(cfg.last_acknowledged_price)}.`,
  };
}

/** Copy per auto-pay alert type (§5 table). Severity comes from the alert row;
 *  this is just the headline/body. The price alert reads its context's
 *  reason. The pay-from-node lines were approved at the screenshot gate
 *  (pay-from-node spec §6 Q3): G3, 2026-11-06, rewrote the settlement-overdue
 *  alert (rulings R5, R6) and left the price alert's lines as drafted. */
export function autoPayAlertContent(
  type: string,
  context?: Record<string, unknown> | null,
  tries = 1,
  now: AlertNow = { wallet: null, usd: null },
): { headline: string; body: string; /** One tap away. */ details?: string } {
  // "Nothing was sent" only where the API proved it. An alert stored before the
  // API said so has no such field.
  const nothingSent = context?.nothing_sent === true;
  switch (type) {
    case "AUTOPAY_SETTLEMENT_OVERDUE":
      return {
        // G3 rulings R5 and R6, 2026-11-06. The body promises only what paying
        // again delivers, a renewal: a confirmed payment under tolerance is
        // never credited, so "if it does not confirm" promised a resolution
        // that confirming does not bring.
        headline: "Auto-pay is on hold",
        body:
          "A payment your node sent hasn't been credited after 48 hours, and it may never be. " +
          "Auto-pay won't pay while it's outstanding. " +
          "To renew now, pay from this node and choose Send another payment.",
      };
    case "AUTOPAY_PRICE_NOT_ACKNOWLEDGED":
      return context?.reason === "no_acknowledged_price"
        ? {
            headline: NEEDS_A_PRICE,
            body: "Auto-pay won't pay until you accept the membership price. Pay from this node once, or accept the price shown.",
          }
        : {
            headline: "Auto-pay is paused: the price went up",
            body: "Auto-pay won't pay the new membership price until you accept it.",
          };
    // treasury-price-trust (spec §8): the S1–S6 draft copy, split at its
    // first sentence (paymentTrust.ts). DRAFT until the screenshot gate.
    case "AUTOPAY_STATUS_UNVERIFIED":
    case "AUTOPAY_PAY_TARGET_REFUSED": {
      const c = context ?? {};
      const trust =
        type === "AUTOPAY_STATUS_UNVERIFIED"
          ? trustStateOfRefusal("status_unverified", { reason: c.verdict, verification_reason: c.verification_reason })
          : trustStateOfRefusal(String(c.reason ?? ""), c);
      if (!trust) return { headline: "Auto-pay update", body: "" };
      const { headline, body } = trustCopy(
        trust,
        trust.state === "S4_price_above_cap" ? renewalAmount(trust.price_sats, null).text : undefined,
      );
      // This one can come right after a renewal went out.
      return { headline, body: c.renewal_sent === true ? body.replace("Nothing has been", "Nothing more has been") : body };
    }
    case "AUTOPAY_INSUFFICIENT_FUNDS":
      return {
        headline: "Auto-pay couldn't renew your membership",
        ...shortOfBitcoin(context ?? {}, nothingSent, tries, now),
      };
    case "AUTOPAY_LND_UNAVAILABLE":
      if (!nothingSent) return maybeSent(context);
      return {
        headline: "Auto-pay couldn't reach your node's wallet",
        body: `Nothing was sent. ${TRIES_AGAIN}`,
      };
    case "AUTOPAY_PAYMENT_FAILED":
      if (!nothingSent) return maybeSent(context);
      return {
        headline: "Auto-pay couldn't renew your membership",
        body: `Nothing was sent. ${TRIES_AGAIN}`,
      };
    // Raised once the renewal has waited long for a fee rate (autoPayScheduler.ts).
    // Auto-pay can go at any minute, and sees another wallet's payment only once it
    // is confirmed: hence "turn auto-pay off first".
    case "AUTOPAY_FEE_ESTIMATE_FAILED":
      return {
        headline: "Your renewal is waiting for a network fee",
        body:
          "Nothing was sent. Your node can't get a network fee it can use right now, and it pays by itself as soon as it can. " +
          "To pay from another wallet instead, turn auto-pay off first, so that you don't pay twice.",
      };
    // Sent, not yet counted: the treasury credits at the first confirmation.
    case "AUTOPAY_SUCCEEDED": {
      const price = sats(context, "price_sats");
      return {
        headline: "Auto-pay sent your renewal",
        body: `Your node sent ${price != null ? fmtSats(price) : "the payment"}. It counts after its first confirmation, usually within an hour.`,
      };
    }
    default:
      return { headline: "Auto-pay update", body: "" };
  }
}

const TRIES_AGAIN = "Auto-pay tries again every hour, and once a day after three tries.";

function sats(context: Record<string, unknown> | null | undefined, key: string): number | null {
  const v = context?.[key];
  return typeof v === "number" ? v : null;
}

/** The API asked the wallet to send and does not know what came of it. */
function maybeSent(context: Record<string, unknown> | null | undefined): { headline: string; body: string } {
  const price = sats(context, "price_sats");
  return {
    headline: "Your renewal may have been sent",
    body:
      `Your node asked its wallet to send ${price != null ? fmtSats(price) : "the payment"} and didn't get a clear answer. ` +
      "If it was sent, it counts once it's confirmed. Auto-pay won't send another while this is open.",
  };
}

/** What the page knows beside the alert: the node's wallet as it is now (null:
 *  not read), and the page's one price. */
export interface AlertNow {
  wallet: { confirmed: number; pending: number } | null;
  usd: number | null;
}

/** What is missing; the parts of it and what to do, in `details`. The figures are
 *  the API's. There are none on an older alert, or when LND refused a wallet that
 *  holds more than we'd ask. The API looks once an hour, or once a day: bitcoin
 *  that came since is counted here, or the member would send it twice. */
function shortOfBitcoin(c: Record<string, unknown>, nothingSent: boolean, tries: number, now: AlertNow): { body: string; details?: string } {
  const daily = tries >= 3;
  const opening = nothingSent ? "Nothing was sent. " : "";
  const n = (v: number) => v.toLocaleString("en-US");
  const [shortThen, heldThen, price, fee] = ["shortfall_sats", "total_sats", "price_sats", "estimated_fee_sats"].map((k) => sats(c, k));
  const reserve = sats(c, "reserve_sats") ?? 0;
  const known = shortThen != null && heldThen != null && price != null && fee != null;
  const holds = known && now.wallet ? now.wallet.confirmed + now.wallet.pending : heldThen;
  const short = known && now.wallet ? price + fee + reserve - holds! : shortThen;
  if (short != null && short <= 0) {
    return known && now.wallet?.pending === 0
      ? { body: `${opening}${TRIES_AGAIN}` }
      : { body: "Bitcoin is on its way. Your node pays by itself once it's confirmed." };
  }
  if (short == null || holds == null || price == null || fee == null) {
    return {
      body:
        `${opening}Your node's wallet doesn't have enough for the renewal, the network fee and what it must keep back. ` +
        `Add bitcoin, and your node pays by itself.${daily ? " It also tries once a day." : ""}`,
    };
  }
  const usd = now.usd === null ? null : formatUsd(short, now.usd).text;
  const more = usd === null || usd.startsWith("<") ? `${formatSats(short)} more` : `${usd} more (${formatSats(short)})`;
  const needs =
    reserve > 0
      ? `${n(price)} for the renewal, about ${n(fee)} for the network fee, and ${n(reserve)} it must keep back for its connections`
      : `${n(price)} for the renewal and about ${n(fee)} for the network fee`;
  return {
    body: `Your node's wallet needs about ${more} to renew.`,
    details:
      `${opening}Your node's wallet is short by ${fmtSats(short)}: it holds ${n(holds)}, and it needs ${needs}. ` +
      `Add at least ${fmtSats(short)}, and your node pays by itself once they confirm.${daily ? " Until then it tries once a day." : ""} ` +
      "Or pay from another wallet, but don't do both.",
  };
}

/** Nav-badge severity contributed by auto-pay state: amber for a pending price
 *  change or an active warning, blue for an info-only active alert, else null. */
export function autoPayBadgeSeverity(cfg: AutoPayConfig | null): BadgeSeverity | null {
  if (!cfg) return null;
  if (cfg.price_change_pending) return "amber";
  if (cfg.badge.highest_severity === "warning") return "amber";
  if (cfg.badge.highest_severity === "info") return "blue";
  return null;
}

const BADGE_RANK: Record<BadgeSeverity, number> = { blue: 1, amber: 2, orange: 3, red: 4 };

/** Combine the tier badge with the auto-pay badge severity, taking the higher
 *  severity (§7C — "highest-severity active signal"). */
export function combineBadges(
  tierBadge: BadgeDescriptor,
  apSeverity: BadgeSeverity | null,
): BadgeDescriptor {
  const tierSev = tierBadge.show ? tierBadge.severity ?? null : null;
  if (tierSev && apSeverity) {
    return { show: true, severity: BADGE_RANK[tierSev] >= BADGE_RANK[apSeverity] ? tierSev : apSeverity };
  }
  const sev = tierSev ?? apSeverity;
  return sev ? { show: true, severity: sev } : { show: false };
}

export interface BadgeDescriptor {
  show: boolean;
  severity?: BadgeSeverity;
}

/**
 * The Settings nav badge descriptor. Same input contract as bannerFor
 * (full status, not a pre-extracted tier) so the not-applicable filter
 * is tested once per descriptor.
 */
export function settingsBadgeFor(status: SubscriptionStatus | null): BadgeDescriptor {
  const tier = gatedTierOf(status);
  if (!tier) return { show: false };
  return { show: true, severity: SEVERITY_BY_TIER[tier].badge };
}
