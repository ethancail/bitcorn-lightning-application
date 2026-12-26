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

/** The most blocks Base's public node searches at once. */
const BLOCKS_AT_ONCE = 200n;
/** In one go. The next look goes on from there. */
const MOST_SEARCHES = 20;
/** The newest blocks are searched every time: a node of the network's can be a little behind. */
const NOT_SURE_YET = 300n;
/** Nobody pays in the second they ask, and the blocks around the time are only found to a minute or so: it begins a little before. */
const JUST_BEFORE_S = 60;
/** For a clock that is wrong by up to ten minutes: the node's says when a payment was asked for, the network's own is what the blocks go by. */
const MARGIN_S = 600;
/**
 * A payment can't leave later than this after it was asked for: BitCorn pays with a ticket, a ticket is good for an hour (LIMITS.ticket in
 * wallet/server/limits.ts), and what it paid for runs within two minutes or never. The rest is for the clock, as above. So a search has an end, and a
 * payment of last month costs no more than one of yesterday.
 */
export const LEAVES_WITHIN_S = 75 * 60;

/** Between these times, in Unix ms, a payment was asked for, once or more often. */
export interface Asked { from: number; to: number }
/** The same, with every request that follows one so soon that the two searches would meet. The newest first: that is the one that can still be on its way. */
export function together(all: readonly Asked[]): Asked[] {
  const out: Asked[] = [];
  for (const x of [...all].sort((a, b) => a.from - b.from)) {
    const last = out.at(-1);
    if (last && x.from <= last.to + (LEAVES_WITHIN_S + MARGIN_S) * 1000) last.to = Math.max(last.to, x.to);
    else out.push({ ...x });
  }
  return out.reverse();
}

/** The search around one of those. `start`: where it began. `next`: where it goes on. `early`: the same for the ten minutes before `start`, which come last. `end`: the last block it can be in, once there is one. `done`: all of it searched, for good. */
interface Part extends Asked { start: bigint; next: bigint; early: bigint | null; end: bigint | null; done: boolean }
/** How far each payment's search has come, for looks that follow each other. `whole`: there is nothing left to look at now. `over`: nor will there be. */
export type Searched = Map<string, { parts: Part[]; whole: boolean; over: boolean }>;

const SETTLED = SETTLEMENT_ROUTER_ABI.find((x) => x.type === "event") as AbiEvent;
type Client = Pick<PublicClient, "getLogs" | "getBlock">;
interface Block { n: bigint; time: number }

/**
 * Two blocks close together with this time between them. By the blocks' own times and never by a pace: Base made one every 2 seconds, and since the
 * autumn of 2026 it makes five a second. Going by the old pace, a payment of a few minutes ago was before where the search began, and so "not there".
 */
async function blocksAround(client: Client, newest: Block, at: number): Promise<{ before: bigint; after: bigint }> {
  if (newest.time <= at) return { before: newest.n, after: newest.n };
  let hi = newest;
  let lo: Block | null = null;
  let back = 300;
  for (let i = 0; i < 40; i++) {
    if (lo && (hi.n - lo.n <= 400n || hi.time <= lo.time)) break;
    let n: bigint;
    if (lo === null) n = newest.n > BigInt(back) ? newest.n - BigInt(back) : 0n;
    else {
      // Where it would be at an even pace, a little to either side in turn, so that the two close in on it; and every third time the middle, for when the pace isn't even.
      const between = Number(hi.n - lo.n);
      const even = i % 3 === 2 ? between / 2 : ((at - lo.time) * between) / (hi.time - lo.time) + (i % 2 ? 150 : -150);
      n = lo.n + BigInt(Math.min(between - 1, Math.max(1, Math.round(even))));
    }
    const is: Block = { n, time: Number((await client.getBlock({ blockNumber: n })).timestamp) };
    if (is.time <= at || n === 0n) lo = is;
    else {
      hi = is;
      if (!lo) back = Math.ceil(Math.max(back * 1.2, ((newest.time - at) * back * 1.02) / Math.max(1, newest.time - is.time) + 100));
    }
  }
  if (!lo) throw new Error("no block that old was found");
  return { before: lo.n, after: hi.n };
}

