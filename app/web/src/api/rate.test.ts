// guards: consent-text
// pay-from-node G3 ruling R7 (2026-11-06): a stale rate is dated with its day
// when it is not from today; from today, the time alone. This is the price
// context a member sees on a page where money moves, before agreeing (Ethan's
// W6 ruling (1), 2026-12-11). The page tests (Payments.rateState,
// WithdrawBitcoin.simplified R6, PayFromNodeModal R7) see only "Price as of".
//
// Each case is an exact string, so each fails if the other branch runs: the
// today case gains " on <date>", and the older case loses it.

import { describe, it, expect } from "vitest";
import { rateNote } from "./rate";
import type { ExchangeRate } from "./client";

describe("rateNote, state \"stale\"", () => {
  const AT = new Date(2026, 10, 5, 23, 40).getTime(); // 5 Nov, 11:40 PM local
  const time = new Date(AT).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const day = new Date(AT).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  const stale: ExchangeRate = { usd: 60_000, source: "coinbase", fetched_at: AT, age_ms: 601_000, state: "stale" };

  it("from today: the time alone", () => {
    expect(rateNote(stale, new Date(2026, 10, 5, 23, 55).getTime())).toBe(`Price as of ${time}`);
  });

  it("not from today: the time and the date", () => {
    expect(rateNote(stale, new Date(2026, 10, 6, 2, 0).getTime())).toBe(`Price as of ${time} on ${day}`);
  });
});
