// Checking a 0x address that was typed or pasted.

import { isAddress } from "viem";

/**
 * One of its letters is wrong. The capitals in an address are a check against
 * typing mistakes. One all in small letters, or all in capitals after the 0x,
 * has no such check, so there is nothing in it to be wrong.
 */
export function hasTypo(address: string): boolean {
  const hex = address.slice(2);
  return hex !== hex.toLowerCase() && hex !== hex.toUpperCase() && !isAddress(address);
}
export const TYPO = "One of the letters in that address is wrong. Copy it again from where you got it. Don't type it by hand.";
