import { db } from "../db";
import { ENV } from "../config/env";

// The limits and their defaults live in config/env.ts alone; positiveIntEnv
// guarantees each is a positive whole number, never NaN.
const MAX_TX_PER_MINUTE = ENV.rateLimitTxPerMinute;
const MAX_SATS_PER_MINUTE = ENV.rateLimitSatsPerMinute;
const MAX_SATS_PER_HOUR = ENV.rateLimitSatsPerHour;
const MAX_SINGLE_PAYMENT = ENV.rateLimitMaxSinglePayment;

/**
 * Asserts that the payment does not exceed rate limits
 * @param tokens - The amount of tokens (sats) for this payment
 * @throws Error if any rate limit is exceeded
 */
export function assertRateLimit(tokens: number): void {
  const now = Date.now();
  const oneMinuteAgo = now - 60 * 1000;
  const oneHourAgo = now - 3600 * 1000;

  // Check max single payment
  if (tokens > MAX_SINGLE_PAYMENT) {
    throw new Error(`Rate limit exceeded: payment amount ${tokens} exceeds maximum ${MAX_SINGLE_PAYMENT} sats`);
  }

  // Sends still in flight (lightning-tx A6). payments_outbound is written only
  // once a payment ends, so without these every concurrent payment read the
  // same empty window and all passed. payNetworkInvoice runs this check and
  // inserts its own pending row with no await between, so a second concurrent
  // call sees the first. A row leaves 'pending' as its payments_outbound row
  // is written, so nothing is counted twice.
  const inFlight = db.prepare(`
    SELECT COUNT(*) AS count, COALESCE(SUM(amount_sats), 0) AS total
    FROM network_payments
    WHERE direction = 'send' AND status = 'pending' AND created_at > ?
  `);
  const inFlightLastMinute = inFlight.get(oneMinuteAgo) as { count: number; total: number };
  const inFlightLastHour = inFlight.get(oneHourAgo) as { count: number; total: number };

  // Count all payment attempts in last minute (prevents brute force)
  const txCountLastMinute = db
    .prepare(`
      SELECT COUNT(*) as count
      FROM payments_outbound
      WHERE created_at > ?
    `)
    .get(oneMinuteAgo) as { count: number };

  const txCount = txCountLastMinute.count + inFlightLastMinute.count;
  if (txCount >= MAX_TX_PER_MINUTE) {
    throw new Error(`Rate limit exceeded: ${txCount} payments in last minute (max: ${MAX_TX_PER_MINUTE})`);
  }

  // Sum all payment attempts in last minute (prevents spam)
  const satsLastMinute = db
    .prepare(`
      SELECT COALESCE(SUM(tokens), 0) as total
      FROM payments_outbound
      WHERE created_at > ?
    `)
    .get(oneMinuteAgo) as { total: number };

  const totalSatsThisMinute = (satsLastMinute.total ?? 0) + inFlightLastMinute.total + tokens;
  if (totalSatsThisMinute > MAX_SATS_PER_MINUTE) {
    throw new Error(`Rate limit exceeded: ${totalSatsThisMinute} sats in last minute (max: ${MAX_SATS_PER_MINUTE})`);
  }

  // Sum succeeded payments, and those in flight, in last hour (protects liquidity)
  const satsLastHour = db
    .prepare(`
      SELECT COALESCE(SUM(tokens), 0) as total
      FROM payments_outbound
      WHERE created_at > ? AND status = 'succeeded'
    `)
    .get(oneHourAgo) as { total: number };

  const totalSatsThisHour = (satsLastHour.total ?? 0) + inFlightLastHour.total + tokens;
  if (totalSatsThisHour > MAX_SATS_PER_HOUR) {
    throw new Error(`Rate limit exceeded: ${totalSatsThisHour} sats in last hour (max: ${MAX_SATS_PER_HOUR})`);
  }
}
