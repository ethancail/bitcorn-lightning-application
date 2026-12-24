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
/** For a clock that is wrong by a minute or two. */
const MARGIN_BLOCKS = 90n;
/** About two hours. An older payment is the node's to find: its index has every one. */
const MOST_SEARCHES = 20n;

const SETTLED = SETTLEMENT_ROUTER_ABI.find((x) => x.type === "event") as AbiEvent;

/**
 * The payment with this reference from this wallet, read from the chain itself:
 * its transaction, or null when it isn't there YET. Null never means "not paid".
 */
export async function findPayment(
  client: Pick<PublicClient, "getBlockNumber" | "getLogs">,
  { router, wallet, tradeRef, askedAt }: { router: Hex; wallet: Hex; tradeRef: Hex; /** Unix ms. */ askedAt: number },
  now = Date.now(),
): Promise<Hex | null> {
  const newest = await client.getBlockNumber();
  const back = BigInt(Math.max(0, Math.ceil((now - askedAt) / 1000 / SECONDS_PER_BLOCK))) + MARGIN_BLOCKS;
  const oldest = newest - (back < BLOCKS_AT_ONCE * MOST_SEARCHES ? back : BLOCKS_AT_ONCE * MOST_SEARCHES);
  for (let to = newest; to >= 0n && to >= oldest; to -= BLOCKS_AT_ONCE) {
    const from = to - BLOCKS_AT_ONCE + 1n;
    const [found] = await client.getLogs({
      address: router, event: SETTLED, args: { sender: wallet, tradeRef },
      fromBlock: from > 0n ? from : 0n, toBlock: to,
    });
    if (found?.transactionHash) return found.transactionHash;
  }
  return null;
}
