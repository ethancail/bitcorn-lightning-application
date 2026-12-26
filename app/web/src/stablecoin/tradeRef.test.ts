// guards: money, integrity
// catches: two payments sharing a reference, or a payment on the chain not found
// because only the newest blocks were searched, however long ago it was asked for,
// or because the network makes blocks faster than it did;
// a node of the network's that is behind taken at its word that it isn't there; and
// a search that never ends, or that a phone, which loads the page anew on each trip,
// starts again each time; and "it isn't there" from a look that began before the payment left.

import { expect, it, vi } from "vitest";
import { askedHere } from "./askedHere";
import { findPayment, newTradeRef, oneByOne, type Searched } from "./tradeRef";

const A = `0x${"11".repeat(20)}` as const;
const TX = `0x${"77".repeat(32)}` as const;

it("every reference is new, and none is the empty one", () => {
  const all = Array.from({ length: 50 }, newTradeRef);
  expect(new Set(all).size).toBe(50);
  for (const r of all) expect(r).toMatch(/^0x(?!0{64})[0-9a-f]{64}$/);
});

const NOW = 1_900_000_000_000;
const TIP = 500_000_000n;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** The network at `every` seconds a block (Base had 2, and has 0.2 since the autumn of 2026), with a payment at the time `at`. It can be moved on. */
const chain = ({ every = 0.2, at = null as number | null } = {}) => {
  const c = { now: NOW, tip: TIP, blocks: 0 };
  const paid = at === null ? -1n : TIP - BigInt(Math.round((NOW - at) / 1000 / every));
  const getLogs = vi.fn(async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => (paid >= fromBlock && paid <= toBlock ? [{ transactionHash: TX }] : []));
  const getBlock = async ({ blockNumber: n = c.tip }: { blockNumber?: bigint } = {}) => { c.blocks++; return { number: n, timestamp: BigInt(Math.floor(c.now / 1000 - Number(c.tip - n) * every)) }; };
  return { c, getLogs, client: { getLogs, getBlock } as never, later: (ms: number) => { c.now += ms; c.tip += BigInt(Math.round(ms / 1000 / every)); }, calls: () => getLogs.mock.calls.length + c.blocks };
};
const at = (ago: number) => ({ from: NOW - ago, to: NOW - ago });
const looker = (client: never, tradeRef = A as `0x${string}`, searched: Searched = new Map()) => ({
  searched, look: (...asked: { from: number; to: number }[]) => findPayment(client, { router: A, wallet: A, tradeRef, asked }, searched),
});
/** Look after look, as the page does, until it is found or there is nothing left to look at. */
async function toTheEnd({ searched, look }: ReturnType<typeof looker>, ...asked: { from: number; to: number }[]) {
  let looks = 1;
  let found = await look(...asked);
  for (; !found && ![...searched.values()][0].whole && looks < 100; looks++) found = await look(...asked);
  return { found, looks };
}

it.each([2, 0.2, 0.05])("with a block every %s seconds, a payment is found, whenever it was, an hour after it was asked for too", async (every) => {
  for (const ago of [MINUTE, 9 * MINUTE, 80 * MINUTE, DAY, 31 * DAY]) for (const waited of [20_000, 60 * MINUTE]) {
    if (waited >= ago) continue;
    const { client } = chain({ every, at: NOW - ago + waited });
    expect((await toTheEnd(looker(client), at(ago))).found, `${ago / MINUTE} minutes ago, ${waited} ms later`).toBe(TX);
  }
});

it("a clock ten minutes wrong, either way, doesn't hide it", async () => {
  for (const wrong of [-9.5 * MINUTE, 9.5 * MINUTE]) {
    const { client } = chain({ at: NOW - 3 * 60 * MINUTE });
    expect((await toTheEnd(looker(client), at(3 * 60 * MINUTE - wrong))).found).toBe(TX);
  }
});

it("searches 200 blocks at a time, for this wallet and this reference only, and a recent payment first", async () => {
  const tradeRef = newTradeRef();
  const { client, getLogs } = chain({ at: NOW - 40_000 });
  expect(await looker(client, tradeRef).look(at(MINUTE), at(5 * DAY))).toBe(TX);
  expect(getLogs.mock.calls.length).toBeLessThanOrEqual(4);
  for (const [q] of getLogs.mock.calls as unknown as [{ fromBlock: bigint; toBlock: bigint; args: unknown }][]) {
    expect(q.toBlock - q.fromBlock).toBeLessThan(200n);
    expect(q.args).toEqual({ sender: A, tradeRef });
  }
});

