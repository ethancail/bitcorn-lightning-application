// guards: money, consent-text
// catches: a fee that nobody knows shown as no fee at all, and a sub-cent fee shown as 0.00;
// lines that don't add up, or say that they get another amount than was typed or more than they do.
//
// THE VACUOUS-GREEN TRAP THIS AVOIDS: at 0 bps a "known" preview and an "unknown"
// one both come to 0. Every discriminating case below uses 25 bps, the launch
// rate, so "unknown" (null) and "zero fee" (0n) can be told apart.
//
// The sums themselves, and who bears the fee, are amountTyped.test.ts's.

import { expect, it } from "vitest";
import { parseUsdcAmount } from "./contract";
import { feePreviewSplit, shownBill } from "./feePreview";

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

const units = (shown: string) => parseUsdcAmount(shown.replaceAll(",", ""))!;
const AMOUNTS = ["0.01", "0.10", "1", "4", "25", "999.99", "1000", "10000"];
it("the three lines add up and say what was typed: nobody is promised more than they get, nor told that less leaves or is taken", () => {
  for (const bps of [0, LAUNCH_BPS, 100]) for (const typed of [...AMOUNTS, ...Array.from({ length: 3000 }, (_, i) => `${Math.floor(i / 100)}.${String(i % 100).padStart(2, "0")}`).slice(1)]) {
    const bill = feePreviewSplit(bps, typed)!, shown = shownBill(bill, typed);
    const [pays, fee, gets] = [shown.pays, shown.fee, shown.gets].map(units);
    const ok = pays === bill.pays && fee + gets === pays && gets === units(typed) && gets <= bill.gets && fee >= bill.fee && (fee === 0n) === (bps === 0);
    if (!ok) throw new Error(`${typed} at ${bps}: ${JSON.stringify(shown)}`);
  }
  expect(shownBill(feePreviewSplit(LAUNCH_BPS, "25")!, "25")).toEqual({ pays: "25.07", fee: "0.07", gets: "25.00" });
});

it("typed to a fraction of a cent, they aren't shown to get less than that: then every digit is there", () => {
  const { gets, fee, pays } = shownBill(feePreviewSplit(LAUNCH_BPS, "25.005")!, "25.005");
  expect([units(gets) >= units("25.005"), units(fee) + units(gets) === units(pays)]).toEqual([true, true]);
});
