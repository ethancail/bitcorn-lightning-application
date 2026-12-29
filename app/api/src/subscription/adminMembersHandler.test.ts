// guards: trust, integrity
// Roster-union coverage for the admin Members list.
//
// WHY THIS FILE EXISTS: computeMembersListForTreasury had ZERO test
// coverage before this. The roster-union change alters BOTH which rows
// exist (channel peers ∪ subscription rows) and the case those rows
// carry (canonical lowercase). Both failure modes are silent: a missed
// subscription row simply does not render, and a case mismatch
// mis-classifies a lane with no error and no crash. Neither would fail
// any pre-existing test, because there were none.
//
// Test seam (no production-code change): adminMembersHandler,
// statusHandler and lanePurpose all statically import `../db`, which
// opens SQLite and mkdirs DB_DIR at module load (default /data/db, not
// writable here). Same discipline as detector.test.ts and
// tierScope.test.ts — point DB_DIR at a throwaway temp dir, run the
// real migration chain, then pull the modules in via dynamic import
// once env is set.

import { afterAll, describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type BetterSqlite3 from "better-sqlite3";

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-admin-members-"));
afterAll(() => fs.rmSync(TMP_DIR, { recursive: true, force: true }));
process.env.DB_DIR = TMP_DIR;
process.env.TREASURY_PUBKEY = process.env.TREASURY_PUBKEY ?? "02".padEnd(66, "a");

let db: BetterSqlite3.Database;
let computeMembersListForTreasury:
  typeof import("./adminMembersHandler").computeMembersListForTreasury;
let classifyLanePurpose: typeof import("./lanePurpose").classifyLanePurpose;

// 66-char lowercase hex pubkeys, distinct in their repeated byte so a
// failure message names which fixture is involved.
const CHANNELLED = "02" + "c1".repeat(32);
const CHANNELLESS = "03" + "c2".repeat(32);
const BOTH = "02" + "b0".repeat(32);

const NOW = 1_784_900_000_000;
const MS_PER_DAY = 86_400_000;

function seedChannel(peerPubkey: string, channelId: string): void {
  db.prepare(
    `INSERT INTO lnd_channels (
       channel_id, peer_pubkey, capacity_sat, local_balance_sat,
       remote_balance_sat, active, private, updated_at, first_seen_at
     ) VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?)`,
  ).run(channelId, peerPubkey, 1_000_000, 500_000, 500_000, NOW, NOW - 90 * MS_PER_DAY);
}

function seedSubscription(memberPubkey: string, tier = "current"): void {
  db.prepare(
    `INSERT INTO subscription (
       member_pubkey, deposit_address, derivation_path, paid_through,
       created_at, current_tier
     ) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    memberPubkey,
    `bcrt1q${memberPubkey.slice(2, 20)}`,
    `bitcorn:subscription:${memberPubkey.slice(0, 16)}`,
    NOW + 15 * MS_PER_DAY,
    NOW - 30 * MS_PER_DAY,
    tier,
  );
}

let txCounter = 0;
function seedPayment(memberPubkey: string, amountSats: number): void {
  db.prepare(
    `INSERT INTO subscription_payment (
       member_pubkey, txid, vout, amount_sats, amount_usd_cents_at_receipt,
       received_at, confirmed_at, period_extension_days, kind, admin_reason
     ) VALUES (?, ?, 0, ?, NULL, ?, ?, 30, 'onchain', NULL)`,
  ).run(memberPubkey, `tx${txCounter++}`, amountSats, NOW, NOW);
}

function seedContact(pubkey: string, tags: string): void {
  db.prepare(
    `INSERT INTO contacts (pubkey, name, notes, tags, source, created_at, updated_at)
     VALUES (?, ?, NULL, ?, 'manual', ?, ?)`,
  ).run(pubkey, `name-${pubkey.slice(0, 8)}`, tags, NOW, NOW);
}

function rowFor<T extends { member_pubkey: string }>(members: T[], pubkey: string) {
  return members.find((m) => m.member_pubkey === pubkey);
}

beforeAll(async () => {
  const { runMigrations } = await import("../db/migrate");
  runMigrations();
  ({ db } = await import("../db"));
  ({ computeMembersListForTreasury } = await import("./adminMembersHandler"));
  ({ classifyLanePurpose } = await import("./lanePurpose"));
});

beforeEach(() => {
  db.prepare("DELETE FROM subscription_payment").run();
  db.prepare("DELETE FROM subscription").run();
  db.prepare("DELETE FROM lnd_channels").run();
  db.prepare("DELETE FROM contacts").run();
  txCounter = 0;
});

// ─── The permitting controls ──────────────────────────────────────
//
// These are the tests that matter. A test that merely forbids the old
// behaviour ("no row is missing") passes on a handler that returns
// nothing at all. Each of these asserts that a row IS PRESENT and
// carries the RIGHT CONTENT.

describe("roster union — a subscription row is a member, channel or not", () => {
  it("a subscription row with NO channel produces a roster row, with its tier", () => {
    seedSubscription(CHANNELLESS, "current");
    seedContact(CHANNELLESS, "merchant");

    const result = computeMembersListForTreasury();
    const row = rowFor(result.members, CHANNELLESS);

    // Presence — the property the change exists to deliver.
    expect(
      row,
      `channel-less subscription row ${CHANNELLESS} is absent from the roster; ` +
        `roster contained: ${JSON.stringify(result.members.map((m) => m.member_pubkey))}`,
    ).toBeDefined();

    // Right content, asserted in the same test (anti-vacuity): the row
    // carries its enrolled tier, its lane, and the canonical pubkey.
    expect(row!.member_pubkey).toBe(CHANNELLESS);
    expect(row!.subscription_state).toBe("current");
    expect(row!.current_tier).toBe("current");
    expect(row!.lane_purpose).toBe("merchant_lane");
    expect(row!.paid_through).toBe(NOW + 15 * MS_PER_DAY);
  });

  it("a channelled peer still appears, unchanged, with its payment amount", () => {
    seedChannel(CHANNELLED, "111:1:0");
    seedSubscription(CHANNELLED, "worker_lapsed");
    seedPayment(CHANNELLED, 50_000);
    seedContact(CHANNELLED, "farmer");

    const result = computeMembersListForTreasury();
    const row = rowFor(result.members, CHANNELLED);

    expect(row, `channelled peer ${CHANNELLED} regressed out of the roster`).toBeDefined();
    expect(row!.subscription_state).toBe("worker_lapsed");
    expect(row!.current_tier).toBe("worker_lapsed");
    expect(row!.lane_purpose).toBe("farmer_lane");
    expect(row!.last_payment_amount_sats).toBe(50_000);
  });

  it("a channelled peer with NO subscription row still discriminates via Cases B-E", () => {
    // Pre-existing behaviour that the union must not disturb: a channel
    // peer with no contacts row and no subscription row is `unclassified`.
    seedChannel(CHANNELLED, "111:1:0");

    const result = computeMembersListForTreasury();
    const row = rowFor(result.members, CHANNELLED);

    expect(row).toBeDefined();
    expect(row!.subscription_state).toBe("unclassified");
    expect(row!.current_tier).toBeNull();
    expect(row!.lane_purpose).toBe("unclassified");
  });

  it("a peer with BOTH a channel and a subscription row appears exactly ONCE", () => {
    // UNION (not UNION ALL) dedupes. Without it the member would render
    // twice and be double-counted in totals.
    seedChannel(BOTH, "222:1:0");
    seedSubscription(BOTH, "current");
    seedContact(BOTH, "merchant");

    const result = computeMembersListForTreasury();
    const matching = result.members.filter((m) => m.member_pubkey === BOTH);

    expect(matching).toHaveLength(1);
    expect(matching[0].subscription_state).toBe("current");
  });
});

// ─── The case-normalization control (the binding constraint) ──────
//
// Lane classification GATES subscription scope. The roster must agree
// with every other subscription-scope consumer, all of which classify on
// the LOWERCASE pubkey (statusHandler.ts:97,144).
//
// Since the billing-pubkey-case fix (bitcorn-research specs/2026-10-28-
// billing-pubkey-case-normalization-spec.md), classifyLanePurpose matches
// contacts case-insensitively, so a contacts row in any case classifies by
// its tags. Before it, the lookup was a binary compare and a mixed-case
// contacts row was unreachable — the defect the second test below pinned.

describe("case normalization — the roster agrees with the subscription-scope path", () => {
  it("a MIXED-case channel row classifies on its lowercase form, like the scope path", () => {
    const mixed = "02" + "C1".repeat(32); // same pubkey as CHANNELLED, upper-cased
    expect(mixed.toLowerCase()).toBe(CHANNELLED); // fixture sanity

    seedChannel(mixed, "333:1:0");
    seedContact(CHANNELLED, "merchant"); // contacts holds the canonical lowercase form

    const result = computeMembersListForTreasury();

    // The roster emits the canonical pubkey, not the stored spelling.
    const row = rowFor(result.members, CHANNELLED);
    expect(
      row,
      `roster emitted a non-canonical pubkey; got ` +
        `${JSON.stringify(result.members.map((m) => m.member_pubkey))}`,
    ).toBeDefined();

    // Right content: merchant_lane. Since the billing-pubkey-case fix the
    // contacts lookup is case-insensitive, so this line no longer proves the
    // roster lowercased anything — the canonical-pubkey assertion above is
    // what pins that. It still pins that the roster row carries the lane.
    expect(row!.lane_purpose).toBe("merchant_lane");

    // And it agrees with what every scope consumer computes for this peer.
    expect(row!.lane_purpose).toBe(classifyLanePurpose(CHANNELLED));
  });

  it("a MIXED-case contacts row and a lowercase subscription row classify identically", () => {
    // The brief's named control — the 2026-09-18 roster records' "same
    // lane" control. It pins that the roster and the subscription-scope
    // path reach the SAME answer — no divergence.
    //
    // DELIBERATELY UPDATED by the billing-pubkey-case fix (spec §5.2, §5.3):
    // the shared answer for a mixed-case contacts row was `unclassified`,
    // because the contacts lookup was a binary compare. The fix makes it
    // case-insensitive, so the shared answer is now the row's own lane. This
    // line went red with `merchant_lane` under the fix and was updated, not
    // deleted; the relationship assertion is unchanged.
    const mixedContact = "03" + "C2".repeat(32);
    expect(mixedContact.toLowerCase()).toBe(CHANNELLESS); // fixture sanity

    seedContact(mixedContact, "merchant");
    seedSubscription(CHANNELLESS, "current");

    const result = computeMembersListForTreasury();
    const row = rowFor(result.members, CHANNELLESS);

    expect(row).toBeDefined();
    expect(row!.member_pubkey).toBe(CHANNELLESS);
    // Identical to the scope path — the in-scope guarantee.
    expect(row!.lane_purpose).toBe(classifyLanePurpose(CHANNELLESS));
    // ...and that shared answer is the contact's own lane, `merchant_lane`:
    // a member entered in mixed case is classified, and so in scope.
    expect(row!.lane_purpose).toBe("merchant_lane");
  });
});

// ─── One read for everybody ───────────────────────────────────────
//
// The API answers nobody while the list is made, so its cost must not grow by a
// query per member. Also catches a list that shows an older payment's amount.

it("reads the database as often for forty members as for one", () => {
  const prepare = vi.spyOn(db, "prepare");
  const queriesFor = (n: number) => {
    for (let i = 0; i < n; i++) {
      const pubkey = "02" + (n * 100 + i).toString(16).padEnd(64, "0");
      seedSubscription(pubkey);
      seedChannel(`03${pubkey.slice(2)}`, `${n}:${i}:0`);
    }
    prepare.mockClear();
    const members = computeMembersListForTreasury().members.length;
    return { members, queries: prepare.mock.calls.length };
  };
  try {
    const one = queriesFor(1);
    const many = queriesFor(40);
    expect([one.members, many.members]).toEqual([2, 82]);
    expect(many.queries).toBe(one.queries);
  } finally {
    prepare.mockRestore();
  }
});

it("shows the amount of the newest onchain payment", () => {
  seedSubscription(CHANNELLESS);
  seedPayment(CHANNELLESS, 70_000);
  db.prepare("UPDATE subscription_payment SET received_at = received_at + 1000").run();
  seedPayment(CHANNELLESS, 50_000);
  expect(rowFor(computeMembersListForTreasury().members, CHANNELLESS)!.last_payment_amount_sats).toBe(70_000);
});

// ─── Who counts as a member ───────────────────────────────────────
//
// Somebody is a member as long as they pay, with or without a channel (Ethan,
// R-56 and 2026-12-28). Catches ACINQ, a member who stopped paying or a node
// that never paid in the total, and a total that differs from the revenue panel's.

describe("the total counts members only", () => {
  const ACINQ = "03864ef025fde8fb587d989186ce6a4a186895ee44a926bfc370e2c366597a3f8f";

  it("those who pay count, channel or not; ACINQ and those who stopped or never paid don't", async () => {
    const { computeSubscriptionRevenueForTreasury } = await import("./revenueHandler");
    const STOPPED = ["worker_lapsed", "routing_lapsed", "close_due"].map((tier, i) => [`02${`d${i}`.repeat(32)}`, tier]);
    seedSubscription(CHANNELLESS, "current");
    seedChannel(BOTH, "222:1:0");
    seedSubscription(BOTH, "current");
    for (const [pubkey, tier] of STOPPED) seedSubscription(pubkey, tier);
    seedPayment(STOPPED[0][0], 50_000);
    seedSubscription(CHANNELLED, "prepay");
    seedChannel(ACINQ, "333:1:0");

    const { members, totals } = computeMembersListForTreasury();
    const standing = (pubkey: string) => rowFor(members, pubkey)!.standing;
    expect([CHANNELLESS, BOTH].map(standing)).toEqual(["member", "member"]);
    expect(STOPPED.map(([pubkey]) => standing(pubkey))).toEqual(["stopped", "stopped", "stopped"]);
    expect([CHANNELLED, ACINQ].map(standing)).toEqual(["other", "other"]);
    expect(rowFor(members, STOPPED[0][0])!.last_payment_amount_sats).toBe(50_000); // the history stays

    expect(totals.total_members).toBe(2);
    expect(computeSubscriptionRevenueForTreasury(db, NOW).totals.member_count).toBe(2);
    expect(Object.values(totals.by_state).reduce((a, b) => a + b, 0)).toBe(members.length);
  });
});