// catches: a search that costs more the older a payment is, without end (review C, 3)
it("one that never went is searched for to an end, and a month costs no more than an hour or two", async () => {
  for (const ago of [2 * 60 * MINUTE, DAY, 31 * DAY]) {
    const { client, getLogs, calls } = chain();
    const l = looker(client);
    let last = 0;
    for (let i = 0; i < 100 && !l.searched.get(A)?.over; i++) {
      expect(await l.look(at(ago))).toBeNull();
      expect(getLogs.mock.calls.length - last).toBeLessThanOrEqual(24);
      last = getLogs.mock.calls.length;
    }
    expect(l.searched.get(A)!.over).toBe(true);
    expect(calls()).toBeLessThan(200);
  }
});

it("'not there' is only said of all of it; and while it can still leave, the search isn't over, and the newest blocks are looked at each time", async () => {
  const day = looker(chain().client);
  await day.look(at(DAY));
  expect(day.searched.get(A)).toMatchObject({ whole: false, over: false });
  const t = chain({ at: NOW - 1_000 }); // in a block that the node asked first doesn't have yet
  const l = looker(t.client);
  t.getLogs.mockResolvedValue([]);
  await toTheEnd(l, at(5 * MINUTE));
  expect(l.searched.get(A)).toMatchObject({ whole: true, over: false });
  t.getLogs.mockReset();
  t.getLogs.mockImplementation(async ({ toBlock }) => (toBlock >= TIP - 5n ? [{ transactionHash: TX }] : []));
  expect(await l.look(at(5 * MINUTE))).toBe(TX);
});

it("asked for again long after, that time is searched as well, and what was searched isn't searched again", async () => {
  const t = chain({ at: NOW - 30_000 });
  const l = looker(t.client);
  const [first, again] = [at(31 * DAY), at(MINUTE)];
  while (!l.searched.get(A)?.over) await l.look(first);
  const before = t.getLogs.mock.calls.length;
  expect(await l.look(first, again)).toBe(TX);
  expect(t.getLogs.mock.calls.length - before).toBeLessThanOrEqual(4);
});

it("a node of the network's that is behind can't say that it isn't there, and nothing is taken for searched", async () => {
  const t = chain();
  const l = looker(t.client);
  await toTheEnd(l, at(5 * MINUTE));
  const was = l.searched.get(A)!.parts[0].next;
  t.c.tip -= 5_000n;
  await expect(l.look(at(5 * MINUTE))).rejects.toThrow();
  expect(l.searched.get(A)!.parts[0].next).toBe(was);
});

it("a page loaded anew goes on where the last one stopped, for a payment from another browser too, and when nothing can be kept it still looks", async () => {
  const kept = new Map<string, string>();
  const page = (full = false) => askedHere(() => ({ getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { if (full) throw new Error("full"); kept.set(k, v); } }) as unknown as Storage);
  const { client, getLogs } = chain();
  let pages = 0;
  for (let over = false; !over && pages < 50; pages++) {
    const l = looker(client);
    page().searchFrom(A, l.searched);
    await l.look(at(DAY));
    page(true).searchedTo(A, l.searched);
    page().searchedTo(A, l.searched);
    over = l.searched.get(A)!.over;
  }
  expect(getLogs.mock.calls.length).toBeLessThan(150);
  const again: Searched = new Map();
  page().searchFrom(A, again);
  expect(again.get(A)!.over).toBe(true);
});

it("whoever asks while a look is going on isn't told 'not there' by that one: it began before they asked", async () => {
  let there: typeof TX | null = null;
  const ends: (() => void)[] = [];
  // A look says what was so when it began.
  const { find } = oneByOne((_: { tradeRef: string }) => { const saw = there; return new Promise<typeof TX | null>((done) => ends.push(() => done(saw))); });
  const soon = () => new Promise((r) => setTimeout(r));
  const [before, other] = [find({ tradeRef: A }, 1), find({ tradeRef: "another" }, 1)];
  there = TX; // it leaves
  const asked = find({ tradeRef: A }, 1);
  await soon();
  expect(ends).toHaveLength(2); // one at a time for one payment, and no other waits for it
  ends.splice(0).forEach((end) => end());
  expect([await before, await other]).toEqual([null, null]);
  await soon();
  // What a look finds is everybody's answer.
  const third = find({ tradeRef: A }, 1);
  await soon();
  expect(ends).toHaveLength(1);
  ends[0]();
  expect([await asked, await third]).toEqual([TX, TX]);
});
