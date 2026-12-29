/**
 * Role-aware recommendation engine.
 *
 * Given a channel classification (objective balance data + channel role)
 * and loop availability, computes the recommended action.
 *
 * Decision model by role:
 *
 *   MERCHANT (send-first channel — member funded, sends payments through treasury)
 *     healthy:              outbound capacity sufficient, no action
 *     low outbound:         member local < 30%, recommend Loop In
 *     depleted:             member local < 15%, recommend Loop In urgently
 *     structurally undersized: capacity below recommended OR repeated exhaustion → upgrade
 *
 *   FARMER (receive-first channel — earns through treasury)
 *     healthy:              receiving capacity sufficient, no action
 *     getting full:         member local > 70%, recommend Loop Out
 *     full:                 member local > 85%, recommend Loop Out urgently
 *     structurally undersized: capacity below recommended OR repeated filling → upgrade
 *
 *   UNKNOWN (role not yet set)
 *     Generic balanced guidance — prompts user to set their role.
 *
 * Important: Loop In does NOT directly edit the channel. It adds Lightning
 * liquidity from outside, restoring the merchant's ability to keep sending.
 * Close/reopen is NOT the standard maintenance path — only for structural undersizing.
 */

import { db } from "../db";
import type { ChannelClassification, ChannelRole } from "./channelClassifier";
import type { LoopAvailability } from "./loopAvailability";
import { effectiveLimits, type LoopTermsLike } from "../swaps/effectiveLimits";
import { advisorMinimumSats } from "./advisorMinimum";

// ─── Types ───────────────────────────────────────────────────────────────────

export type RecommendedAction =
  | "none"
  | "loop_out"
  | "loop_in"
  | "channel_upgrade"
  | "manual_recovery"
  | "set_role";

export interface LiquidityRecommendation {
  action: RecommendedAction;
  suggestedAmountSats: number | null;
  projectedMemberLocalPct: number | null;
  reason: string;
  urgency: "none" | "low" | "medium" | "high";
  loopAvailable: boolean;
  /** A farmer's channel_upgrade only: the connection is full and a withdrawal
   *  is possible now, so the reason says to withdraw. The My Channels card
   *  reads it, so the two places say the same. */
  withdrawNow?: boolean;
  generatedAt: number;
}

// ─── Config ──────────────────────────────────────────────────────────────────

interface RecommendationConfig {
  targetMidPct: number;
  minLoopSats: number;
  maxLoopSats: number;
  floorSats: number;
  // Drive-mode P3 (R40(2)): the merchant/farmer "recommended capacity" is the
  // one formula's live size (advisorMinimum.ts). 032's stored
  // merchant_recommended_capacity_sat / farmer_recommended_capacity_sat are
  // no longer read — their seeded 2,000,000 / 1,000,000 would outrank any code
  // default. Nor is 028's min_channel_capacity_sat.
}

