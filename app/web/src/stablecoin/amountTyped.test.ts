// guards: money, consent-text
// catches: a bill left short by the fee, a cent more asked than it takes, or a fee
// worked out otherwise than the contract does (SettlementRouter.sol: rounded down);
// "the most they can get" that is then refused too, or is less than would go.

import { expect, it } from "vitest";
import { billFor, feeOn, mostTheyCanGet, toDeliver } from "./amountTyped";

const CENT = 10_000n;
/** What the contract gives them. */
const net = (pays: bigint, bps: number) => pays - (pays * BigInt(bps)) / 10_000n;
const RATES = [0, 1, 25, 30, 99, 100];
/** Every cent up to $30, and amounts that grow from there to $10 million. */
const bills = [...Array.from({ length: 3000 }, (_, i) => BigInt(i + 1) * CENT), ...Array.from({ length: 400 }, (_, i) => BigInt(Math.floor(3000 * 1.0332 ** i) + i) * CENT)].filter((x) => x <= 10n ** 13n);

it("what they get: at least the bill, by the contract's own rounding, and a cent less wouldn't do", () => {
  for (const bps of RATES) for (const bill of bills) {
    const { pays, fee, gets } = billFor(bill, bps, "what_they_get");
    const ok = pays % CENT === 0n && gets === net(pays, bps) && fee === pays - gets && gets >= bill && net(pays - CENT, bps) < bill;
    if (!ok) throw new Error(`${bill} at ${bps}: ${pays}, ${fee}, ${gets}`);
  }
  expect(toDeliver(1_850_100_000n, 25)).toBe(1_854_740_000n);
  expect(toDeliver(0n, 25)).toBe(0n);
});

it("for amounts that aren't whole cents too", () => {
  for (const bps of RATES) for (let g = 1n; g < 10n ** 12n; g = (g * 7n) / 5n + 1n) {
    const pays = toDeliver(g, bps);
    if (!(net(pays, bps) >= g && (pays === CENT || net(pays - CENT, bps) < g))) throw new Error(`${g} at ${bps}`);
  }
});

it("the most they can get fits in what there is, and a cent more doesn't", () => {
  for (const bps of RATES) for (let has = 0n; has < 10n ** 12n; has = (has * 21n) / 20n + 3_333n) {
    const most = mostTheyCanGet(has, bps);
    if (!(most % CENT === 0n && toDeliver(most, bps) <= has && toDeliver(most + CENT, bps) > has)) throw new Error(`${has} at ${bps}: ${most}`);
  }
  expect(mostTheyCanGet(1_850_000_000n, 25)).toBe(1_845_370_000n);
});

it("what you pay: that leaves, and the fee comes out of what they get", () => {
  for (const bps of RATES) for (const typed of bills) {
    const { pays, fee, gets } = billFor(typed, bps, "what_you_pay");
    if (!(pays === typed && fee === feeOn(typed, bps) && gets === net(typed, bps))) throw new Error(`${typed} at ${bps}`);
  }
});
