// Showing a 0x address, and checking one that was typed.

import { getAddress, isAddress, type Address } from "viem";

/**
 * One of its letters is wrong. The capitals in an address are a check against
 * typing mistakes; one without any has none. The BitCorn wallet's own form refuses
 * the same (wallet/src/money.ts, parseRecipient).
 */
export const hasTypo = (address: string): boolean => address !== address.toLowerCase() && !isAddress(address);
export const TYPO = "One of the letters in that address is wrong. Copy it again from where you got it. Don't type it by hand.";

/** With the capitals that show a wrong letter. The wallet's own window writes every address so. */
export const withCapitals = (address: string): Address => getAddress(address);
/** Written without them. It may be right, but nothing in it can say so. */
export const hasNoCapitals = (address: string): boolean => address === address.toLowerCase();

/** "0xc25d…059f". Never where a member checks who they pay: use the full one. */
export function shortAddress(address: string): string {
  if (!address.startsWith("0x") || address.length < 12) return address;
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

/** ["0x", "c25d", "8e07", …], the whole address, so two can be compared by eye. */
export function inFours(address: string): string[] {
  return ["0x", ...(address.replace(/^0x/i, "").match(/.{1,4}/g) ?? [])];
}
