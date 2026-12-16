// guards: money
// The amounts on the treasury's subscription revenue report: dollars from
// cents, and the sats joined to a channel by lowercased pubkey.

import { describe, it, expect } from "vitest";
import { buildRevenueLookup, fmtUsdCents, topEarners } from "./subscriptionRevenueView";
import type { MemberRevenueRow } from "../api/client";

const PK_A = "02" + "a".repeat(64);
const PK_B = "02" + "b".repeat(64);

function revenue(
  pubkey: string,
  total_sats: number,
  extra?: Partial<MemberRevenueRow>,
): MemberRevenueRow {
  return {
    member_pubkey: pubkey,
    total_sats,
    total_usd_cents: 0,
    payment_count: 1,
    window_sats: 0,
    window_payment_count: 0,
    ...extra,
  };
}

describe("topEarners", () => {
  it("carries usd cents and payment count through", () => {
    const rows = topEarners(
      [revenue(PK_A, 50_000, { total_usd_cents: 3_127, payment_count: 9 })],
      [],
    );
    expect(rows[0]).toMatchObject({ total_usd_cents: 3_127, payment_count: 9 });
  });
});

describe("buildRevenueLookup", () => {
  // Ethan's W2 ruling, 2026-12-10: the row's pubkey is mixed-case, so the test
  // proves the lowercasing. AdminMembers reads the map with
  // revenue.get(pubkey.toLowerCase()).
  it("keys by lowercased pubkey so mixed-case channel pubkeys still join", () => {
    const PK_MIXED = "02" + "aB".repeat(32);
    const map = buildRevenueLookup([revenue(PK_MIXED, 50_000)]);
    expect(map.get(PK_MIXED.toLowerCase())?.total_sats).toBe(50_000);
    expect(map.get(PK_MIXED.toUpperCase().toLowerCase())?.total_sats).toBe(50_000);
    expect(map.get(PK_B)).toBeUndefined();
  });
});

describe("fmtUsdCents", () => {
  it("formats cents as dollars with two decimals", () => {
    expect(fmtUsdCents(3_127)).toBe("$31.27");
    expect(fmtUsdCents(0)).toBe("$0.00");
    expect(fmtUsdCents(123_456_789)).toBe("$1,234,567.89");
  });
});
