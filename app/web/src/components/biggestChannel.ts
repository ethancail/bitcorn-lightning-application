// "The biggest channel you want to open", and the limits it stands for. Two of the limits in the
// API's utils/capital-guardrails.ts count sats against a channel's own size: all channels with one
// member, and all opened within 24 hours. The wallet's reserve and the share in channels hold one
// back too, but by how much bitcoin there is: they stay as they are.

import type { TreasuryCapitalPolicy } from "../api/client";

/** The API opens no channel outside these (assertCanExpand). */
export const SMALLEST_CHANNEL_SATS = 100_000;
export const BIGGEST_CHANNEL_SATS = 16_777_215;

type Sizes = Pick<TreasuryCapitalPolicy, "max_peer_capacity_sats" | "max_daily_deploy_sats">;
type Shares = Pick<TreasuryCapitalPolicy, "min_onchain_reserve_sats" | "max_deploy_ratio_ppm">;

export const biggestNow = (p: Sizes): number => Math.min(p.max_peer_capacity_sats, p.max_daily_deploy_sats, BIGGEST_CHANNEL_SATS);

/** Only the limits that have to change. A smaller answer lowers the member's limit; the day's may stay wider. */
export function limitsFor(size: number, p: Sizes): Partial<Sizes> {
  if (size < biggestNow(p)) return { max_peer_capacity_sats: size };
  return {
    ...(size > p.max_peer_capacity_sats && { max_peer_capacity_sats: size }),
    ...(size > p.max_daily_deploy_sats && { max_daily_deploy_sats: size }),
  };
}

/** The least a wallet must hold for a first channel of this size, before its network fee; null when no bitcoin may go into channels. */
export function walletFor(size: number, p: Shares): number | null {
  if (p.max_deploy_ratio_ppm <= 0) return null;
  return Math.max(size + p.min_onchain_reserve_sats, Math.ceil((size * 1_000_000) / p.max_deploy_ratio_ppm));
}
