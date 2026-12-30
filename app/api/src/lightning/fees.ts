import { updateRoutingFees, getChannel, getChannels } from "ln-service";
import { getLndClient } from "./lnd";
// These three call ln-service DIRECTLY off getLndClient()'s handle rather than
// through an lnd.ts wrapper, so they do not inherit the wrappers' deadlines and
// have to bind their own. Fee policy is bounded rather than held: it moves no
// funds, and a fee that failed to apply is self-evident on the next read.
import { withDeadline, LND_FAST_CALL_TIMEOUT_MS } from "./callDeadline";
import { ENV } from "../config/env";
import { channelsDueFeePolicy, getTreasuryFeePolicy, markChannelHasFeePolicy } from "../api/treasury-fee-policy";

type OpenChannel = Awaited<ReturnType<typeof getChannels>>["channels"][number];

/** A save and the sync loop never set fees at the same time: the older fee could land last. */
let last: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(run: () => Promise<T>): Promise<T> {
  const next = last.then(run);
  last = next.catch(() => {});
  return next;
}

export type FeePolicyNotApplied = {
  channel_id: string;
  /** `time_lock_unknown`, or LND's own reason. */
  error: string;
};

/**
 * Sets the treasury's fixed fee and rate on every channel, one by one, and leaves
 * each channel's time lock as it is. An update must name a time lock (ln-service
 * fills in 144 blocks where it is missing), so a channel whose own can't be read is
 * left alone. Returns the channels that didn't get the fee; throws when none did.
 */
export function applyTreasuryFeePolicy(
  base_fee_msat: number,
  fee_rate_ppm: number
): Promise<FeePolicyNotApplied[]> {
  return oneAtATime(() => applyToEveryChannel(base_fee_msat, fee_rate_ppm));
}

async function applyToEveryChannel(base_fee_msat: number, fee_rate_ppm: number): Promise<FeePolicyNotApplied[]> {
  const { lnd } = getLndClient();

  if (ENV.debug) {
    console.log("[treasury] applying fee policy:", {
      base_fee_msat,
      fee_rate_ppm,
    });
  }

  const { channels } = await withDeadline(
    "applyTreasuryFeePolicy:getChannels",
    () => getChannels({ lnd }),
    LND_FAST_CALL_TIMEOUT_MS,
  );

  const notApplied: FeePolicyNotApplied[] = [];
  for (const channel of channels) {
    // ⚠ PER CHANNEL, NOT PER RUN: the worst case is channels.length × two deadlines.
    const error = await setChannelFee(lnd, channel, base_fee_msat, fee_rate_ppm);
    if (error !== null) notApplied.push({ channel_id: channel.id, error });
  }
  if (channels.length > 0 && notApplied.length === channels.length) {
    throw new Error(`The fee was saved, but no channel has it yet: ${notApplied[0].error}`);
  }
  return notApplied;
}

/**
 * The treasury's sync round: sets the saved fee on each channel that hasn't had it (one
 * opened since the last save, or one that save couldn't reach). `channels` is what the
 * round read; LND is asked nothing unless one of them is due. One that isn't active waits:
 * it forwards nothing, and LND may still be building the link that is to charge the fee.
 */
export async function applyFeePolicyWhereDue(channels: OpenChannel[]): Promise<void> {
  const due = channelsDueFeePolicy();
  const waiting = channels.filter((c) => c.is_active && due.has(c.id));
  if (waiting.length === 0) return;
  await oneAtATime(async () => {
    const { lnd } = getLndClient();
    const { base_fee_msat, fee_rate_ppm } = getTreasuryFeePolicy();
    for (const channel of waiting) await setChannelFee(lnd, channel, base_fee_msat, fee_rate_ppm, true);
  });
}

/** Null once the channel has the fee, which is then written down, or why it doesn't.
 *  `unlessItHasIt`: a channel that charges this fee already isn't sent it again. */
async function setChannelFee(
  lnd: ReturnType<typeof getLndClient>["lnd"],
  channel: OpenChannel,
  base_fee_msat: number,
  fee_rate_ppm: number,
  unlessItHasIt = false,
): Promise<string | null> {
  const error = await sendChannelFee(lnd, channel, base_fee_msat, fee_rate_ppm, unlessItHasIt).catch(
    (err: any): string => (Array.isArray(err) ? String(err[1]) : err?.message) ?? "unknown_error",
  );
  if (error === null) markChannelHasFeePolicy(channel.id, base_fee_msat, fee_rate_ppm);
  else console.warn(`[treasury] fee policy not applied to channel ${channel.id}: ${error}`);
  return error;
}

async function sendChannelFee(
  lnd: ReturnType<typeof getLndClient>["lnd"],
  channel: OpenChannel,
  base_fee_msat: number,
  fee_rate_ppm: number,
  unlessItHasIt: boolean,
): Promise<string | null> {
  const ours = await withDeadline(
    `applyTreasuryFeePolicy:getChannel:${channel.id}`,
    () => getChannel({ lnd, id: channel.id }),
    LND_FAST_CALL_TIMEOUT_MS,
  ).then(
    ({ policies }) => policies.find((p) => p.public_key !== channel.partner_public_key),
    () => undefined,
  );
  const cltv_delta = ours?.cltv_delta;
  if (!cltv_delta) return "time_lock_unknown";
  if (unlessItHasIt && ours.base_fee_mtokens === String(base_fee_msat) && ours.fee_rate === fee_rate_ppm) return null;
  const { failures } = await withDeadline(
    `applyTreasuryFeePolicy:${channel.id}`,
    () => updateRoutingFees({
      lnd,
      transaction_id: channel.transaction_id,
      transaction_vout: channel.transaction_vout,
      base_fee_mtokens: String(base_fee_msat),
      fee_rate: fee_rate_ppm,
      cltv_delta,
    }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
  return failures?.[0]?.failure ?? null;
}
