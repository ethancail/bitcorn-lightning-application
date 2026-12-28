// guards: money
// catches: money sent to an address with a mistyped letter, which nobody can get back; and one that is all in capitals taken for one that was checked.

import { expect, it } from "vitest";
import { hasNoCapitals, hasTypo, isAllCapitals } from "./address";

const GOOD = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";

// All in capitals is taken (Ethan, 2026-12-28).
it("a wrong letter in an address with capitals is noticed; one all in small letters or all in capitals has no check to fail, and the member is told", () => {
  const [small, capitals] = [GOOD.toLowerCase(), "0x" + GOOD.slice(2).toUpperCase()];
  expect([GOOD, small, capitals].map(hasTypo)).toEqual([false, false, false]);
  expect([GOOD, small, capitals].map((a) => hasNoCapitals(a) || isAllCapitals(a))).toEqual([false, true, true]);
  expect([GOOD.replace("b906", "b916"), GOOD.replace("F79", "f79")].map(hasTypo)).toEqual([true, true]);
});
