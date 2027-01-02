// What the network's own record says about operations: the event EntryPoint writes for every one that ran. Coinbase isn't
// asked. Every question here is a few calls to the Base node, whoever asks it and whatever they ask; a longer search is
// carried on by asking again from where the last one stopped.
//
// A search that finds nothing proves nothing. A node can leave things out of its answer, be behind, be on another network, or refuse.
// What proves that an operation never ran is the wallet's number (its nonce), which EntryPoint moves on with every operation that runs:
// it was still free after the sponsor's yes had ended, or another operation is found that used it. A number that was used, and nothing found that
// used it: that isn't known, and is never called "never".
import { decodeEventLog, decodeFunctionResult, encodeEventTopics, encodeFunctionData, isAddressEqual, isHex, numberToHex, type Address, type Hex } from "viem";
import { CHAIN_ID, ENTRY_POINT, entryPointAbi, MULTICALL, multicallAbi } from "../src/config.ts";
import { inGwei } from "../src/policy.ts";
import type { Sent, Status } from "../src/protocol.ts";
import { Unreachable, UpstreamError, type Chain } from "./upstream.ts";

/** The most blocks Base's own public node will search at once. */
const SEARCH = 200n;
/** How long ago something must be before a "no" rests on it: the network can drop its newest blocks, and what ran in one of them can run again, or not. */
const SURE_SECONDS = 30n;
/** The same for blocks that were searched: a node a little behind says "nothing" of a block it doesn't have yet. */
const SURE_BLOCKS = 150n;

export const big = (x: unknown): bigint => { if (!isHex(x)) throw new Unreachable("not a number"); return BigInt(x); };
const least = (a: bigint, b: bigint) => (a < b ? a : b);

const nonceOf = (sender: Address) => ({ target: ENTRY_POINT, callData: encodeFunctionData({ abi: entryPointAbi, functionName: "getNonce", args: [sender, 0n] }) });

/** One block, and the number this wallet's next operation takes, as of that block. */
interface Look { number: bigint; time: bigint; nonce: bigint }
const [NETWORK_ID, TIME] = (["getChainId", "getCurrentBlockTimestamp"] as const).map((functionName) => ({ target: MULTICALL, callData: encodeFunctionData({ abi: multicallAbi, functionName }) }));
/** One call, so that all of it is of one block of one network. A node that doesn't have that block can't answer, and one of another network isn't believed. */
export async function look(chain: Chain, sender: Address, n: bigint | "latest"): Promise<Look> {
  const data = encodeFunctionData({ abi: multicallAbi, functionName: "aggregate", args: [[NETWORK_ID, TIME, nonceOf(sender)]] });
  const said = await chain("eth_call", [{ to: MULTICALL, data }, n === "latest" ? n : numberToHex(n)]);
  if (!isHex(said)) throw new Unreachable("no look");
  const [number, [network, time, nonce]] = decodeFunctionResult({ abi: multicallAbi, functionName: "aggregate", data: said });
  if (big(network) !== BigInt(CHAIN_ID)) {
    trouble(`the Base node is on network ${big(network)}, and this server is for ${CHAIN_ID}: RPC_URL has to lead to that one`);
    throw new Unreachable("another network");
  }
  return { number, time: big(time), nonce: big(nonce) };
}

/** For whoever runs this server, once a minute at most: a slow payment asks some 30 times. Never the node's address. */
const AGAIN_MS = 60_000;
let toldAt = 0;
function trouble(what: string): void {
  if (Date.now() - toldAt < AGAIN_MS) return;
  toldAt = Date.now();
  console.error(`[record] ${what}. Until then nobody can be told that a payment went`);
}

/** Every operation of this wallet that the node finds in these blocks. One of another wallet, from a node that didn't look for this one, says nothing about it. */
async function ranBetween(chain: Chain, sender: Address, from: bigint, to: bigint) {
  const topics = encodeEventTopics({ abi: entryPointAbi, eventName: "UserOperationEvent", args: { sender } });
  const logs = await chain("eth_getLogs", [{ address: ENTRY_POINT, topics, fromBlock: numberToHex(from), toBlock: numberToHex(to) }]).catch((err) => {
    // The public node for the main network refuses every search (seen 2026-12-26), and answers the rest.
    trouble(`the Base node didn't search the record (${err instanceof UpstreamError ? `code ${err.code}: ${err.message}` : "no usable answer"}). RPC_URL has to be a node that answers eth_getLogs (SECURITY.md, "The mainnet switch")`);
    throw err;
  });
  if (!Array.isArray(logs)) throw new Unreachable("no logs");
  return (logs as { blockNumber: unknown; transactionHash: Hex; data: Hex; topics: [Hex, ...Hex[]] }[]).map((l) => {
    const { args } = decodeEventLog({ abi: entryPointAbi, eventName: "UserOperationEvent", data: l.data, topics: l.topics });
    return { sender: args.sender, hash: args.userOpHash, nonce: args.nonce, success: args.success, gwei: inGwei(args.actualGasCost), txHash: l.transactionHash, block: big(l.blockNumber) };
  }).filter((r) => isAddressEqual(r.sender, sender));
}

