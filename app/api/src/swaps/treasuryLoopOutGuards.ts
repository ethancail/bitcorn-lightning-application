// The limits on the treasury's manual Loop Out (Ethan's ruling, 2026-12-22):
// the ones the automatic rebalance has (lightning/rebalance-loop.ts), read from
// the same settings, plus a floor and a daily amount limit.
//
//   daily_amount_limit     ENV.treasuryMaxDailyLoopOutSat. OFF until it is set:
//                          no number has been ruled.
//   daily_loss_cap         capital policy max_daily_loss_sats, over the swap's
//                          fees (swap + miner; the prepay is principal).
//   channel_unavailable    the channel is active on this node, as in
//                          checkLoopOutPreconditions step 1.
//   swap_in_flight         no other manual swap is running on the channel, as
//                          autoLoopOutRebalance skips such channels.
//   channel_half_capacity  at most 50% of the channel's capacity, as in step 3.
//   channel_floor          the channel keeps ENV.swapTreasuryEgressReserveSat.
//
// Loop's own terms and the 15% fee check are checkTreasuryLoopOutPolicy's; the
// fee-rate check and the route probe are initiateSwap's, for every swap.
//
// Reads only. The quote route shows the answer before the operator confirms;
// initiateSwap enforces it, whichever route the swap came by.

import { db } from "../db";
import { ENV } from "../config/env";
import { getLndChannels } from "../lightning/lnd";
import { assertDailyLossCapNotExceeded, DailyLossCapError } from "../utils/loss-cap";
import { ceilingsFor } from "./swapCeilings";
import type { SwapRefusalCode } from "./swapRefusal";
import type { SwapRequest } from "./swapService";

export type TreasuryLoopOutVerdict =
  /** The channels the swap may leave by, fullest first: the chosen one, or
   *  with none chosen every channel that passes. Never empty. */
  | { ok: true; channelIds: string[] }
  | { ok: false; code: SwapRefusalCode; reason: string };

const sats = (n: number) => `${n.toLocaleString("en-US")} sats`;

/** Loop Out sats in the last 24 hours, manual and automatic, without this
 *  swap's own row. */
function loopedOutTodaySat(ownId: string): number {
  const since = Date.now() - 86_400_000;
  const manual = db.prepare(`
    SELECT COALESCE(SUM(amount_sat), 0) AS v FROM swap_requests
    WHERE role = 'treasury' AND swap_type = 'loop_out' AND created_at >= ? AND id != ?
      AND status IN ('initiating', 'initiated', 'executing', 'confirming', 'completed')
  `).get(since, ownId) as { v: number };
  const automatic = db.prepare(`
    SELECT COALESCE(SUM(tokens), 0) AS v FROM treasury_rebalance_executions
    WHERE type = 'loop_out' AND created_at >= ? AND status IN ('requested', 'submitted', 'succeeded')
  `).get(since) as { v: number };
  return manual.v + automatic.v;
}

function channelsWithRunningSwap(ownId: string): Set<string> {
  const rows = db.prepare(`
    SELECT DISTINCT channel_id FROM swap_requests
    WHERE role = 'treasury' AND swap_type = 'loop_out' AND channel_id IS NOT NULL AND id != ?
      AND status IN ('initiated', 'executing', 'confirming')
  `).all(ownId) as Array<{ channel_id: string }>;
  return new Set(rows.map((r) => r.channel_id));
}

export async function checkTreasuryLoopOutGuards(req: SwapRequest): Promise<TreasuryLoopOutVerdict> {
  const amount = req.amount_sat;

  const dailyLimit = ENV.treasuryMaxDailyLoopOutSat;
  if (dailyLimit !== null) {
    const used = loopedOutTodaySat(req.id);
    if (used + amount > dailyLimit) {
      return {
        ok: false,
        code: "daily_amount_limit",
        reason:
          `Daily Loop Out limit: ${sats(dailyLimit)} in 24 hours. ${sats(used)} are already used, ` +
          `so there is room for ${sats(Math.max(0, dailyLimit - used))}. This swap is ${sats(amount)}.`,
      };
    }
  }

  try {
    assertDailyLossCapNotExceeded(req.quoted_fee_sat ?? 0);
  } catch (e) {
    if (e instanceof DailyLossCapError) return { ok: false, code: "daily_loss_cap", reason: e.message };
    throw e;
  }

  // The most that can leave the channel: the amount, the swap fee and both
  // routing ceilings. The miner fee is taken from the on-chain side.
  const c = ceilingsFor(req);
  const mostLeaving =
    amount + (c?.max_swap_fee_sat ?? 0) + (c?.max_swap_routing_fee_sat ?? 0) + (c?.max_prepay_routing_fee_sat ?? 0);
  const floor = ENV.swapTreasuryEgressReserveSat;
  const running = channelsWithRunningSwap(req.id);

  const { channels } = await getLndChannels();
  const considered = (channels as any[])
    .filter((ch) => ch.is_active && (!req.channel_id || ch.id === req.channel_id))
    .map((ch) => {
      const half = Math.floor(ch.capacity * 0.5);
      const aboveFloor = Math.max(0, ch.local_balance - floor - (mostLeaving - amount));
      const room = running.has(ch.id) ? 0 : Math.min(half, aboveFloor);
      return { id: ch.id as string, local: ch.local_balance as number, half, aboveFloor, room };
    });
  if (considered.length === 0) {
    return {
      ok: false,
      code: "channel_unavailable",
      reason: req.channel_id
        ? `Channel ${req.channel_id} is not active on this node. Pick another channel and get a new quote.`
        : "This node has no active channel to send from.",
    };
  }

  const passing = considered.filter((ch) => ch.room >= amount).sort((a, b) => b.local - a.local);
  if (passing.length > 0) return { ok: true, channelIds: passing.map((ch) => ch.id) };

  // None passes: explain the one that comes closest.
  const best = considered.reduce((a, b) => (b.room > a.room ? b : a));
  const most = `The most channel ${best.id} can send now is ${sats(best.room)}. This swap is ${sats(amount)}.`;
  if (running.has(best.id)) {
    return {
      ok: false,
      code: "swap_in_flight",
      reason: `A Loop Out from channel ${best.id} is still running. Wait for it to finish, or pick another channel.`,
    };
  }
  if (best.half <= best.aboveFloor) {
    return {
      ok: false,
      code: "channel_half_capacity",
      reason: `One Loop Out can move at most half of a channel's size. ${most}`,
    };
  }
  return {
    ok: false,
    code: "channel_floor",
    reason: `The treasury keeps ${sats(floor)} in the channel a Loop Out leaves by. ${most}`,
  };
}
