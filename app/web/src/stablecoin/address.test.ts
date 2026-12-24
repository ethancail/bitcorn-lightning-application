// guards: money
// catches: money sent to an address with a mistyped letter, which nobody can get back.

import { expect, it } from "vitest";
import { hasTypo } from "./address";

const GOOD = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";

it("a wrong letter in an address with capitals is noticed; one without capitals has no check to fail", () => {
  expect([GOOD, GOOD.toLowerCase()].map(hasTypo)).toEqual([false, false]);
  expect([GOOD.replace("b906", "b916"), GOOD.replace("F79", "f79"), "0x" + GOOD.slice(2).toUpperCase()].map(hasTypo)).toEqual([true, true, true]);
});
