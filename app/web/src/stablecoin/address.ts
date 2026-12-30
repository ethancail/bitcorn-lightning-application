// Showing a 0x address, and checking one that was typed or pasted.

import { getAddress, isAddress, type Address } from "viem";

/**
 * As the member gave it, but for what comes along when it is copied: the gaps of one written in groups, a line break, and
 * a comma or a full stop before or after it. And "0X", which some places write. Nothing inside it is guessed at. Both forms
 * show what is left in full before a wallet opens.
 */
export const typedAddress = (typed: string): string => typed.replace(/\s+/g, "").replace(/^[,.]+|[,.]+$/g, "").replace(/^0X/, "0x");

/** Written without capitals. It may be right, but nothing in it can say so. */
export const hasNoCapitals = (address: string): boolean => address.slice(2) === address.slice(2).toLowerCase();
/** All in capitals after the 0x: the same, nothing in it can say so. */
export const isAllCapitals = (address: string): boolean => address.slice(2) === address.slice(2).toUpperCase() && !hasNoCapitals(address);

/**
 * One of its letters is wrong. The capitals in an address are a check against
 * typing mistakes. One all in small letters, or all in capitals after the 0x,
 * has no such check, so there is nothing in it to be wrong. The BitCorn wallet's
 * own form has the same rule (wallet/src/money.ts, parseRecipient).
 */
export const hasTypo = (address: string): boolean => !hasNoCapitals(address) && !isAllCapitals(address) && !isAddress(address);
export const TYPO = "One of the letters in that address is wrong. Copy it again from where you got it. Don't type it by hand.";

/**
 * The linked wallet's own, so whoever is owed would get nothing: "Get paid" has a button that copies it. Only that one. Another
 * wallet that was linked here may be somebody else's by now, and what the page knows of those can come from any device on the
 * member's network, which must not be able to stop a payment.
 */
export const isOwn = (address: string, linked: string): boolean => address.toLowerCase() === linked.toLowerCase();
export const OWN_ADDRESS = "That's your own address. Ask them for theirs. Nothing was sent.";

/** With the capitals that show a wrong letter. The wallet's own window writes every address so. */
export const withCapitals = (address: string): Address => getAddress(address);

/** "0xc25d…059f". Never where a member checks who they pay: use the full one. */
export function shortAddress(address: string): string {
  if (!address.startsWith("0x") || address.length < 12) return address;
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

/** ["0x", "c25d", "8e07", …], the whole address, so two can be compared by eye. */
export function inFours(address: string): string[] {
  return ["0x", ...(address.replace(/^0x/i, "").match(/.{1,4}/g) ?? [])];
}
