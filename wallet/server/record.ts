// What the network's own record says about operations: the event EntryPoint writes for every one that ran. Coinbase isn't
// asked. Every question here is a few calls to the Base node, whoever asks it and whatever they ask; a longer search is
// carried on by asking again from where the last one stopped.
import { decodeEventLog, encodeEventTopics, encodeFunctionData, isHex, numberToHex, type Address, type Hex } from "viem";
import { ENTRY_POINT, entryPointAbi } from "../src/config.ts";
import { inGwei } from "../src/policy.ts";
import type { Sent, Status } from "../src/protocol.ts";
import { Unreachable, type Chain } from "./upstream.ts";

/** The most blocks Base's own public node will search at once. */
const SEARCH = 200n;
/** How old something must be before "never" rests on it, so a node that is a little behind can't make a payment look unsent. */
const SURE_SECONDS = 30n;
const SURE_BLOCKS = 150n;

export const big = (x: unknown): bigint => { if (!isHex(x)) throw new Unreachable("not a number"); return BigInt(x); };
const least = (a: bigint, b: bigint) => (a < b ? a : b);

export interface Block { number: bigint; time: bigint }
export async function blockAt(chain: Chain, n: bigint | "latest"): Promise<Block> {
  const b = await chain("eth_getBlockByNumber", [n === "latest" ? n : numberToHex(n), false]) as { number?: unknown; timestamp?: unknown } | null;
  return { number: big(b?.number), time: big(b?.timestamp) };
}
export const nonceAt = async (chain: Chain, sender: Address, n: bigint | "latest"): Promise<bigint> =>
  big(await chain("eth_call", [{ to: ENTRY_POINT, data: encodeFunctionData({ abi: entryPointAbi, functionName: "getNonce", args: [sender, 0n] }) }, n === "latest" ? n : numberToHex(n)]));

async function ranBetween(chain: Chain, sender: Address, userOpHash: Hex | undefined, from: bigint, to: bigint) {
  const topics = encodeEventTopics({ abi: entryPointAbi, eventName: "UserOperationEvent", args: { userOpHash, sender } });
  const logs = await chain("eth_getLogs", [{ address: ENTRY_POINT, topics, fromBlock: numberToHex(from), toBlock: numberToHex(to) }]);
  if (!Array.isArray(logs)) throw new Unreachable("no logs");
  return (logs as { transactionHash: Hex; data: Hex; topics: [Hex, ...Hex[]] }[]).map((l) => {
    const { args } = decodeEventLog({ abi: entryPointAbi, eventName: "UserOperationEvent", data: l.data, topics: l.topics });
    return { hash: args.userOpHash, nonce: args.nonce, success: args.success, gwei: inGwei(args.actualGasCost), txHash: l.transactionHash };
  });
}

/**
 * What became of one operation. At most 4 calls. "never" is said only when it isn't in the record, and has been unable to run
 * for half a minute or more: the sponsor's yes had run out, or its nonce was used by another.
 */
export async function outcome({ hash, sender, nonce, block, until }: Sent, chain: Chain): Promise<{ status: Status; gwei?: number }> {
  try {
    const ends = BigInt(until);
    const from = BigInt(block);
    const head = await blockAt(chain, "latest");
    const last = least(from + SEARCH - 1n, head.number);
    const [ran] = from <= last ? await ranBetween(chain, sender, hash, from, last) : [];
    if (ran) return { status: { state: "done", success: ran.success, txHash: ran.txHash }, gwei: ran.gwei };
    const over = ends > 0n && head.time > ends + SURE_SECONDS;
    if (last < head.number) {
      if (over && (await blockAt(chain, last)).time > ends) return { status: { state: "never" } };
      // Go on from there, but never past blocks so new that a node a little behind may have said "nothing" without having them.
      return { status: { state: "waiting", block: numberToHex(least(last + 1n, head.number - SURE_BLOCKS)) } };
    }
    if (over) return { status: { state: "never" } };
    // Searched to the newest block. Was its nonce already used a while before that?
    if (head.number - SURE_BLOCKS < from) return { status: { state: "waiting", block } };
    const earlier = await blockAt(chain, head.number - SURE_BLOCKS);
    const used = earlier.time + SURE_SECONDS <= head.time && (await nonceAt(chain, sender, earlier.number)) > BigInt(nonce);
    return { status: used ? { state: "never" } : { state: "waiting", block } };
  } catch {
    return { status: { state: "waiting", block } };
  }
}

/** A place in the book whose every yes has ended: one wallet, one nonce. `from`: the first block not searched yet. */
export interface Place { id: number; wallet: Address; nonce: number; from: number; until: number }
/** What ran at that nonce: `nothing` we could have paid for, one operation and its cost, or not known yet: `from` is where to go on. At most 3 calls. */
export async function whatRan(p: Place, head: Block, chain: Chain): Promise<"nothing" | { hash: Hex; gwei: number } | { from: number }> {
  if (head.time <= BigInt(p.until) + SURE_SECONDS) throw new Unreachable("a node that is behind");
  // The nonce hasn't moved: nothing ran there, not even through someone else's bundler.
  if ((await nonceAt(chain, p.wallet, "latest")) <= BigInt(p.nonce)) return "nothing";
  const last = least(BigInt(p.from) + SEARCH - 1n, head.number);
  const ran = (await ranBetween(chain, p.wallet, undefined, BigInt(p.from), last)).find((r) => r.nonce === BigInt(p.nonce));
  if (ran) return { hash: ran.hash, gwei: ran.gwei };
  return last === head.number || (await blockAt(chain, last)).time > BigInt(p.until) ? "nothing" : { from: Number(last) + 1 };
}
