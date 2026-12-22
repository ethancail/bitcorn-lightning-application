// The quote countdown shared by Withdraw, Top Up and the operator's swap page.

import type { SwapRequest } from "../api/client";

/**
 * When a quote runs out, on this device's clock: the moment it arrived plus its
 * own lifetime. Both of the quote's times are the node's clock, so only their
 * difference is used; a phone whose clock is wrong still counts correctly.
 * Display only: the node decides whether a quote is still good.
 */
export function quoteDeadlineMs(
  quote: Pick<SwapRequest, "created_at" | "quote_expires_at">,
  arrivedAtMs: number,
): number | null {
  if (!quote.quote_expires_at) return null;
  return arrivedAtMs + (quote.quote_expires_at - quote.created_at);
}

export function formatCountdown(deadlineMs: number, nowMs: number): string {
  const diff = deadlineMs - nowMs;
  if (diff <= 0) return "Expired";
  const mins = Math.floor(diff / 60_000);
  const secs = Math.floor((diff % 60_000) / 1_000);
  return `${mins}m ${secs}s`;
}