function getConfig(): RecommendationConfig {
  const row = db
    .prepare("SELECT * FROM member_liquidity_advisor_config WHERE id = 1")
    .get() as any;

  return {
    targetMidPct: row?.target_mid_pct ?? 0.50,
    minLoopSats: row?.min_loop_sats ?? 50_000,
    maxLoopSats: row?.max_loop_sats ?? 2_000_000,
    floorSats: row?.floor_sats ?? 10_000,
  };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function fmt(sats: number): string {
  return sats.toLocaleString();
}

/**
 * Human phrase for how long the channel has stayed non-healthy.
 *
 * consecutiveNonHealthyRuns advances once per 15-minute scheduler run (the
 * only persist site — see advisorScheduler.ts and the 2026-07-09 counter
 * fix), so runs ≈ runs × 15 minutes of sustained state. Members shouldn't
 * read "N consecutive runs" (scheduler jargon); they get a duration. The
 * "more than a day" cap keeps legacy inflated counters (rows written before
 * the counter fix) from rendering absurd durations.
 */
export function describeSustainedRuns(runs: number): string {
  const minutes = runs * 15;
  if (minutes <= 60) return `about ${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `about ${hours} hour${hours === 1 ? "" : "s"}`;
  return "more than a day";
}

/** loopAvailability's terms, in the shape effectiveLimits takes. */
function termsOf(t: { minSats: number; maxSats: number } | null): LoopTermsLike | null {
  return t ? { min_swap_amount: t.minSats, max_swap_amount: t.maxSats } : null;
}

// ─── Loop-unavailability copy, one sentence per daemon state ────────────────
//
// THREE DAEMON STATES, FOUR COPY CASES — the distinction that must not
// collapse. The two sentences here cover the daemon-down states and are
// role-independent; the fourth case (daemon UP, only the terms fetch failed) is
// reached after `loopDaemonRunning` is already true and keeps its own
// role-specific sentence at each site below, unchanged. Mapping three daemon
// states onto the two ternary arms that used to be here would collapse it.
//
// Shared consts rather than literals at each site so the two role sites cannot
// drift apart; the branch itself stays inline at both, where it is readable.
//
// ⚠ WHAT THESE REPLACED, AND WHY THE CLAIM WAS FALSE. Both sites used to
// assert that the Loop software was absent from the node — as a flat statement
// of fact — whenever the daemon failed to answer, whatever the cause. loopd has
// shipped on every node since v1.8.4, so nothing about it is optional and that
// assertion was untrue on every node that ever rendered it; most visibly on the
// one whose LND cert had just expired, where the daemon was present, running,
// and simply unable to reach LND.
//
// The banned phrasings are described here rather than quoted, deliberately.
// This arc's done-when greps the whole file for them and permits a hit in no
// location — not in copy, not in a fixture, and not in a comment explaining
// what was removed, which would otherwise satisfy a count-based query while
// leaving the words on the page.

/**
 * `credentials_absent`. Says "yet" and not "not set up" deliberately: loopd
 * deletes and regenerates the Loop macaroon on first start, and
 * start-to-listening measured 120ms/135ms on a Pi 5, so a filesystem check
 * racing a container restart sees this state on a perfectly healthy node.
 * Permanent-sounding copy would be false ~200ms later. D3 permits the
 * permanence claim; these grounds are why it is not taken.
 */
const LOOP_CREDENTIALS_ABSENT = "Loop isn't ready on this node yet.";

/**
 * `unreachable`. Asserts NO cause, per D3 — and that is a constraint, not
 * reticence. An expired or rotated LND cert lands in this state, and the cert
 * notice already owns that fault's cause and remediation on the same dashboard
 * in the same poll cycle (index.ts → certExpiryNotice.ts → MemberDashboard).
 * The advisor states the state; the cert notice explains the cause. No gRPC
 * codes and no daemon internals either — the standing member-copy register ban.
 */
const LOOP_UNREACHABLE = "Loop isn't responding right now.";

/**
 * The end of a channel_upgrade reason (member-first-run-ui slice 5,
 * ruling (7)): the app can't make a connection bigger yet, so the advice to
 * "open a larger channel" is gone. The same words as the web's My Channels
 * hint (slice 2). Member text says "connection", never "channel".
 */
export const UPGRADE_COMING_SOON = "Making your connection bigger is coming soon.";

/**
 * The end instead for a farmer whose connection is full and who can withdraw
 * now (Ethan, 2026-12-28): something they can act on. The same words as the
 * web's My Channels card.
 */
const WITHDRAW_INSTEAD = "Withdraw to make room to receive more.";

/** Full or nearly full, as the classifier says it. */
export function isFilling(c: ChannelClassification): boolean {
  return c.state === "send_heavy" || c.state === "send_saturated";
}

// ─── Role: UNKNOWN ──────────────────────────────────────────────────────────

function recommendUnknown(
  c: ChannelClassification,
  _loop: LoopAvailability,
  _cfg: RecommendationConfig,
): LiquidityRecommendation {
  const now = Date.now();

  if (c.state === "healthy") {
    return {
      action: "set_role",
      suggestedAmountSats: null,
      projectedMemberLocalPct: null,
      reason:
        "Channel is balanced. Set your channel role (merchant or farmer) in Settings " +
        "to get tailored liquidity recommendations.",
      urgency: "none",
      loopAvailable: false,
      generatedAt: now,
    };
  }

  // Non-healthy but no role — still prompt to set role with context
  const localPctDisplay = Math.round(c.memberLocalPct * 100);
  const highLocal = c.memberLocalPct >= 0.70;
  return {
    action: "set_role",
    suggestedAmountSats: null,
    projectedMemberLocalPct: null,
    // Member-facing copy per decisions/2026-07-09-ui-vocabulary-canonical-terms.md
    // (F2 pass): plain language, no "outbound capacity" on member surfaces.
    reason: highLocal
      ? `Your channel is ${localPctDisplay}% on your side. If you are a merchant, that means ` +
        `plenty of room to send. If you are a farmer, your channel is filling up. ` +
        `Set your channel role in Settings for accurate recommendations.`
      : `Your channel is ${localPctDisplay}% on your side. If you are a merchant, your room ` +
        `to send is getting low. If you are a farmer, you have room to receive. ` +
        `Set your channel role in Settings for accurate recommendations.`,
    urgency: c.urgency,
    loopAvailable: false,
    generatedAt: now,
  };
}

// ─── Role: MERCHANT ─────────────────────────────────────────────────────────

function recommendMerchant(
  c: ChannelClassification,
  loop: LoopAvailability,
  cfg: RecommendationConfig,
): LiquidityRecommendation {
  const now = Date.now();
  const localPct = c.memberLocalPct;

  // ── Structurally undersized? ──────────────────────────────────────────
  // Capacity below recommended minimum OR repeated depletion (3+ exhaustion runs)
  // The minimum is the one formula's, for the member's strategy (R40(2));
  // null (no rate, or no synced commitment fee) makes no size claim.
  const minSize = advisorMinimumSats("merchant", c, loop);
  const undersized = minSize != null && c.capacitySat < minSize;
  const repeatedDepletion = c.consecutiveNonHealthyRuns >= 3 &&
    (c.state === "receive_heavy" || c.state === "receive_exhausted");

  if (undersized || repeatedDepletion) {
    // member-first-run-ui slice 5: the farmer warning's pattern (ruling (7)),
    // applied here as the brief directs — "connection", not "channel", and no
    // advice to open a larger one, which the app can't do yet.
    const reason = undersized
      ? `Your connection (${fmt(c.capacitySat)} sats) is smaller than we recommend for a merchant ` +
        `(${fmt(minSize!)} sats). ${UPGRADE_COMING_SOON}`
      : `Your sending balance has stayed low for ${describeSustainedRuns(c.consecutiveNonHealthyRuns)}. ` +
        `This usually means your connection is too small for your payment volume. ` +
        UPGRADE_COMING_SOON;
    return {
      action: "channel_upgrade",
      suggestedAmountSats: minSize,
      projectedMemberLocalPct: null,
      reason,
      urgency: c.urgency === "none" ? "low" : c.urgency,
      loopAvailable: false,
      generatedAt: now,
    };
  }

  // ── Healthy — outbound capacity sufficient ────────────────────────────
  // For merchants, send_heavy/send_saturated (high local) is GOOD — they have outbound.
  // healthy + send_heavy + send_saturated are all fine for merchants.
  if (localPct >= 0.30) {
    return {
      action: "none",
      suggestedAmountSats: null,
      projectedMemberLocalPct: null,
      reason: "Your sending balance is healthy — ready to pay.",
      urgency: "none",
      loopAvailable: loop.loopDaemonRunning,
      generatedAt: now,
    };
  }

  // ── Low outbound (local < 30%) → Loop In ──────────────────────────────
  const depleted = localPct < 0.15;
  const stateLabel = depleted
    ? "You're almost out of sending balance"
    : "Your sending balance is running low";

  const targetSat = Math.round(c.capacitySat * cfg.targetMidPct);
  let amount = targetSat - c.memberLocalSat;

  // The effective limits — the stricter of loopd's terms and the env limits,
  // or the env limits when loopd is down (drive-mode P1 item 6, finding 5).
  const loopInLimits = effectiveLimits("loop_in", termsOf(loop.loopInTerms));
  const loopInMinSats = loopInLimits.min_sats;
  const loopInFeasible = loop.loopInAvailable && c.capacitySat >= loopInMinSats;

  if (loopInFeasible && loop.loopInTerms) {
    amount = Math.max(amount, loopInLimits.min_sats);
    amount = Math.min(amount, loopInLimits.max_sats);
    amount = Math.min(amount, cfg.maxLoopSats);

    const projectedLocal = c.memberLocalSat + amount;
    const projectedPct = c.capacitySat > 0 ? projectedLocal / c.capacitySat : 0;

    return {
      action: "loop_in",
      suggestedAmountSats: amount,
      projectedMemberLocalPct: Math.round(projectedPct * 10000) / 100,
      // "Top Up" = the canonical merchant name for Loop In (Knot 2).
      reason:
        `${stateLabel}. Top up to keep paying — it moves funds from your ` +
        `Bitcoin balance into your channel.`,
      urgency: depleted ? "high" : c.urgency,
      loopAvailable: true,
      generatedAt: now,
    };
  }

  // Loop In not available — manual recovery
  const noLoopReason = !loop.loopDaemonRunning
    ? loop.unavailableReason === "credentials_absent"
      ? LOOP_CREDENTIALS_ABSENT
      : LOOP_UNREACHABLE
    : // Fourth case: the daemon is UP and only the terms fetch failed
      // (loopAvailability.ts logs why). Already honest, unchanged.
      "Top Up is currently unavailable.";

  return {
    action: "manual_recovery",
    suggestedAmountSats: null,
    projectedMemberLocalPct: null,
    // No Top Up advice here: this branch is the one where Top Up can't be used,
    // and noLoopReason says so.
    reason: `${stateLabel}. To restore your ability to pay, open a new channel. ${noLoopReason}`,
    urgency: depleted ? "high" : c.urgency,
    loopAvailable: false,
    generatedAt: now,
  };
}

// ─── Role: FARMER ───────────────────────────────────────────────────────────

function recommendFarmer(
  c: ChannelClassification,
  loop: LoopAvailability,
  cfg: RecommendationConfig,
  canWithdraw: boolean,
): LiquidityRecommendation {
  const now = Date.now();
  const localPct = c.memberLocalPct;

  // ── Structurally undersized? ──────────────────────────────────────────
  // The minimum is the one formula's, for the member's strategy (R40(2));
  // null (no rate, or no synced commitment fee) makes no size claim.
  const minSize = advisorMinimumSats("farmer", c, loop);
  const undersized = minSize != null && c.capacitySat < minSize;
  const repeatedFilling = c.consecutiveNonHealthyRuns >= 3 && isFilling(c);

  if (undersized || repeatedFilling) {
    // member-first-run-ui slice 5, ruling (7): the dashboard's Your-earnings
    // warning, verbatim. The repeated-filling form takes the same pattern.
    const withdrawNow = canWithdraw && isFilling(c);
    const ending = withdrawNow ? WITHDRAW_INSTEAD : UPGRADE_COMING_SOON;
    const reason = undersized
      ? `Your connection (${fmt(c.capacitySat)} sats) is smaller than we recommend for a farmer ` +
        `(${fmt(minSize!)} sats). ${ending}`
      : `Your connection has been full or nearly full for ${describeSustainedRuns(c.consecutiveNonHealthyRuns)}. ` +
        `This usually means it's too small for your earnings flow. ` +
        ending;
    return {
      action: "channel_upgrade",
      suggestedAmountSats: minSize,
      projectedMemberLocalPct: null,
      reason,
      urgency: c.urgency === "none" ? "low" : c.urgency,
      loopAvailable: false,
      withdrawNow,
      generatedAt: now,
    };
  }

  // ── Healthy — receiving capacity sufficient ───────────────────────────
  // For farmers, receive_heavy/receive_exhausted (low local) is GOOD — room to earn.
  // healthy + receive_heavy + receive_exhausted are all fine for farmers.
  if (localPct <= 0.70) {
    return {
      action: "none",
      suggestedAmountSats: null,
      projectedMemberLocalPct: null,
      reason: "You have room to receive — ready to earn.",
      urgency: "none",
      loopAvailable: loop.loopDaemonRunning,
      generatedAt: now,
    };
  }

  // ── Getting full / full (local > 70%) → Loop Out ──────────────────────
  const full = localPct >= 0.85;
  const stateLabel = full
    ? "Your channel is nearly full — almost no room left to receive"
    : "Your channel is filling up";

  const targetSat = Math.round(c.capacitySat * cfg.targetMidPct);
  let amount = c.memberLocalSat - targetSat;

  // The effective limits (drive-mode P1 item 6, finding 5), as for Loop In.
  const loopOutLimits = effectiveLimits("loop_out", termsOf(loop.loopOutTerms));
  const loopOutMinSats = loopOutLimits.min_sats;
  const loopOutFeasible = loop.loopOutAvailable && c.capacitySat >= loopOutMinSats;

  if (loopOutFeasible && loop.loopOutTerms) {
    amount = Math.max(amount, loopOutLimits.min_sats);
    amount = Math.min(amount, loopOutLimits.max_sats);
    amount = Math.min(amount, cfg.maxLoopSats);
    amount = Math.min(amount, c.memberLocalSat - cfg.floorSats);

    if (amount <= 0 || amount > c.memberLocalSat - cfg.floorSats) {
      return {
        action: "manual_recovery",
        suggestedAmountSats: null,
        projectedMemberLocalPct: null,
        reason:
          `${stateLabel}, but your balance is too small to withdraw. ` +
          "Send a payment to make room to receive.",
        urgency: full ? "high" : c.urgency,
        loopAvailable: true,
        generatedAt: now,
      };
    }

    const projectedLocal = c.memberLocalSat - amount;
    const projectedPct = c.capacitySat > 0 ? projectedLocal / c.capacitySat : 0;

    return {
      action: "loop_out",
      suggestedAmountSats: amount,
      projectedMemberLocalPct: Math.round(projectedPct * 10000) / 100,
      // "Withdraw" = the canonical farmer name for Loop Out (Knot 2).
      reason:
        `${stateLabel}. Withdraw to move earnings to your Bitcoin balance ` +
        `and make room to receive more.`,
      urgency: full ? "high" : c.urgency,
      loopAvailable: true,
      generatedAt: now,
    };
  }

  // Loop Out not available — manual recovery
  const noLoopReason = !loop.loopDaemonRunning
    ? loop.unavailableReason === "credentials_absent"
      ? LOOP_CREDENTIALS_ABSENT
      : LOOP_UNREACHABLE
    : // Fourth case: the daemon is UP and only the terms fetch failed
      // (loopAvailability.ts logs why). Already honest, unchanged.
      "Withdrawals are currently unavailable.";

  return {
    action: "manual_recovery",
    suggestedAmountSats: null,
    projectedMemberLocalPct: null,
    reason:
      `${stateLabel}. Withdraw earnings from the Withdraw page, or ` +
      `send a payment to make room. ${noLoopReason}`,
    urgency: full ? "high" : c.urgency,
    loopAvailable: false,
    generatedAt: now,
  };
}

// ─── Main dispatch ──────────────────────────────────────────────────────────

/** canWithdraw: whether a withdrawal is possible now (liquidityAdvisorRoutes.ts
 *  asks); it changes only the end of a farmer's channel_upgrade reason. */
export function computeRecommendation(
  classification: ChannelClassification,
  loopAvailability: LoopAvailability,
  canWithdraw = false,
): LiquidityRecommendation {
  const cfg = getConfig();

  switch (classification.channelRole) {
    case "merchant":
      return recommendMerchant(classification, loopAvailability, cfg);
    case "farmer":
      return recommendFarmer(classification, loopAvailability, cfg, canWithdraw);
    default:
      return recommendUnknown(classification, loopAvailability, cfg);
  }
}
