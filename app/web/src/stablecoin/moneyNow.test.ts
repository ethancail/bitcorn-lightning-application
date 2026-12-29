// guards: money
// catches: money that has left still counted as the member's, so that they send it
// again; and money taken off twice, because the balance had it already.

import { expect, it } from "vitest";
import { isBehind, moneyNow, type Moved, type Read } from "./moneyNow";

const T = 1_900_000_000_000;
const read = (units: bigint, block: number, at = T): Read => ({ units, block, at });
const out = (units: bigint, block: number | null, heard = T): Moved => ({ units, block, heard, into: false });

it("what has left comes off until a balance is read that has it, and then no longer", () => {
  const paid = out(80n, 105);
  for (const [balance, money] of [[read(100n, 100), 20n], [read(100n, 104), 20n], [read(20n, 105), 20n], [read(20n, 200), 20n]] as const) {
    expect(moneyNow(balance, null, [paid])!.units).toBe(money);
    expect(moneyNow(null, balance, [paid])!.units).toBe(money);
  }
  // Several, some in it and some not; and never less than nothing.
  expect(moneyNow(read(100n, 100), null, [out(10n, 90), out(30n, 101), out(5n, null)])!.units).toBe(65n);
  expect(moneyNow(read(1n, 100), null, [out(5n, 101)])!.units).toBe(0n);
});

it("when nobody can say which block it was in, a balance read well after it has it", () => {
  const paid = out(80n, null);
  expect(moneyNow(null, read(100n, 1, T - 30_000), [paid])!.units).toBe(20n);
  expect(moneyNow(null, read(100n, 1, T + 30_000), [paid])!.units).toBe(20n);
  expect(moneyNow(null, read(20n, 1, T + 60_000), [paid])!.units).toBe(20n);
});

// catches: $300 that left shown as still there, by a network's node that is minutes behind, or by a balance this page holds from before (review C, 9)
it("when the block is known, only the block counts, however late the balance was read", () => {
  const gone = out(300n, 1000);
  expect(moneyNow(read(1000n, 900, T + 600_000), null, [gone])!.units).toBe(700n);
  expect(moneyNow(null, { ...read(1000n, 4850), newest: 5000 }, [{ ...out(300n, 5010), onNode: true }])!.units).toBe(700n);
  expect(moneyNow(null, { ...read(700n, 4870), newest: 5020 }, [{ ...out(300n, 5010), onNode: true }])!.units).toBe(700n);
});

it("a payment the node has already counted doesn't come off its figure a second time", () => {
  const settled = { ...out(80n, 105), onNode: true };
  expect(moneyNow(null, read(20n, 100), [settled])!.units).toBe(20n);
  expect(moneyNow(read(100n, 100), null, [settled])!.units).toBe(20n);
});

it("the page's own read counts until the node's is a good deal newer", () => {
  const [network, soon, later] = [read(20n, 105), read(100n, 100, T + 20_000), read(15n, 105, T + 90_000)];
  expect(moneyNow(network, soon, [out(80n, 105)])!.units).toBe(20n);
  expect(moneyNow(network, later, [out(80n, 105)])!.units).toBe(15n);
  expect(moneyNow(network, read(15n, 106, T + 1), [])!.units).toBe(15n); // it has a newer block
  expect(moneyNow(null, null, [])).toBeNull();
});

it("money that came in isn't added before it is seen; the page knows that it is missing, and looks again", () => {
  const into: Moved = { units: null, block: 110, heard: T, into: true };
  expect(moneyNow(read(10n, 100), null, [into])).toEqual({ units: 10n, missing: true });
  expect(moneyNow(read(22n, 110), null, [into])).toEqual({ units: 22n, missing: false });
  expect([isBehind(null, []), isBehind(read(10n, 100), [into]), isBehind(read(22n, 110), [into])]).toEqual([true, true, false]);
});
