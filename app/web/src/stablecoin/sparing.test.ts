// guards: logic
// catches: one open page asking the network's free node so often that it is refused, and
// has no balance and no checks before a payment then (review C, 3).

import { expect, it, vi } from "vitest";
import { sparing } from "./sparing";

it("asks one thing at a time with a pause between, so many in an hour at most, and goes on after that", async () => {
  let clock = 0;
  const at: number[] = [];
  const getBlock = vi.fn(async () => { at.push(clock); return { number: 1n }; });
  const read = sparing({ getBlock, getLogs: vi.fn() } as never, { now: () => clock, sleep: async (ms) => { clock += ms; } });
  const [mine, background] = [read(10), read(6)];
  const some = async (c: typeof mine, n: number) => (await Promise.allSettled(Array.from({ length: n }, () => c.getBlock()))).filter((r) => r.status === "fulfilled").length;
  expect(await some(background, 20)).toBe(6);
  expect(await some(mine, 20)).toBe(4); // what is kept for the payment the member asks about
  expect(at.every((t, i) => i === 0 || t - at[i - 1] >= 100)).toBe(true);
  clock += 60 * 60_000 + 1;
  expect(await some(background, 20)).toBe(6);
});
