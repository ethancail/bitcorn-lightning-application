import { db } from "../db";
import { getChannelMetrics } from "./treasury-channel-metrics";
import { ENV } from "../config/env";
import { isInSubscriptionScope } from "../subscription/lanePurpose";
import { getLndClosedChannels, type getLndChannels } from "../lightning/lnd";
import { deleteRebalanceCost, linkCostToTransaction } from "./treasury-rebalance-costs";

export type RotationCandidate = {
  channel_id: string;
  peer_pubkey: string;
  capacity_sats: number;
  local_sats: number;
  roi_ppm: number;
  net_fees_sats: number;
  rebalance_costs_sats: number;
  forwarded_volume_sats: number;
  payback_days: number | null;
  /** Higher = more urgent to rotate out. */
  rotation_score: number;
  reason: string;
};

export type RotationExecution = {
  id: number;
  channel_id: string;
  peer_pubkey: string;
  capacity_sats: number;
  local_sats: number;
  roi_ppm: number;
  reason: string;
  is_force_close: boolean;
  status: "requested" | "submitted" | "failed";
  closing_txid: string | null;
  error: string | null;
  created_at: number;
};

function buildReason(roiPpm: number, volume: number, paybackDays: number | null): string {
  const parts: string[] = [];
  if (roiPpm < 0) parts.push(`negative roi (${roiPpm} ppm)`);
  if (volume === 0) parts.push("no forwarding volume");
  if (paybackDays !== null && paybackDays > 365) parts.push(`payback ${Math.round(paybackDays)}d`);
  return parts.join("; ") || "low roi";
}

/** A member's node, now or once: tagged merchant or farmer, or with a subscription
 *  row. One who stopped paying counts too: the app tells them their connection
 *  stays open. */
function isMembersNode(pubkey: string): boolean {
  return (
    isInSubscriptionScope(pubkey) ||
    db.prepare("SELECT 1 FROM subscription WHERE member_pubkey = ?").get(pubkey.toLowerCase()) !== undefined
  );
}

/**
 * Returns channels that are candidates for rotation (closure + reallocation).
 *
 * Scoring:
 *   roi_ppm < 0          → +100  (losing money after rebalance costs)
 *   roi_ppm < -500       → +50   (heavily negative, additional penalty)
 *   forwarded_volume = 0 → +50   (idle channel, capital fully wasted)
 *   payback_days > 730   → +50   (>2yr payback)
 *   payback_days > 365   → +30   (>1yr payback)
 *
 * Excludes: inactive channels, the treasury channel, members' channels, channels
 * with score = 0.
 * Sorted by rotation_score descending.
 */
export function getRotationCandidates(): RotationCandidate[] {
  const metrics = getChannelMetrics();

  const candidates: RotationCandidate[] = [];

  for (const c of metrics) {
    // Skip inactive channels — can't cooperatively close them predictably
    if (!c.is_active) continue;

    // Never rotate the treasury channel
    if (ENV.treasuryPubkey && c.peer_pubkey === ENV.treasuryPubkey) continue;

    let score = 0;

    if (c.roi_ppm < 0) score += 100;
    if (c.roi_ppm < -500) score += 50;
    if (c.forwarded_volume_sats === 0) score += 50;
    if (c.payback_days !== null && c.payback_days > 730) score += 50;
    else if (c.payback_days !== null && c.payback_days > 365) score += 30;

    if (score === 0) continue;

    // The suggestion is about the treasury's own money in other hubs. Closing a
    // member's channel is the operator's own decision (Ethan, 2026-12-28).
    if (isMembersNode(c.peer_pubkey)) continue;

    candidates.push({
      channel_id: c.channel_id,
      peer_pubkey: c.peer_pubkey,
      capacity_sats: c.capacity_sats,
      local_sats: c.local_sats,
      roi_ppm: c.roi_ppm,
      net_fees_sats: c.net_fees_sats,
      rebalance_costs_sats: c.rebalance_costs_sats,
      forwarded_volume_sats: c.forwarded_volume_sats,
      payback_days: c.payback_days,
      rotation_score: score,
      reason: buildReason(c.roi_ppm, c.forwarded_volume_sats, c.payback_days),
    });
  }

  candidates.sort((a, b) => b.rotation_score - a.rotation_score);
  return candidates;
}

