// Whether this member is entitled to the stablecoin rail, as data.
//
// Follows the subscriptionBanner.ts mold: the per-tier mapping is the
// unit-tested surface and the components stay thin renderers. Both rail-gating
// surfaces (the notice on the Stablecoin page and the dashboard's link card)
// read from this ONE function so they cannot drift.
//
// ⚠ THIS IS NOT ENFORCEMENT. Enforcement is the Worker's `full`-scope gate on
// /base/{contract-state,balance,events} (cloudflare-worker/src/index.ts). This
// module decides only what the UI SAYS. A member who ignores it reaches the page
// anyway and simply finds no data, because the sync loop's Worker reads 403.
//
// The entitlement boundary is exactly the tier→scope boundary: `current` mints a
// full-scope token, every other tier mints payment-scope. So `gatedTierOf` —
// already the tested tier filter behind the dashboard banner and nav badge — is
// reused verbatim rather than re-deriving the same four-tier list here.
//
// NO PRE-PAYMENT ACCESS. A never-paid node is `prepay` from its first status
// read (membership-gating D1 removed migration 042's fresh grace), so
// gatedTierOf returns "prepay" and this module reports `gated`. A node reaches
// the rail only once its tier is `current`: paid, or inside the renewal grace
// after paid_through.

import type { SubscriptionStatus } from "../api/client";
import { gatedTierOf, type GatedTier } from "../components/subscriptionBanner";

export type RailAccess =
  /** Tier `current` (paid, or inside the renewal grace) — full scope. */
  | { kind: "entitled" }
  /** A payment-scope tier. The Worker refuses this member's rail reads. */
  | { kind: "gated"; tier: GatedTier }
  /**
   * Status not yet fetched, or not applicable to this node (the treasury,
   * external peer, no channel, no subscription row yet).
   *
   * FAILS OPEN ON PURPOSE. `useSubscriptionStatus` starts null and polls at 60s,
   * so gating on unknown would blink the rail out of the nav for up to a minute
   * on every load for perfectly healthy paying members. Since this module is
   * cosmetic and the Worker is the real gate, the safe direction here is to show
   * the surface and let the data (or the notice) speak. Matches the
   * "absence over noise" convention in subscriptionBanner.ts.
   */
  | { kind: "unknown" };

export function railAccessFor(status: SubscriptionStatus | null): RailAccess {
  if (!status || status.applicable !== true) return { kind: "unknown" };
  const tier = gatedTierOf(status);
  return tier ? { kind: "gated", tier } : { kind: "entitled" };
}

/** True only for a positively-known gated tier — the single condition both the
 *  send form and the submit guard branch on. */
export function isRailGated(status: SubscriptionStatus | null): boolean {
  return railAccessFor(status).kind === "gated";
}

/**
 * Whether the dashboard's "Link your Base wallet" card is hidden. A `prepay`
 * member sees it: linking moves no money and is local, so they can do it while
 * the membership payment confirms. The menu entry is never hidden: a lapsed
 * member keeps it, so they can see why sending is paused (Ethan, 2026-12-22).
 * Sending stays gated (isRailGated, the submit guard and the Worker).
 */
export function isLinkWalletCardHidden(status: SubscriptionStatus | null): boolean {
  const access = railAccessFor(status);
  return access.kind === "gated" && access.tier !== "prepay";
}

export interface RailGateNotice {
  render: boolean;
  headline?: string;
  body?: string;
  /** The label of the button to Settings. */
  action?: string;
}

/**
 * Copy for the "subscription required" notice on the Stablecoin page.
 *
 * WHY THIS EXISTS SEPARATELY FROM THE STALENESS BANNER: before gating, a member
 * whose Worker reads were refused saw only the red "Settlement data is
 * significantly out of date" banner. With gating deliberately on, that message
 * is actively wrong — the data is not stale, the member is not entitled. These
 * two causes must never render as the same thing, so the page suppresses the
 * staleness banner whenever this notice renders.
 *
 * Deliberately says nothing about *balances being unavailable* as a loss of
 * funds: the rail is non-custodial. The honest framing is that Bitcorn's view
 * lapsed, not the member's money — so the copy points at what's actually gone
 * (history and balance display) and what isn't (the USDC itself).
 *
 * `wallet`: on a node that offers the BitCorn wallet, whether one is linked. That one can move money out without a membership,
 * and only making a new one waits for it.
 */
export function railGateNoticeFor(status: SubscriptionStatus | null, wallet: "linked" | "offered" | null = null): RailGateNotice {
  const access = railAccessFor(status);
  if (access.kind !== "gated") return { render: false };

  if (access.tier === "prepay") {
    // Never paid: nothing was ever running, so "paused" would be a lie.
    if (wallet === "offered") return { render: true, body: "You can make your wallet once your membership is active.", action: "Activate membership" };
    return {
      render: true,
      body:
        "Activate your membership to send and to buy. You can link your wallet now, while your " +
        "payment confirms.",
      action: "Activate membership",
    };
  }
  if (wallet === "linked") {
    return {
      render: true,
      headline: "Your membership has lapsed, so you can't pay people from here",
      body: "Your money is still yours, and you can move it out any time.",
      action: "Renew membership",
    };
  }
  return {
    render: true,
    headline: "Sending is paused because your membership has lapsed",
    body:
      "Your USDC is still yours, in your own wallet. Renew to send, to buy, and to see new " +
      "payments here.",
    // "new payments": already-ingested ones are served from the local DB and
    // keep rendering for a lapsed member.
    action: "Renew membership",
  };
}
