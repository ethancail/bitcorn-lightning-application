// One payment, one reference, on a node that offers the BitCorn wallet: random,
// made once for each payment a member means to make, and used again when the
// wallet is asked again for that same one. Not made from the member's note: two
// payments with the same words, or none, would share it, and be taken for one.
//
// crypto.getRandomValues, because this page is plain HTTP and browsers keep
// randomUUID and crypto.subtle for secure pages (wagmi.ts).

import type { AbiEvent, Hex, PublicClient } from "viem";
import { SETTLEMENT_ROUTER_ABI } from "./contract";

export function newTradeRef(): Hex {
  return `0x${Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** The most blocks Base's public node searches at once, and Base's pace. */
const BLOCKS_AT_ONCE = 200n;
const SECONDS_PER_BLOCK = 2;
/** For a clock that is wrong by up to ten minutes: the node's says when a payment was asked for, this browser's what time it is. */
const MARGIN_BLOCKS = 300n;
/** In one go: about two hours of blocks. The next look goes on from there. */
const MOST_SEARCHES = 20n;
/** The newest blocks are searched every time: a node of the network's can be a little behind. */
const NOT_SURE_YET = 30n;

/** How far each payment's search has come, for looks that follow each other. `since`: the time it started from. `whole`: it reached the newest block. */
export type Searched = Map<string, { since: number; next: bigint; whole: boolean }>;

const SETTLED = SETTLEMENT_ROUTER_ABI.find((x) => x.type === "event") as AbiEvent;

/**
 * The payment with this reference from this wallet, read from the chain itself:
 * its transaction, or null when it isn't there YET, or as far as it was searched. Null never means "not paid". It throws when the chain can't be read.
 * From the first time it was asked for, however long ago: with `searched`, looks
 * that follow each other cover all of it.
 */
export async function findPayment(
  client: Pick<PublicClient, "getBlockNumber" | "getLogs">,
  { router, wallet, tradeRef, askedAt }: { router: Hex; wallet: Hex; tradeRef: Hex; /** Unix ms. */ askedAt: number },
  now = Date.now(),
  searched: Searched = new Map(),
): Promise<Hex | null> {
  const newest = await client.getBlockNumber();
  const back = BigInt(Math.max(0, Math.ceil((now - askedAt) / 1000 / SECONDS_PER_BLOCK))) + MARGIN_BLOCKS;
  const before = searched.get(tradeRef);
  // Heard since that it was asked for earlier than we knew: from there, then.
  let from = before && before.since <= askedAt ? before.next : newest - back;
  // This node of the network's is well behind the one asked before, and doesn't have the newest blocks. It can't say that a payment isn't there.
  if (from > newest) throw new Error("the network's node is behind");
  if (from < 0n) from = 0n;
  for (let n = 0n; n < MOST_SEARCHES && from <= newest; n++) {
    const last = from + BLOCKS_AT_ONCE - 1n;
    const [found] = await client.getLogs({
      address: router, event: SETTLED, args: { sender: wallet, tradeRef },
      fromBlock: from, toBlock: last < newest ? last : newest,
    });
    if (found?.transactionHash) return found.transactionHash;
    from = last + 1n;
    const sure = newest - NOT_SURE_YET;
    searched.set(tradeRef, { since: Math.min(askedAt, before?.since ?? askedAt), next: from < sure ? from : sure, whole: from > newest });
  }
  return null;
}