/**
 * The payment with this reference from this wallet, read from the chain itself:
 * its transaction, or null when it isn't there YET, or as far as it was searched. Null never means "not paid". It throws when the chain can't be read.
 *
 * One look of at most 20 searches. With `searched`, looks that follow each other cover all the time it can have left in, however long ago that was:
 * from each time it was asked for on, the last one first, because that is where it nearly always is; and then the ten minutes before.
 */
export async function findPayment(
  client: Client,
  { router, wallet, tradeRef, asked }: { router: Hex; wallet: Hex; tradeRef: Hex; asked: readonly Asked[] },
  searched: Searched = new Map(),
): Promise<Hex | null> {
  const tip = await client.getBlock();
  const newest: Block = { n: tip.number!, time: Number(tip.timestamp) };
  const before = searched.get(tradeRef)?.parts ?? [];
  let left = MOST_SEARCHES;
  /** From there on, as far as it may go in this look. */
  const search = async (from: bigint, to: bigint, came: (next: bigint) => void): Promise<Hex | null> => {
    for (; left > 0 && from <= to; left--) {
      const last = from + BLOCKS_AT_ONCE - 1n;
      const [found] = await client.getLogs({ address: router, event: SETTLED, args: { sender: wallet, tradeRef }, fromBlock: from, toBlock: last < to ? last : to });
      if (found?.transactionHash) return found.transactionHash;
      came(from = last < to ? last + 1n : to + 1n);
    }
    return null;
  };

  const parts: Part[] = [];
  let whole = true;
  for (const a of together(asked)) {
    // The same as before, or heard since that it was asked for earlier than we knew, or after a longer while: then that is searched anew, or as well.
    const was = before.find((p) => a.from >= p.from - (JUST_BEFORE_S * 1000) / 2 && a.from <= p.to);
    // This node of the network's is well behind the one asked before, and doesn't have the newest blocks. It can't say that a payment isn't there.
    if (was && !was.done && was.next > newest.n) throw new Error("the network's node is behind");
    const start = was ? was.start : (await blocksAround(client, newest, Math.floor(a.from / 1000) - JUST_BEFORE_S)).before;
    const p: Part = was ? { ...was, to: Math.max(was.to, a.to) } : { ...a, start, next: start, early: null, end: null, done: false };
    if (was && p.to > was.to) Object.assign(p, { end: null, done: false });
    parts.push(p);
    const keep = () => searched.set(tradeRef, { parts: [...parts, ...before.filter((b) => b !== was && !parts.some((x) => x.from === b.from))], whole: false, over: false });
    keep();
    if (p.done) continue;
    const until = Math.floor(p.to / 1000) + LEAVES_WITHIN_S;
    if (p.end === null && newest.time > until) p.end = (await blocksAround(client, newest, until)).after;
    const to = p.end ?? newest.n;
    const sure = newest.n - NOT_SURE_YET;
    let now = p.next;
    let found = await search(now, to, (next) => { now = next; p.next = next < sure ? next : sure > p.start ? sure : p.start; keep(); });
    if (found) return found;
    p.early ??= left > 0 ? (await blocksAround(client, newest, Math.floor(p.from / 1000) - MARGIN_S)).before : null;
    if (p.early !== null) found = await search(p.early, p.start - 1n, (next) => { p.early = next; keep(); });
    if (found) return found;
    const all = now > to && p.early !== null && p.early >= p.start;
    p.done = all && p.end !== null && p.end <= sure;
    whole &&= all;
  }
  searched.set(tradeRef, { parts, whole, over: parts.length > 0 && parts.every((p) => p.done) });
  return null;
}

/**
 * One look at a time for each payment. "Not there" is only so as of when a look began: the payment can have left since. So nobody who asks while one is going on gets
 * that for an answer. If it finds the payment, that is their answer too; if not, they get a look of their own after it.
 */
export function oneByOne<A extends { tradeRef: string }>(look: (ask: A, most: number) => Promise<Hex | null | undefined>) {
  const going = new Map<string, Promise<Hex | null | undefined>>();
  return {
    isLooking: (tradeRef: string): boolean => going.has(tradeRef),
    async find(ask: A, most: number): Promise<Hex | null | undefined> {
      for (let other = going.get(ask.tradeRef); other; other = going.get(ask.tradeRef)) {
        const found = await other.catch(() => undefined);
        if (found) return found;
      }
      const mine = look(ask, most).finally(() => going.delete(ask.tradeRef));
      going.set(ask.tradeRef, mine);
      return mine;
    },
  };
}
