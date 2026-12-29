// guards: logic
// catches: a past day with no known price drawn at today's price, on the three Bitcoin charts; a day the USDA
// has no corn price for drawn at the last month's
import { describe, expect, it } from "vitest";
import { btcPriceOn } from "./btcPriceOn";
import { interpolateCornPrices, ratioPoints } from "./CornBitcoinChart";

const TODAY = "2027-03-03";
const historic = new Map([["2027-03-01", 70_000]]);
const day = (date: string, btc: number | null = null) => ({ date, btc });

describe("a day's Bitcoin price", () => {
  it("unknown to both sources: null, though the live price is known", () => {
    expect(btcPriceOn(day("2027-03-02"), TODAY, historic, 99_000)).toBeNull();
  });

  it("known: the history first, then Coinbase's, and the live price for today", () => {
    expect(btcPriceOn(day("2027-03-01", 60_000), TODAY, historic, 99_000)).toBe(60_000);
    expect(btcPriceOn(day("2027-03-01"), TODAY, historic, 99_000)).toBe(70_000);
    expect(btcPriceOn(day(TODAY), TODAY, historic, 99_000)).toBe(99_000);
  });

  // A dropped day would join the line across the gap.
  it("the corn chart keeps the unknown day, with no ratio", () => {
    const days = [day("2027-03-01", 60_000), day("2027-03-02"), day(TODAY, 80_000)];
    const corn = new Map(days.map((d) => [d.date, 4]));
    expect(ratioPoints(days, corn).map((p) => p.ratio)).toEqual([15_000, null, 20_000]);
  });
});

it("a day's corn price: the last published month's to its end, none after it", () => {
  const corn = interpolateCornPrices(
    [{ year: 2026, month: 12, price: 4 }, { year: 2027, month: 1, price: 5 }],
    ["2027-01-15", "2027-01-31", "2027-02-01", TODAY],
  );
  expect([...corn]).toEqual([["2027-01-15", 5], ["2027-01-31", 5]]);
});
