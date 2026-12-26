// One payment, one reference, on a node that offers the BitCorn wallet: random,
// made once for each payment a member means to make, and used again when the
// wallet is asked again for that same one. Not made from the member's note: two
// payments with the same words, or none, would share it, and be taken for one.
//
// And when the node's list may be believed that it doesn't have a payment. This page
// doesn't search the network itself: the node reads all of it, every block twice.
//
// crypto.getRandomValues, because this page is plain HTTP and browsers keep
// randomUUID and crypto.subtle for secure pages (wagmi.ts).

import type { Hex } from "viem";
import type { AskedPayment, SyncCursorResponse } from "./client";

export function newTradeRef(): Hex {
  return `0x${Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** For a clock that is wrong by up to ten minutes: this browser's or the node's says when a payment was asked for, the network's own is what the blocks go by. */
const MARGIN_S = 600;
/**
 * A payment can't leave later than this after it was asked for: BitCorn pays with a ticket, a ticket is good for an hour (LIMITS.ticket in
 * wallet/server/limits.ts), and what it paid for runs within two minutes or never. The rest is for the clock, as above.
 */
export const LEAVES_WITHIN_S = 75 * 60;

/**
 * What the node's list says of a payment that isn't in it. `over`: it would be there, if it had gone. `looking`: the node hasn't read that far yet.
 * `can't`: the node, or the network, doesn't say how far it has read.
 */
export type Search = "looking" | "can't" | "over";

export interface Reads {
  /** How far the node's list is whole, and for which router (docs/API.md, "How far the settlement history has been read"). */
  completeTo(): Promise<SyncCursorResponse["complete_to"]>;
  /** When the network made that block, in Unix ms. Asked of the network itself, and only when the node doesn't say (`made_at`), or says what can't be. */
  timeOf(block: number): Promise<number>;
  /** The payments asked for that the node's list of settled ones doesn't have. */
  notListed(): Promise<readonly AskedPayment[]>;
}

/**
 * For each payment that nobody has said the end of, by its reference, whether it would be in the node's list by now. `askedFor`: the last time that it was asked for,
 * in Unix ms, and through which router. A list that is whole for another one says nothing about it.
 *
 * How far the list is whole is read BEFORE the list. The other way round, a payment that the node finds between the two is missing from a list that is then said to be whole.
 */
export async function lookInList(read: Reads, chainId: number, askedFor: (p: AskedPayment) => { last: number; router: string | null }): Promise<Map<string, Search>> {
  const to = (await read.completeTo().catch(() => null)) ?? null;
  // No block is made in the future: a time further ahead than a clock may be wrong is another network's, or this browser's clock is too slow to go by.
  const possible = (at: number | null | undefined) => (at != null && at <= Date.now() + MARGIN_S * 1000 ? at : null);
  const at = to !== null && to.chain_id === chainId ? possible(to.made_at) ?? possible(await read.timeOf(to.block_number).catch(() => null)) : null;
  const inDoubt = (await read.notListed()).filter((p) => p.state === "maybe");
  return new Map(inDoubt.map((p) => {
    const { last, router } = askedFor(p);
    if (to === null || at === null || router?.toLowerCase() !== to.settlement_router_address.toLowerCase()) return [p.trade_ref, "can't"];
    return [p.trade_ref, at > last + (LEAVES_WITHIN_S + MARGIN_S) * 1000 ? "over" : "looking"];
  }));
}
