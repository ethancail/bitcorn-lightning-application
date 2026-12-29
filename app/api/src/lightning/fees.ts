import { updateRoutingFees, getChannel, getChannels } from "ln-service";
import { getLndClient } from "./lnd";
// These three call ln-service DIRECTLY off getLndClient()'s handle rather than
// through an lnd.ts wrapper, so they do not inherit the wrappers' deadlines and
// have to bind their own. Fee policy is bounded rather than held: it moves no
// funds, and a fee that failed to apply is self-evident on the next read.
import { withDeadline, LND_FAST_CALL_TIMEOUT_MS } from "./callDeadline";
import { ENV } from "../config/env";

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
export async function applyTreasuryFeePolicy(
  base_fee_msat: number,
  fee_rate_ppm: number
): Promise<FeePolicyNotApplied[]> {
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
    const error = await setChannelFee(lnd, channel, base_fee_msat, fee_rate_ppm).catch(
      (err: any) => (Array.isArray(err) ? String(err[1]) : err?.message) ?? "unknown_error",
    );
    if (error === null) continue;
    notApplied.push({ channel_id: channel.id, error });
    console.warn(`[treasury] fee policy not applied to channel ${channel.id}: ${error}`);
  }
  if (channels.length > 0 && notApplied.length === channels.length) {
    throw new Error(`The fee was saved, but no channel has it yet: ${notApplied[0].error}`);
  }
  return notApplied;
}

/** Null once the channel has the fee, or why it doesn't. */
async function setChannelFee(
  lnd: ReturnType<typeof getLndClient>["lnd"],
  channel: Awaited<ReturnType<typeof getChannels>>["channels"][number],
  base_fee_msat: number,
  fee_rate_ppm: number,
): Promise<string | null> {
  const cltv_delta = await withDeadline(
    `applyTreasuryFeePolicy:getChannel:${channel.id}`,
    () => getChannel({ lnd, id: channel.id }),
    LND_FAST_CALL_TIMEOUT_MS,
  ).then(
    ({ policies }) => policies.find((p) => p.public_key !== channel.partner_public_key)?.cltv_delta,
    () => undefined,
  );
  if (!cltv_delta) return "time_lock_unknown";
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
