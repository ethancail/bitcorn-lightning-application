// guards: money
// The amount a quote says will arrive: only that side's own fee is taken off.

import { expect, it } from "vitest";
import { loopInReceivedSats, loopOutReceivedSats } from "./quoteSides";

const q = { amount_sat: 500_000, swap_fee_sat: 2_500, miner_fee_sat: 1_500, htlc_publish_fee_sat: 900 };

it("a withdrawal arrives less the network fee, a top-up less the swap fee", () => {
  expect(loopOutReceivedSats(q)).toBe(498_500);
  expect(loopInReceivedSats(q)).toBe(497_500);
});
