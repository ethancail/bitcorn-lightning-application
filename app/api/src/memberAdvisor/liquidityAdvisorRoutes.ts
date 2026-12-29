/**
 * Member liquidity advisor API route handlers.
 * These run on the member node only — reading local LND channel state.
 */

import {
  classifyTreasuryChannel,
  getAdvisorConfig,
  getClassificationHistory,
  type ChannelClassification,
  type ChannelRole,
} from "./channelClassifier";
import { checkLoopAvailability, type LoopAvailability } from "./loopAvailability";
import { computeRecommendation, isFilling, type LiquidityRecommendation } from "./recommendationEngine";
import { loopAlertsFor, type LoopAlerts } from "./loopAlert";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface LiquidityStatusResponse {
  /**
   * The member's DECLARED role, as stored (PATCH /api/liquidity/config),
   * whether or not the treasury channel is active (SH9). `classification`
   * is null while that channel is inactive, so a role read only from
   * classification.channelRole vanished then and the shell fell back to the
   * farmer nav. Same value as classification.channelRole when that exists.
   */
  channelRole: ChannelRole;
  classification: ChannelClassification | null;
  recommendation: LiquidityRecommendation | null;
  loopAvailability: LoopAvailability;
  /**
   * drive-mode P2 item 6: the member-facing Loop alert per direction, its
   * sentence rendered here (loopAlert.ts) so `loopAvailability.unavailableReason`
   * stays API-internal (2026-09-02 D2(b), kept by R27(2)). Null per direction
   * when that direction is available. Present with or without a classification.
   */
  loopAlert: LoopAlerts;
}

export interface LiquidityHistoryResponse {
  history: ChannelClassification[];
}

// ─── Can this member withdraw now? ───────────────────────────────────────────

/** The Withdraw page's own answer (its balance, Loop's least amount, the daily
 *  limit and today's fee), so the advice never sends a member to a page that
 *  says nothing can move. false when it can't be read. */
async function canWithdrawNow(): Promise<boolean> {
  try {
    // Loaded here, as loopAvailability.ts does: the advisor's module does not
    // pull in the Lightning clients.
    const [{ getNodeInfo }, { getSwapOptions }] = await Promise.all([import("../api/read"), import("../swaps/swapOptions")]);
    const node = getNodeInfo();
    return node != null && (await getSwapOptions("loop_out", node.pubkey)).state === "ok";
  } catch {
    return false;
  }
}

// ─── Route handlers ──────────────────────────────────────────────────────────

/** GET /api/liquidity/status — current classification + recommendation.
 *
 *  READ-ONLY by design (counter-defect fix, 2026-07-09): this handler computes
 *  a fresh classification for display but does NOT persist it. Persisting here
 *  made every poll of this endpoint advance consecutiveNonHealthyRuns — the
 *  member shell polls every 15s, so the "3 consecutive runs" escalation to
 *  channel_upgrade (designed for the 15-MINUTE scheduler cadence, i.e. ~45 min
 *  of sustained depletion — see advisorScheduler.ts header) fired within ~45
 *  seconds, giving depleted members wrong open-a-bigger-channel advice. The
 *  15-min scheduler (advisorScheduler.ts runOnce) is the ONLY persist site.
 */
export async function getLiquidityStatus(): Promise<LiquidityStatusResponse> {
  const classification = classifyTreasuryChannel();
  const loopAvailability = await checkLoopAvailability();
  const channelRole = getAdvisorConfig().channelRole;
  const loopAlert = loopAlertsFor(loopAvailability);

  if (!classification) {
    return {
      channelRole,
      classification: null,
      recommendation: null,
      loopAvailability,
      loopAlert,
    };
  }

  let recommendation = computeRecommendation(classification, loopAvailability);
  // Asked only where the answer changes the text: it costs a Loop quote (cached
  // about a minute), and this endpoint is polled.
  if (
    recommendation.action === "channel_upgrade" && channelRole === "farmer" &&
    isFilling(classification) && loopAvailability.loopOutAvailable && (await canWithdrawNow())
  ) {
    recommendation = computeRecommendation(classification, loopAvailability, true);
  }

  return {
    channelRole,
    classification,
    recommendation,
    loopAvailability,
    loopAlert,
  };
}

/** GET /api/liquidity/history — classification history for trend display. */
export function getLiquidityHistory(channelId: string, limit?: number): LiquidityHistoryResponse {
  const history = getClassificationHistory(channelId, limit ?? 20);
  return { history };
}
