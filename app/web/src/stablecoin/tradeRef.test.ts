// guards: money, integrity
// catches: two payments sharing a reference, or a payment on the chain not found
// because only the newest blocks were searched.

import { expect, it, vi } from "vitest";
import { findPayment, newTradeRef } from "./tradeRef";

const A = `0x${"11".repeat(20)}` as const;
const TX = `0x${"77".repeat(32)}` as const;

it("every reference is new, and none is the empty one", () => {
  const all = Array.from({ length: 50 }, newTradeRef);
  expect(new Set(all).size).toBe(50);
  for (const r of all) expect(r).toMatch(/^0x(?!0{64})[0-9a-f]{64}$/);
});

it("searches back to when it was asked, 200 blocks at a time, for this wallet and this reference only", async () => {
  const tradeRef = newTradeRef();
  const at = 100_000n - 700n; // about 23 minutes ago
  const getLogs = vi.fn(async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => (at >= fromBlock && at <= toBlock ? [{ transactionHash: TX }] : []));
  const client = { getBlockNumber: async () => 100_000n, getLogs } as never;
  const now = 1_900_000_000_000;
  const ask = (askedAt: number) => findPayment(client, { router: A, wallet: A, tradeRef, askedAt }, now);
  expect(await ask(now - 1_400_000)).toBe(TX);
  for (const [q] of getLogs.mock.calls as unknown as [{ fromBlock: bigint; toBlock: bigint; args: unknown }][]) {
    expect(q.toBlock - q.fromBlock).toBe(199n);
    expect(q.args).toEqual({ sender: A, tradeRef });
  }
  expect(await ask(now)).toBeNull(); // asked just now: a payment from before isn't it
});
