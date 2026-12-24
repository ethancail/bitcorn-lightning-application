// guards: money
import { describe, it, expect, vi, beforeEach } from "vitest";
import Database from "better-sqlite3";

// Stub the singleton db module so importing ./recommendationEngine (which
// imports ../db) doesn't try to mkdir /data/db on the test host — same
// pattern as base/store.test.ts.
//
// ⚠ THE TABLE IS CREATED HERE, NOT JUST THE DATABASE. getConfig() runs
// `SELECT * FROM member_liquidity_advisor_config` on every computeRecommendation
// call, and better-sqlite3 throws at prepare() on a missing table — so a bare
// `new Database(":memory:")` (which is all this mock used to be, when the only
// test subject was describeSustainedRuns) makes every engine test die in setup
// rather than assert. Columns and defaults mirror migrations 027 + 028 + 032;
// only the ones getConfig() reads are declared.
vi.mock("../db", () => {
  const d = new Database(":memory:");
  d.exec(`
    CREATE TABLE member_liquidity_advisor_config (
      id                                INTEGER PRIMARY KEY DEFAULT 1,
      target_mid_pct                    REAL    NOT NULL DEFAULT 0.50,
      min_loop_sats                     INTEGER NOT NULL DEFAULT 50000,
      max_loop_sats                     INTEGER NOT NULL DEFAULT 2000000,
      floor_sats                        INTEGER NOT NULL DEFAULT 10000,
      min_channel_capacity_sat          INTEGER NOT NULL DEFAULT 500000,
      merchant_recommended_capacity_sat INTEGER NOT NULL DEFAULT 2000000,
      farmer_recommended_capacity_sat   INTEGER NOT NULL DEFAULT 1000000
    )
  `);
  d.exec(`INSERT INTO member_liquidity_advisor_config (id) VALUES (1)`);
  return { db: d };
});

// Drive-mode P3 (R40(2)): the recommended minimum is the one formula's live
// size (advisorMinimum.ts), read from tables this in-memory mock does not
// have. These tests characterise the engine's BRANCHING given a minimum, so
// it is stubbed at the sizes the fixtures below were built around (merchant
// 2,000,000, farmer 1,000,000). advisorMinimum.test.ts tests the real size.
vi.mock("./advisorMinimum", () => ({
  advisorMinimumSats: (role: string) => (role === "merchant" ? 2_000_000 : 1_000_000),
}));

// Resolves to the mock above, so this IS the in-memory handle — which is what
// lets the one test that needs a non-default floor_sats set it (see
// "farmer's SECOND manual_recovery" below).
import { db as memDb } from "../db";
import { computeRecommendation } from "./recommendationEngine";
import type { ChannelClassification } from "./channelClassifier";
import type { LoopAvailability } from "./loopAvailability";

// ═══════════════════════════════════════════════════════════════════════════
// FIXTURES
//
// Capacities are chosen to clear the per-role undersized pre-emption, which
// fires BEFORE any band check and would otherwise swallow every case below:
// merchant needs >= 2,000,000 and farmer >= 1,000,000 (the stubbed minimum
// above). memberLocalPct is a FRACTION, not a percentage.
// ═══════════════════════════════════════════════════════════════════════════

const DEFAULT_FLOOR_SATS = 10_000;

beforeEach(() => {
  // Restore the seeded default; one test below writes a non-default floor.
  memDb
    .prepare("UPDATE member_liquidity_advisor_config SET floor_sats = ? WHERE id = 1")
    .run(DEFAULT_FLOOR_SATS);
});

function classification(over: Partial<ChannelClassification> = {}): ChannelClassification {
  const capacitySat = over.capacitySat ?? 2_000_000;
  const memberLocalSat = over.memberLocalSat ?? 1_000_000;
  return {
    channelId: "1x1x1",
    capacitySat,
    memberLocalSat,
    treasuryLocalSat: capacitySat - memberLocalSat,
    memberLocalPct: memberLocalSat / capacitySat,
    state: "healthy",
    urgency: "none",
    consecutiveNonHealthyRuns: 0,
    classifiedAt: 0,
    channelRole: "unknown",
    ...over,
  };
}

/** loopd never answered: the classified reason is the only cause signal. */
function loopDown(reason: "credentials_absent" | "unreachable"): LoopAvailability {
  return {
    loopDaemonRunning: false,
    loopOutAvailable: false,
    loopInAvailable: false,
    loopOutTerms: null,
    loopInTerms: null,
    unavailableReason: reason,
  };
}