/** `costId`: the charge in the loss record for its fee, if there is one (migration 113). */
export function createRotationExecution(
  channelId: string,
  peerPubkey: string,
  capacitySats: number,
  localSats: number,
  roiPpm: number,
  reason: string,
  isForceClose: boolean,
  costId: number | null = null
): number {
  const result = db
    .prepare(
      `INSERT INTO treasury_rotation_executions
       (channel_id, peer_pubkey, capacity_sats, local_sats, roi_ppm,
        reason, is_force_close, status, closing_txid, error, created_at, cost_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'requested', NULL, NULL, ?, ?)`
    )
    .run(channelId, peerPubkey, capacitySats, localSats, roiPpm, reason, isForceClose ? 1 : 0, Date.now(), costId);
  return Number(result.lastInsertRowid);
}

export function updateRotationExecution(
  id: number,
  status: "submitted" | "failed",
  closingTxid?: string | null,
  error?: string | null
): void {
  db.prepare(
    `UPDATE treasury_rotation_executions
     SET status = ?, closing_txid = ?, error = ?
     WHERE id = ?`
  ).run(status, closingTxid ?? null, error ?? null, id);
}

const HOUR_MS = 60 * 60 * 1000;

/**
 * Settle the closes with a charge in the loss record that the app didn't see the
 * end of, because it stopped. After an hour LND says what became of each:
 *
 *   open and working      → it never started: the charge goes.
 *                           LND stops new payments over a channel before it sends
 *                           its closing message, for good and across restarts, and
 *                           lists it as not active from then on (0.20.1, link.go
 *                           eligibleToForward and PreviouslySentShutdown).
 *   open, not working     → LND may be closing it, or the other side is away: asked again.
 *   not among the open    → it closed, and whoever closed it, this node opened it and
 *                           pays: the charge stays, under the closing transaction
 *                           when LND names it (a force close's fee is exact already).
 *
 * ⚠ Only closes from before this start of the app: a cooperative close waits for the
 * other side without a limit (closeTreasuryChannel), so one from now may still end.
 *
 * @param open - the open channels this sync round read from LND
 */
export async function settleStaleRotations(
  open: Awaited<ReturnType<typeof getLndChannels>>["channels"]
): Promise<void> {
  const stale = db
    .prepare(
      `SELECT id, channel_id, is_force_close, cost_id FROM treasury_rotation_executions
       WHERE status = 'requested' AND cost_id IS NOT NULL AND created_at < ? ORDER BY id`
    )
    .all(Date.now() - Math.max(HOUR_MS, process.uptime() * 1000)) as Array<{
    id: number; channel_id: string; is_force_close: number; cost_id: number;
  }>;
  for (const row of stale) {
    const channel = open.find((c) => c.id === row.channel_id);
    if (channel) {
      if (!channel.is_active) continue;
      deleteRebalanceCost(row.cost_id);
      updateRotationExecution(row.id, "failed", null, "not finished after an hour, and LND still has the channel open");
      continue;
    }
    const closed = (await getLndClosedChannels()).channels.find((c) => c.id === row.channel_id);
    const txid = closed?.close_transaction_id;
    if (txid && !row.is_force_close) linkCostToTransaction(row.cost_id, txid);
    updateRotationExecution(row.id, "submitted", txid);
  }
}

export function getRotationExecutions(limit: number = 50): RotationExecution[] {
  return db
    .prepare(
      `SELECT id, channel_id, peer_pubkey, capacity_sats, local_sats, roi_ppm,
              reason, is_force_close, status, closing_txid, error, created_at
       FROM treasury_rotation_executions
       ORDER BY created_at DESC
       LIMIT ?`
    )
    .all(limit) as RotationExecution[];
}
