// What the MetaMask form shows before a payment, from what was typed: what
// leaves, BitCorn's fee, and what they get. The sums are amountTyped.ts's.
//
// NULL IS "WE DON'T KNOW", AND NEVER ZERO. The form used to work with `rate ?? 0`,
// and so told a member that a payment was free at the very moment it had no idea
// what it cost. A rate of 0 is knowledge (what the contract shipped with), and no
// rate is not: so an unknown one gives no figures at all, and no caller can take
// the one for the other.

import { billFor, type Bill } from "./amountTyped";
import { parseUsdcAmount } from "./contract";

/** null: the rate isn't known, or what was typed is no amount. */
export function feePreviewSplit(feeBps: number | null, amountHuman: string): Bill | null {
  const typed = parseUsdcAmount(amountHuman);
  return feeBps === null || typed === null ? null : billFor(typed, feeBps);
}