/**
 * The daemon IS up, and only the terms fetch failed (loopAvailability.ts's
 * terms catches, reached after loopDaemonRunning is already true). There is no
 * unavailability reason, because the daemon is not unavailable.
 */
function loopUpTermsFailed(): LoopAvailability {
  return {
    loopDaemonRunning: true,
    loopOutAvailable: false,
    loopInAvailable: false,
    loopOutTerms: null,
    loopInTerms: null,
    unavailableReason: null,
  };
}

/** Daemon up and terms served — the ordinary working case. */
function loopUp(): LoopAvailability {
  return {
    loopDaemonRunning: true,
    loopOutAvailable: true,
    loopInAvailable: true,
    loopOutTerms: { minSats: 250_000, maxSats: 500_000 },
    loopInTerms: { minSats: 250_000, maxSats: 500_000 },
    unavailableReason: null,
  };
}

/** Every state in which Loop cannot carry the swap the band calls for. */
const LOOP_UNAVAILABLE: Array<[string, LoopAvailability]> = [
  ["unreachable", loopDown("unreachable")],
  ["credentials_absent", loopDown("credentials_absent")],
  ["daemon up, terms fetch failed", loopUpTermsFailed()],
];

// ═══════════════════════════════════════════════════════════════════════════
// BANDS AND PRE-EMPTIONS (loop-unavailability spec §6).
//
// All of this was unpinned, so a fix that inverted a band would have shipped
// green.
// ═══════════════════════════════════════════════════════════════════════════

describe("merchant band — healthy at localPct >= 0.30", () => {
  it("returns action none at exactly 0.30", () => {
    const rec = computeRecommendation(
      classification({
        channelRole: "merchant",
        capacitySat: 2_000_000,
        memberLocalSat: 600_000, // exactly 0.30
      }),
      loopUp(),
    );
    expect(rec.action).toBe("none");
    expect(rec.urgency).toBe("none");
  });

  it("falls out of the healthy band just below 0.30", () => {
    const rec = computeRecommendation(
      classification({
        channelRole: "merchant",
        capacitySat: 2_000_000,
        memberLocalSat: 599_000, // 0.2995
      }),
      loopUp(),
    );
    expect(rec.action).not.toBe("none");
  });
});

describe("farmer band — healthy at localPct <= 0.70", () => {
  it("returns action none at exactly 0.70", () => {
    const rec = computeRecommendation(
      classification({
        channelRole: "farmer",
        capacitySat: 1_000_000,
        memberLocalSat: 700_000, // exactly 0.70
      }),
      loopUp(),
    );
    expect(rec.action).toBe("none");
    expect(rec.urgency).toBe("none");
  });

  it("falls out of the healthy band just above 0.70", () => {
    const rec = computeRecommendation(
      classification({
        channelRole: "farmer",
        capacitySat: 1_000_000,
        memberLocalSat: 701_000, // 0.701
      }),
      loopUp(),
    );
    expect(rec.action).not.toBe("none");
  });
});

// A healthy node is shown no money action, whether or not Loop is up: a dead
// daemon must not turn healthy into manual_recovery.
describe("healthy-band silence survives a dead daemon", () => {
  it("a healthy farmer whose loopd is unreachable gets action none", () => {
    const rec = computeRecommendation(
      classification({
        channelRole: "farmer",
        capacitySat: 1_000_000,
        memberLocalSat: 500_000, // 0.50
      }),
      loopDown("unreachable"),
    );
    expect(rec.action).toBe("none");
  });

  it("a healthy merchant whose Loop credentials are absent gets action none", () => {
    const rec = computeRecommendation(
      classification({
        channelRole: "merchant",
        capacitySat: 2_000_000,
        memberLocalSat: 1_000_000, // 0.50
      }),
      loopDown("credentials_absent"),
    );
    expect(rec.action).toBe("none");
  });
});

