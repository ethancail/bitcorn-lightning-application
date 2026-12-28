// guards: money
// catches: money sent to an address with a mistyped letter, which nobody can get back; one that is all in capitals taken for one that was checked;
// and a good one refused for the comma it was copied with, or one with a sign inside it "put right" by a guess.

import { expect, it } from "vitest";
import { hasNoCapitals, hasTypo, isAllCapitals, typedAddress } from "./address";
import { isAddressLike } from "./submitGuard";

const GOOD = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";

// All in capitals is taken (Ethan, 2026-12-28).
it("a wrong letter in an address with capitals is noticed; one all in small letters or all in capitals has no check to fail, and the member is told", () => {
  const [small, capitals] = [GOOD.toLowerCase(), "0x" + GOOD.slice(2).toUpperCase()];
  expect([GOOD, small, capitals].map(hasTypo)).toEqual([false, false, false]);
  expect([GOOD, small, capitals].map((a) => hasNoCapitals(a) || isAllCapitals(a))).toEqual([false, true, true]);
  expect([GOOD.replace("b906", "b916"), GOOD.replace("F79", "f79")].map(hasTypo)).toEqual([true, true]);
});

it("what came along with a pasted address goes; a sign inside it makes it no address", () => {
  for (const pasted of [`${GOOD},`, `${GOOD}.`, ` ${GOOD} \n`, `,${GOOD}`, `\n.${GOOD}, `]) expect(typedAddress(pasted)).toBe(GOOD);
  for (const pasted of [GOOD.replace("F7", "F,7"), GOOD.replace("0x", "0x."), `${GOOD},1`, `${GOOD.slice(0, -1)},`]) expect(isAddressLike(typedAddress(pasted))).toBe(false);
});
