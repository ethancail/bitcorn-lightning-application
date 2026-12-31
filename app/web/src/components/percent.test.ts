// guards: money, logic
// catches: a share typed in percent that is saved as another number (62.5 as 63, or as 625).

import { expect, it } from "vitest";
import { percentText, ppmFromPercent } from "./percent";

it("a share is saved as the number typed, or not at all", () => {
  expect(["62.5", " 62.5 % ", "62.", ".05", "0", "100"].map(ppmFromPercent)).toEqual([625_000, 625_000, 620_000, 500, 0, 1_000_000]);
  expect(["62,5", "625", "100.0001", "62.50001", "6 2", "1e2", "-5", "$5", ".", ""].map(ppmFromPercent)).toEqual(Array(10).fill(null));
});

it("every saved share, shown and typed again as it stands, stays the same", () => {
  for (let ppm = 0; ppm <= 1_000_000; ppm += 7) if (ppmFromPercent(percentText(ppm)) !== ppm) expect(percentText(ppm)).toBe(ppm);
});