// ⚠ THE TWO PRE-EMPTION IDENTIFIERS ARE DIFFERENT PER ROLE, and they key off
// OPPOSITE channel-state families: merchant `repeatedDepletion` wants
// receive_heavy/receive_exhausted, farmer `repeatedFilling` wants
// send_heavy/send_saturated. A test written against the wrong family pins
// nothing and passes anyway — so each role gets a negative control using the
// OTHER role's state family. That control also pins the fall-through: with
// Loop unable to carry the swap, in any of its unavailable states, the advice
// is manual_recovery, never a Loop In or Loop Out it cannot do.
describe("merchant pre-emption — undersized || repeatedDepletion", () => {
  it("undersized beats the unhealthy band", () => {
    const rec = computeRecommendation(
      classification({
        channelRole: "merchant",
        capacitySat: 1_999_999, // one sat under the merchant minimum
        memberLocalSat: 200_000,
        state: "receive_exhausted",
      }),
      loopDown("unreachable"),
    );
    expect(rec.action).toBe("channel_upgrade");
  });

  it("repeatedDepletion fires on the RECEIVE state family", () => {
    const rec = computeRecommendation(
      classification({
        channelRole: "merchant",
        capacitySat: 2_000_000, // not undersized
        memberLocalSat: 200_000,
        state: "receive_exhausted",
        consecutiveNonHealthyRuns: 3,
      }),
      loopDown("unreachable"),
    );
    expect(rec.action).toBe("channel_upgrade");
  });

  it("does NOT fire on the farmer's state family — proves the identifier is role-correct; manual_recovery in every Loop-unavailable state", () => {
    for (const [name, loop] of LOOP_UNAVAILABLE) {
      const rec = computeRecommendation(
        classification({
          channelRole: "merchant",
          capacitySat: 2_000_000,
          memberLocalSat: 200_000,
          state: "send_saturated", // the FARMER family; merchant must ignore it
          consecutiveNonHealthyRuns: 3,
        }),
        loop,
      );
      expect(rec.action, name).not.toBe("channel_upgrade");
      expect(rec.action, name).toBe("manual_recovery");
    }
  });
});

describe("farmer pre-emption — undersized || repeatedFilling", () => {
  it("undersized beats the unhealthy band", () => {
    const rec = computeRecommendation(
      classification({
        channelRole: "farmer",
        capacitySat: 999_999, // one sat under the farmer minimum
        memberLocalSat: 900_000,
        state: "send_saturated",
      }),
      loopDown("unreachable"),
    );
    expect(rec.action).toBe("channel_upgrade");
  });

  it("repeatedFilling fires on the SEND state family", () => {
    const rec = computeRecommendation(
      classification({
        channelRole: "farmer",
        capacitySat: 1_000_000, // not undersized
        memberLocalSat: 900_000,
        state: "send_saturated",
        consecutiveNonHealthyRuns: 3,
      }),
      loopDown("unreachable"),
    );
    expect(rec.action).toBe("channel_upgrade");
  });

  it("does NOT fire on the merchant's state family — proves the identifier is role-correct; manual_recovery in every Loop-unavailable state", () => {
    for (const [name, loop] of LOOP_UNAVAILABLE) {
      const rec = computeRecommendation(
        classification({
          channelRole: "farmer",
          capacitySat: 1_000_000,
          memberLocalSat: 900_000,
          state: "receive_heavy", // the MERCHANT family; farmer must ignore it
          consecutiveNonHealthyRuns: 3,
        }),
        loop,
      );
      expect(rec.action, name).not.toBe("channel_upgrade");
      expect(rec.action, name).toBe("manual_recovery");
    }
  });
});

/**
 * The farmer's SECOND manual_recovery return — the one that sets
 * `loopAvailable: true`, because Loop is working and the balance is simply too
 * small to withdraw.
 *
 * ⚠ Reaching it requires a non-default `floor_sats`. With the seeded default
 * (10,000) it is UNREACHABLE: the guard is `amount <= 0` after
 * `amount = min(amount, memberLocalSat - floorSats)`, and a farmer in this band
 * already holds more than 0.70 of a >= 1,000,000-sat channel, so
 * `memberLocalSat - 10_000` is always comfortably positive. It becomes reachable
 * exactly when the configured reserve floor meets or exceeds the farmer's whole
 * local balance — a legitimate operator setting, and the only way in.
 */
describe("farmer's SECOND manual_recovery — Loop up, balance too small", () => {
  it("recommends no withdrawal below the reserve floor, and keeps loopAvailable true", () => {
    memDb
      .prepare("UPDATE member_liquidity_advisor_config SET floor_sats = ? WHERE id = 1")
      .run(1_000_000); // exceeds memberLocalSat below

    const rec = computeRecommendation(
      classification({
        channelRole: "farmer",
        capacitySat: 1_000_000,
        memberLocalSat: 900_000, // 0.90 — in the Loop Out band
        state: "send_saturated",
      }),
      loopUp(),
    );

    expect(rec.action).toBe("manual_recovery");
    expect(rec.loopAvailable).toBe(true);
  });
});
