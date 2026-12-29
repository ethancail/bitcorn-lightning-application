// The fee source of this node, and the one rate a membership payment goes out at.
//
// Ethan, 2026-12-29: "the app takes the fee from the source it already uses for
// opening connections, shows it, and sends exactly that. With no source at all it
// waits, and says so." The source itself is feeEstimates.ts. This file is apart from
// it because lightning/lnd.ts imports that one and this one imports lnd.ts.

import {
  FEE_RATE_CEILING_SAT_PER_VBYTE,
  WORKER_FEES_TIMEOUT_MS,
  readFeeEstimates,
  type FeeEstimates,
} from "./feeEstimates";

/** readFeeEstimates over this node's own Worker and LND: what GET /api/fee-estimates
 *  answers and what a membership payment goes out at. The Worker and LND are
 *  imported here, not above: the first opens the database. */
export async function readNodeFeeEstimates(): Promise<FeeEstimates> {
  const { workerFetch } = await import("../lib/workerFetch");
  const { getLndChainFeeRate } = await import("../lightning/lnd");
  return readFeeEstimates({
    fetchWorkerFees: () => workerFetch("/fees", { signal: AbortSignal.timeout(WORKER_FEES_TIMEOUT_MS) }),
    getChainFeeRate: (target) => getLndChainFeeRate(target),
  });
}

/** What LND makes of a named 1 sat/vB: 253 sat/kw, its floor (chainfee.FeePerKwFloor). */
const LND_FLOOR_SAT_PER_VBYTE = 1.012;

/** The rate LND pays when `rate` is named to it. */
export function rateAsLndPays(rate: number): number {
  return Math.max(rate, LND_FLOOR_SAT_PER_VBYTE);
}

/**
 * The one rate a membership payment is quoted at and sent at, in whole sat/vB:
 * the six-block option of the fee source (2026-06-11: a 6-block target), and never
 * under the minimum this node's LND would refuse it for. LND before 0.18.3 can't
 * say its minimum; then the source's rate stands. No source, or a rate above the
 * ceiling: no rate. Never throws.
 */
export async function readPaymentFeeRate(): Promise<{ ok: true; rate: number } | { ok: false; detail: string }> {
  let source: FeeEstimates;
  try {
    source = await readNodeFeeEstimates();
  } catch (err: any) {
    return { ok: false, detail: `the fee source could not be read: ${err?.message ?? String(err)}` };
  }
  if (!source.options) return { ok: false, detail: `no fee source (${source.unavailable_reason})` };
  let minimum = 1;
  try {
    const { getLndMinRelayFeeRate } = await import("../lightning/lnd");
    const { tokens_per_vbyte } = await getLndMinRelayFeeRate();
    if (tokens_per_vbyte > LND_FLOOR_SAT_PER_VBYTE) minimum = Math.ceil(tokens_per_vbyte);
  } catch {
    // Not known: LND still refuses a rate under it, and that proves nothing was sent.
  }
  const rate = Math.max(source.options.economy.rate, minimum);
  return rate <= FEE_RATE_CEILING_SAT_PER_VBYTE
    ? { ok: true, rate }
    : { ok: false, detail: `the network fee, ${rate} sat/vB, is above the ${FEE_RATE_CEILING_SAT_PER_VBYTE} sat/vB ceiling` };
}

