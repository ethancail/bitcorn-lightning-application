// The limits on every treasury Loop Out (Ethan's rulings, 2026-12-22): the Swap
// Operations button (swapService.ts) and POST /api/treasury/rebalance/loop-out
// (lightning/rebalance-loop.ts).
//
//   daily_amount_limit     ENV.treasuryMaxDailyLoopOutSat, in 24 hours. Always on.
//   daily_loss_cap         capital policy max_daily_loss_sats, over the swap's
//                          fees (swap + miner; the prepay is principal).
//   channel_unavailable    the channel is active on this node.
//   swap_in_flight         no other treasury Loop Out is running on the channel, and
//                          none of the last hour is unconfirmed, on any channel.
//   channel_half_capacity  at most 50% of the channel's capacity.
//   channel_floor          the channel keeps ENV.swapTreasuryEgressReserveSat.
//
// Loop's own terms, the 15% fee check, the fee-rate check and the route probe
// are each path's own.
//
// checkTreasuryLoopOutGuards only reads. The quote routes show its answer
// first; both paths enforce it inside oneTreasuryLoopOutAtATime.

import { db } from "../db";
import { ENV } from "../config/env";
import { getLndChannels } from "../lightning/lnd";
import { listLoopSwaps, loopSwapMayBeRunning } from "../lightning/loop";
import { unconfirmedLoopOutCosts } from "../api/treasury-rebalance-costs";
import { assertDailyLossCapNotExceeded, DailyLossCapError } from "../utils/loss-cap";
import { ceilingsFor } from "./swapCeilings";
import { SwapRefusalError, type SwapRefusalCode } from "./swapRefusal";
import type { SwapRequest } from "./swapService";

export type TreasuryLoopOut = Pick<
  SwapRequest,
  "swap_type" | "amount_sat" | "channel_id" | "quoted_fee_sat" | "quoted_swap_fee_sat" | "quoted_prepay_sat" | "quoted_miner_fee_sat"
>;

export type TreasuryLoopOutVerdict =
  /** The channels the swap may leave by, fullest first: the chosen one, or
   *  with none chosen every channel that passes. Never empty. */
  | { ok: true; channelIds: string[] }
  | { ok: false; code: SwapRefusalCode; reason: string };

let starting = false;

/**
 * One treasury Loop Out starts at a time, whichever way it came. The limits
 * read the channel's balance and today's totals; two swaps starting together
 * would both read them before either had moved anything. Hold it from before
 * the check until loopd has answered.
 */
export async function oneTreasuryLoopOutAtATime<T>(start: () => Promise<T>): Promise<T> {
  if (starting) {
    throw new SwapRefusalError("swap_in_progress", "Another Loop Out is being started. Try again when it has.");
  }
  starting = true;
  try {
    return await start();
  } finally {
    starting = false;
  }
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

const sats = (n: number) => `${n.toLocaleString("en-US")} sats`;

/** Loop Out sats in the last 24 hours. Both paths write the loss record once as
 *  a swap starts (chargeDailyLoss), and it stays when loopd did not answer, so a
 *  swap that may be running counts. */
function loopedOutTodaySat(): number {
  const row = db.prepare(`
    SELECT COALESCE(SUM(tokens), 0) AS v FROM treasury_rebalance_costs
    WHERE type = 'loop_out' AND created_at >= ?
  `).get(Date.now() - DAY_MS) as { v: number };
  return row.v;
}

/** The Loop Outs loopd may still pay for. loopd is asked, not our rows: those of
 *  rebalance-loop.ts are never closed, and a start loopd did not answer has no
 *  swap id. */
export async function runningLoopOuts() {
  return (await listLoopSwaps()).filter((swap) => swap.type === "LOOP_OUT" && loopSwapMayBeRunning(swap));
}

export async function checkTreasuryLoopOutGuards(req: TreasuryLoopOut): Promise<TreasuryLoopOutVerdict> {
  const amount = req.amount_sat;

  // Loop stores a swap before it answers, and may list one whose answer was lost only
  // after it restarts. So its list doesn't tell, and for an hour, as for a member, nothing
  // more starts: the button pressed again would start a second one.
  const unconfirmed = unconfirmedLoopOutCosts()[0]; // the newest
  const ageMs = unconfirmed ? Date.now() - unconfirmed.created_at : HOUR_MS;
  if (ageMs < HOUR_MS) {
    const wait = Math.ceil((HOUR_MS - ageMs) / 60_000);
    return {
      ok: false,
      code: "swap_in_flight",
      reason:
        `Loop hasn't confirmed the last Loop Out of ${sats(unconfirmed.tokens)}, so it may be running. ` +
        `BitCorn keeps asking Loop. Try again once it is confirmed, or in ${wait} ${wait === 1 ? "minute" : "minutes"}.`,
    };
  }

  const dailyLimit = ENV.treasuryMaxDailyLoopOutSat;
  const used = loopedOutTodaySat();
  if (used + amount > dailyLimit) {
    return {
      ok: false,
      code: "daily_amount_limit",
      reason:
        `Daily Loop Out limit: ${sats(dailyLimit)} in 24 hours. ${sats(used)} are already used, ` +
        `so there is room for ${sats(Math.max(0, dailyLimit - used))}. This swap is ${sats(amount)}.`,
    };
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
  const swaps = await runningLoopOuts();
  const isBusy = (id: string) =>
    swaps.some((swap) => swap.outgoing_channels.length === 0 || swap.outgoing_channels.includes(id));

  const { channels } = await getLndChannels();
  const considered = (channels as any[])
    .filter((ch) => ch.is_active && (!req.channel_id || ch.id === req.channel_id))
    .map((ch) => {
      const half = Math.floor(ch.capacity * 0.5);
      const aboveFloor = Math.max(0, ch.local_balance - floor - (mostLeaving - amount));
      const room = isBusy(ch.id) ? 0 : Math.min(half, aboveFloor);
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
  if (isBusy(best.id)) {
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
