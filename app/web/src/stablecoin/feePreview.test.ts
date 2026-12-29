// guards: money, consent-text
// catches: a fee that nobody knows shown as no fee at all, and a sub-cent fee shown as 0.00.
//
// THE VACUOUS-GREEN TRAP THIS AVOIDS: at 0 bps a "known" preview and an "unknown"
// one both come to 0. Every discriminating case below uses 25 bps, the launch
// rate, so "unknown" (null) and "zero fee" (0n) can be told apart.
//
// The sums themselves, and who bears the fee, are amountTyped.test.ts's.

import { expect, it } from "vitest";
import { formatUsdcExact } from "./contract";
import { feePreviewSplit } from "./feePreview";

const LAUNCH_BPS = 25; // 0.25%

it("refuses: no figures while the rate isn't known, and never a fee of zero", () => {
  expect(feePreviewSplit(null, "45000.00")).toBeNull();
});

it("permits: a rate of zero is knowledge, and its fee is zero", () => {
  expect(feePreviewSplit(0, "45000.00")).toEqual({ pays: 45_000_000_000n, fee: 0n, gets: 45_000_000_000n });
  expect(feePreviewSplit(LAUNCH_BPS, "0")?.fee).toBe(0n);
});

it("refuses: no figures for what isn't an amount", () => {
  for (const typed of ["", "abc", "1.0000001"]) expect(feePreviewSplit(LAUNCH_BPS, typed)).toBeNull();
});

it("a sub-cent fee is shown as the fee it is, not as 0.00", () => {
  const { fee } = feePreviewSplit(LAUNCH_BPS, "1")!;
  expect(formatUsdcExact(fee)).toBe("0.002525"); // of 1.01
});
