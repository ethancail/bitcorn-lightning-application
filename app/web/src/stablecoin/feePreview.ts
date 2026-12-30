// What the MetaMask form shows before a payment, from what was typed: what
// leaves, BitCorn's fee, and what they get. The sums are amountTyped.ts's.
//
// NULL IS "WE DON'T KNOW", AND NEVER ZERO. The form used to work with `rate ?? 0`,
// and so told a member that a payment was free at the very moment it had no idea
// what it cost. A rate of 0 is knowledge (what the contract shipped with), and no
// rate is not: so an unknown one gives no figures at all, and no caller can take
// the one for the other.

import { billFor, type Bill } from "./amountTyped";
import { feeInCents, formatUsdcGrouped, inCents, isWholeCents, parseUsdcAmount } from "./contract";

/** null: the rate isn't known, or what was typed is no amount. */
export function feePreviewSplit(feeBps: number | null, amountHuman: string): Bill | null {
  const typed = parseUsdcAmount(amountHuman);
  return feeBps === null || typed === null ? null : billFor(typed, feeBps);
}

/**
 * The three as the page shows them: to the cent, like the BitCorn wallet's form, so a member reads the amount they typed. What leaves is a
 * whole number of cents (amountTyped.ts), so with the fee rounded up and what they get rounded down the lines still add up, and neither looks
 * better than it is. An amount typed to a fraction of a cent would look as if they got less than that: then every digit is shown.
 */
export function shownBill({ pays, fee, gets }: Bill, amountHuman: string): Record<keyof Bill, string> {
  const cents = isWholeCents(parseUsdcAmount(amountHuman) ?? 0n);
  return { pays: formatUsdcGrouped(pays), fee: cents ? feeInCents(fee) : formatUsdcGrouped(fee), gets: cents ? inCents(gets) : formatUsdcGrouped(gets) };
}
