// Stage 5b — admin members list batched discrimination.
//
// Source of truth:
//   - bitcorn-research/specs/2026-05-20-stage-5b-admin-members-list.md
//     §2 (data model + batched derivation) and §4.2 (response shape)
//   - decisions/2026-05-18-subscription-stage-5a-follow-up-deltas.md §7
//     (member-local proxy is a reusable primitive; this endpoint is a
//     *cross-member* admin endpoint, NOT a proxy — see spec §4.4)
//
// Per spec §10.2: the implementation runs the existing per-pubkey Cases
// A-E discrimination (statusHandler.computeStatusCase) in a loop across the
// roster. Everything it decides from is read BEFORE the loop, once for the
// whole roster, because the API answers nobody while this runs.
//
// Roster membership (decisions/2026-09-18-channel-less-subscription-row-
// roster-semantics.md): a channel doesn't make somebody a member, so the row
// source is the UNION of channel peers and subscription rows — this endpoint
// is the enrollment ledger, not a view of open channels. Who on it is a member
// NOW is each row's `standing` (memberStanding, below).
//
// Naming convention note (small spec deviation worth flagging):
// the spec §2.1 / §4.2 uses dash-form for lane_purpose values
// ("merchant-lane") but underscore-form for subscription_state values
// ("external_peer"). The application's internal vocabulary uses
// underscores throughout (statusHandler emits "current_tier",
// lanePurpose.ts emits "merchant_lane"). This handler normalizes to
// underscores in the response — keeps the response shape internally
// consistent and avoids the consumer translating between forms. The
// deviation is small and worth recording in the post-ship deltas.

import { db } from "../db";
import { computeStatusCase, type ChannelRow, type StatusReads, type SubscriptionRow } from "./statusHandler";
import { lanePurposeFrom, type LanePurpose } from "./lanePurpose";
import { getSubscriptionPolicy } from "./policy";
import { contactsByPubkey } from "../utils/contact-pubkey";

// Mirror of the eleven panel-state vocabulary from parent spec §6.1
// (5 tier values from SubscriptionStatusApplicable + 5 reasons from
// SubscriptionStatusNotApplicable).
export type SubscriptionStateKey =
  | "current"
  | "prepay"
  | "worker_lapsed"
  | "routing_lapsed"
  | "close_due"
  | "external_peer"
  | "unclassified"
  | "not_yet_allocated"
  | "missing"
  | "no_channel";

const ALL_STATES: readonly SubscriptionStateKey[] = [
  "current",
  "prepay",
  "worker_lapsed",
  "routing_lapsed",
  "close_due",
  "external_peer",
  "unclassified",
  "not_yet_allocated",
  "missing",
  "no_channel",
];

/**
 * Somebody is a member as long as they pay, with or without a channel (Ethan,
 * R-56 and 2026-12-28). `current` is the tier of a membership that is paid, its
 * days of grace included; the three lapsed ones paid once and stopped. Everybody
 * else never paid, or has no subscription at all, such as ACINQ.
 *
 * The revenue panel's member_count is the same rule in SQL (revenueHandler.ts).
 */
export type MemberStanding = "member" | "stopped" | "other";

function memberStanding(state: SubscriptionStateKey): MemberStanding {
  switch (state) {
    case "current":
      return "member";
    case "worker_lapsed":
    case "routing_lapsed":
    case "close_due":
      return "stopped";
    default:
      return "other";
  }
}

export interface AdminMembersRow {
  member_pubkey: string;
  lane_purpose: LanePurpose;
  subscription_state: SubscriptionStateKey;
  standing: MemberStanding;
  /** Set only when subscription_state is one of the 5 tier values. */
  current_tier: Extract<
    SubscriptionStateKey,
    "current" | "prepay" | "worker_lapsed" | "routing_lapsed" | "close_due"
  > | null;
  paid_through: number | null;
  last_payment_at: number | null;
  last_payment_amount_sats: number | null;
}

export interface AdminMembersResponse {
  fetched_at: number;
  members: AdminMembersRow[];
  totals: {
    /** Rows whose standing is `member`. */
    total_members: number;
    /** Every row, whatever its standing. */
    by_state: Record<SubscriptionStateKey, number>;
  };
}

interface RosterRow {
  member_pubkey: string;
}