/**
 * What became of one operation. At most 3 calls. It went: said as soon as it is seen. It didn't, "never" or run and failed: only when that is
 * proven (above) and more than half a minute old. Anything else is "waiting". With no end to the sponsor's yes (`until` 0) it can run at any time, so there only
 * another operation with its number proves it. A wallet that isn't made yet has the number 0 like any other that never did anything.
 * `ended`, with one that ran: nothing else at its number can run any more whose yes ended by then. One that is said to have failed is old enough to stay: then that is all of them.
 */
export async function outcome({ hash, sender, nonce, block, until }: Sent, chain: Chain): Promise<{ status: Status; ran?: { gwei: number; ended: number } }> {
  const waiting = (from: Hex = block) => ({ status: { state: "waiting" as const, block: from } });
  const never = { status: { state: "never" as const } };
  try {
    const [mine, ends, from] = [BigInt(nonce), BigInt(until), BigInt(block)];
    const over = (at: Look) => ends > 0n && at.time > ends + SURE_SECONDS;
    const head = await look(chain, sender, "latest");
    // It doesn't have the block this was agreed at.
    if (head.number < from) return waiting();
    if (over(head) && head.nonce <= mine) return never;

    const last = least(from + SEARCH - 1n, head.number);
    const ran = await ranBetween(chain, sender, from, last);
    const it = ran.find((r) => r.hash === hash.toLowerCase());
    const took = it ?? ran.find((r) => r.nonce === mine);
    if (took) {
      // What took the number has to be old enough, or the network can drop it and run another one there. For itself that is over once its yes has ended; for the others at its number,
      // whose dollars come back when it failed, it isn't. And `until` is the word of whoever asks.
      if (!it?.success && (it || !over(head)) && (await look(chain, sender, took.block)).time + SURE_SECONDS > head.time) return waiting();
      return it ? { status: { state: "done", success: it.success, txHash: it.txHash }, ran: { gwei: it.gwei, ended: it.success ? Number(head.time - SURE_SECONDS) : Infinity } } : never;
    }
    if (last === head.number) return waiting();
    if (over(head)) {
      // Not every node still knows the number as of an old block. Then nobody can say how it stood there, and the search goes on: what went is found all the same.
      const there = await look(chain, sender, last).catch(() => null);
      // Its time was over by then. The number still free: it never ran. Used, and nothing found that used it: the node has left something out.
      if (there && over(there)) return there.nonce <= mine ? never : waiting();
    }
    // Go on from there, but never past blocks so new that a node a little behind may have said "nothing" without having them.
    return waiting(numberToHex(least(last + 1n, head.number - SURE_BLOCKS)));
  } catch {
    return waiting();
  }
}

/**
 * A place in the book whose every yes has ended: one wallet, one nonce. `from`: the first block not searched yet. `ends`: the nonce had been used by this block, and all up to it
 * was searched before without finding by what: it is there or nowhere. 0 when that isn't so.
 */
export interface Place { id: number; wallet: Address; nonce: number; from: number; until: number; ends: number }
/**
 * What ran at that nonce: `nothing` we could have paid for, one operation and its cost, or not known yet: `from` is where to go on. `hidden`: the nonce was used by that block, and
 * the record doesn't show by what, so it may have been ours. At most 3 calls.
 */
export async function whatRan(p: Place, chain: Chain): Promise<"nothing" | { hidden: number } | { hash: Hex; gwei: number; success: boolean } | { from: number }> {
  const over = (at: Look) => at.time > BigInt(p.until) + SURE_SECONDS;
  const free = (at: Look) => at.nonce <= BigInt(p.nonce);
  const head = await look(chain, p.wallet, "latest");
  if (!over(head) || head.number < BigInt(p.from)) throw new Unreachable("a node that is behind");
  // The nonce hasn't moved: nothing ran there, not even through someone else's bundler.
  if (free(head)) return "nothing";
  const last = least(BigInt(p.from) + SEARCH - 1n, p.ends ? BigInt(p.ends) : head.number);
  const ran = (await ranBetween(chain, p.wallet, BigInt(p.from), last)).find((r) => r.nonce === BigInt(p.nonce));
  if (ran) return { hash: ran.hash, gwei: ran.gwei, success: ran.success };
  if (p.ends) return Number(last) < p.ends ? { from: Number(last) + 1 } : { hidden: p.ends };
  // As in `outcome`: a node that doesn't know that block's state any more doesn't stop the search.
  const there = last === head.number ? head : await look(chain, p.wallet, last).catch(() => null);
  if (!there || !over(there)) return { from: Number(last) + 1 };
  return free(there) ? "nothing" : { hidden: Number(last) };
}
