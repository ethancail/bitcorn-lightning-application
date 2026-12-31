// guards: money, logic
// catches: an answer that still leaves the channel too big for a limit, or loosens a limit further than it needs.

import { expect, it } from "vitest";
import { biggestNow, limitsFor, walletFor } from "./biggestChannel";

/** What a new treasury starts with (migration 013). */
const START = { max_peer_capacity_sats: 300_000, max_daily_deploy_sats: 400_000, min_onchain_reserve_sats: 300_000, max_deploy_ratio_ppm: 600_000 };

it("the limits for a member and for a day let the answer through, and nothing bigger", () => {
  for (const size of [100_000, 350_000, 5_000_000, 16_777_215]) {
    expect(biggestNow({ ...START, ...limitsFor(size, START) })).toBe(size);
  }
  expect(limitsFor(350_000, START)).toEqual({ max_peer_capacity_sats: 350_000 });
  expect(limitsFor(5_000_000, START)).toEqual({ max_peer_capacity_sats: 5_000_000, max_daily_deploy_sats: 5_000_000 });
});

it("an answer that needs no change changes nothing, and a wider limit stays as it is", () => {
  expect(limitsFor(300_000, START)).toEqual({});
  expect(limitsFor(800_000, { ...START, max_peer_capacity_sats: 1_000_000 })).toEqual({ max_daily_deploy_sats: 800_000 });
});

it("the wallet must hold the channel, what stays there, and the share that may not go into channels", () => {
  expect(walletFor(5_000_000, START)).toBe(8_333_334);
  expect(walletFor(100_000, START)).toBe(400_000);
  expect(walletFor(100_000, { ...START, max_deploy_ratio_ppm: 0 })).toBeNull();
});