/** The status reads and each member's last onchain payment, for the whole roster. */
function readRoster(): StatusReads & { lastPaymentSats: Map<string, number> } {
  const subscriptions = new Map<string, SubscriptionRow>();
  for (const row of db
    .prepare(
      `SELECT member_pubkey, deposit_address, paid_through, created_at,
              last_payment_txid, last_payment_at, current_tier
       FROM subscription`,
    )
    .all() as SubscriptionRow[]) {
    subscriptions.set(row.member_pubkey, row);
  }
  const channels = new Map<string, ChannelRow>();
  for (const row of db
    .prepare(
      `SELECT peer_pubkey, channel_id, first_seen_at, updated_at
       FROM lnd_channels ORDER BY first_seen_at ASC NULLS LAST`,
    )
    .all() as Array<ChannelRow & { peer_pubkey: string }>) {
    if (!channels.has(row.peer_pubkey)) channels.set(row.peer_pubkey, row);
  }
  // Sentinel admin_override rows are excluded — they have amount_sats=0 and would
  // replace the most recent real payment in the display, which is misleading.
  // Beside MAX(), SQLite takes the other column from the row that holds it.
  const lastPayments = db
    .prepare(
      `SELECT member_pubkey, amount_sats, MAX(received_at) FROM subscription_payment
       WHERE kind = 'onchain' GROUP BY member_pubkey`,
    )
    .all() as Array<{ member_pubkey: string; amount_sats: number }>;
  const contacts = contactsByPubkey();
  const policy = getSubscriptionPolicy();
  return {
    subscription: (pubkey) => subscriptions.get(pubkey),
    policy: () => policy,
    channel: (pubkey) => channels.get(pubkey),
    lane: (pubkey) => lanePurposeFrom(pubkey, contacts.get(pubkey)),
    lastPaymentSats: new Map(lastPayments.map((p) => [p.member_pubkey, p.amount_sats])),
  };
}

/**
 * The roster: every distinct member pubkey, canonical lowercase.
 *
 * The ONE source for "who is on the roster" — this handler and the
 * public-alias refresh (publicAlias.ts) both read it, so the refresh's
 * coverage cannot drift from the rows the roster renders (D7 §7).
 *
 * The roster is normalized to lowercase HERE, once, because this is
 * the only place the two sources meet. `subscription` stores
 * lowercase; `lnd_channels` stores whatever LND handed the sync loop
 * (persist-channels.ts binds partner_public_key verbatim) and
 * `contacts` stores as-entered. Both `contacts.pubkey` and
 * `lnd_channels.peer_pubkey` are binary-collated TEXT, so case decides
 * whether a direct comparison matches at all, and whether the UNION
 * below sees one member or two. The lane does not depend on it:
 * classifyLanePurpose ignores case (lanePurpose.ts).
 *
 * UNION, not UNION ALL: it dedupes, so a member holding both a channel
 * and a subscription row yields exactly one roster row.
 */
export function listRosterPubkeys(): string[] {
  const rosterRows = db
    .prepare(
      `SELECT lower(peer_pubkey) AS member_pubkey FROM lnd_channels
       UNION
       SELECT lower(member_pubkey) AS member_pubkey FROM subscription`,
    )
    .all() as RosterRow[];
  return rosterRows.map((r) => r.member_pubkey);
}

/**
 * Returns the admin members list. One row per distinct member pubkey in
 * the roster — the union of the treasury's channel peers and every
 * subscription row, so a member whose channel is not (or no longer)
 * open still appears. Each row carries the Cases A-E discrimination
 * from computeStatusCase, plus the eleven-state
 * distribution counter pre-aggregated.
 *
 * `totals.by_state` counts the whole roster; `totals.total_members` only
 * those who are a member now.
 *
 * Pure of HTTP — caller wires to a 200 response.
 */
export function computeMembersListForTreasury(): AdminMembersResponse {
  // Lowercase, deduped roster — see listRosterPubkeys.
  const reads = readRoster();
  const members: AdminMembersRow[] = listRosterPubkeys().map((member_pubkey) => {
    const status = computeStatusCase(member_pubkey, reads);
    const lane_purpose = reads.lane(member_pubkey);

    if (status.applicable) {
      // Case A — subscription row exists.
      return {
        member_pubkey,
        lane_purpose,
        subscription_state: status.current_tier,
        standing: memberStanding(status.current_tier),
        current_tier: status.current_tier,
        paid_through: status.paid_through,
        last_payment_at: status.last_payment_at,
        last_payment_amount_sats: reads.lastPaymentSats.get(member_pubkey) ?? null,
      };
    }
    // Cases B-E — no subscription row, reason discriminates.
    return {
      member_pubkey,
      lane_purpose,
      subscription_state: status.reason,
      standing: memberStanding(status.reason),
      current_tier: null,
      paid_through: null,
      last_payment_at: null,
      last_payment_amount_sats: null,
    };
  });

  // Distribution counter. Pre-seeded with zeros for all eleven states
  // so the response always carries the full taxonomy (per spec §2.3 —
  // zero counts render alongside non-zero so a state newly entering
  // non-zero stands out against its previous zero state).
  const by_state = Object.fromEntries(ALL_STATES.map((s) => [s, 0])) as Record<
    SubscriptionStateKey,
    number
  >;
  for (const row of members) by_state[row.subscription_state]++;

  return {
    fetched_at: Date.now(),
    members,
    totals: {
      total_members: members.filter((m) => m.standing === "member").length,
      by_state,
    },
  };
}
