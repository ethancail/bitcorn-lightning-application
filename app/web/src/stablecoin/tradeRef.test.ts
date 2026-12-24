// guards: money, integrity
// catches: two payments sharing a reference, or a payment on the chain not found
// because only the newest blocks were searched, however long ago it was asked for;
// a node of the network's that is behind taken at its word that it isn't there; and
// a search that never ends, because a phone loads the page anew on each trip.

import { expect, it, vi } from "vitest";
import { askedHere } from "./askedHere";
import { findPayment, newTradeRef, type Searched } from "./tradeRef";

const A = `0x${"11".repeat(20)}` as const;
const TX = `0x${"77".repeat(32)}` as const;

it("every reference is new, and none is the empty one", () => {
  const all = Array.from({ length: 50 }, newTradeRef);
  expect(new Set(all).size).toBe(50);
  for (const r of all) expect(r).toMatch(/^0x(?!0{64})[0-9a-f]{64}$/);
});

const chain = (at: bigint) => {
  const getLogs = vi.fn(async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => (at >= fromBlock && at <= toBlock ? [{ transactionHash: TX }] : []));
  return { getLogs, client: { getBlockNumber: async () => 100_000n, getLogs } as never };
};

it("searches from when it was asked, 200 blocks at a time, for this wallet and this reference only", async () => {
  const tradeRef = newTradeRef();
  const { client, getLogs } = chain(100_000n - 700n); // about 23 minutes ago
  const now = 1_900_000_000_000;
  const ask = (askedAt: number) => findPayment(client, { router: A, wallet: A, tradeRef, askedAt }, now);
  expect(await ask(now - 1_400_000)).toBe(TX);
  for (const [q] of getLogs.mock.calls as unknown as [{ fromBlock: bigint; toBlock: bigint; args: unknown }][]) {
    expect(q.toBlock - q.fromBlock).toBeLessThan(200n);
    expect(q.args).toEqual({ sender: A, tradeRef });
  }
  expect(await ask(now)).toBeNull(); // asked just now: a payment from before isn't it
});

it("looks that follow each other cover all of it, a day back, and start again when it turns out to have been asked for earlier", async () => {
  const tradeRef = newTradeRef();
  const now = 1_900_000_000_000;
  const day = 86_400_000;
  const looks = async (at: bigint, askedAt: number[]) => {
    const { client, getLogs } = chain(at);
    const searched: Searched = new Map();
    for (const [i, from] of askedAt.entries()) {
      getLogs.mockClear();
      if (await findPayment(client, { router: A, wallet: A, tradeRef, askedAt: from }, now, searched)) return i;
      if (from === now - day && i < 5) expect(searched.get(tradeRef)!.whole).toBe(false); // so nobody takes it for "not there"
      expect(getLogs.mock.calls.length).toBeLessThanOrEqual(20);
    }
    return null;
  };
  expect(await looks(100_000n - 20_000n, Array(12).fill(now - day))).not.toBeNull();
  const none = new Map() as Searched;
  await findPayment(chain(0n).client, { router: A, wallet: A, tradeRef, askedAt: now }, now, none);
  expect(none.get(tradeRef)!.whole).toBe(true);
  // The newest blocks, which a node may not have had yet, are looked at each time.
  const searched: Searched = new Map();
  const look = (at: bigint) => findPayment(chain(at).client, { router: A, wallet: A, tradeRef, askedAt: now }, now, searched);
  expect([await look(-1n), await look(100_000n - 5n)]).toEqual([null, TX]);
  expect(await looks(100_000n - 20_000n, [now, now, ...Array(12).fill(now - day)])).not.toBeNull();
  // This node is behind the one asked before: it can't be read for this, and nothing is taken for searched.
  const ahead: Searched = new Map([[tradeRef, { since: now, next: 100_500n, whole: false }]]);
  await expect(findPayment(chain(0n).client, { router: A, wallet: A, tradeRef, askedAt: now }, now, ahead)).rejects.toThrow();
  expect(ahead.get(tradeRef)).toEqual({ since: now, next: 100_500n, whole: false });
});

it("a page loaded anew goes on where the last one stopped", async () => {
  const kept = new Map<string, string>();
  const tradeRef = newTradeRef();
  const page = () => askedHere(() => ({ getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) }) as unknown as Storage);
  page().askAnew(tradeRef);
  const now = 1_900_000_000_000;
  let pages = 0;
  for (let whole = false; !whole && pages < 20; pages++) {
    const [here, searched] = [page(), new Map() as Searched];
    here.searchFrom(tradeRef, searched);
    await findPayment(chain(0n).client, { router: A, wallet: A, tradeRef, askedAt: now - 86_400_000 }, now, searched);
    here.searchedTo(tradeRef, searched);
    whole = searched.get(tradeRef)!.whole;
  }
  expect(pages).toBeLessThan(15); // a day back, some two hours at a time
});
