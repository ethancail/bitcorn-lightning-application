// Membership payments the scan set aside: confirmed, at a member's address, and
// below every price that counts for them (paymentMath.ts, pricesForPayment).
//
// The scan never looks at one again, so each stands in a treasury alert until the
// operator counts it or leaves it (cli/count-payment.ts).

import type { TreasuryAlert } from "../api/treasury-alerts";
import { db } from "../db";
import { channelPeerName } from "../utils/peer-name";
import { DAY_BOUNDARY_TZ } from "../transfers/transferSettings";
import { creditOnchainPayment } from "./creditPayment";
import { getSubscriptionPolicy } from "./policy";

export const SET_ASIDE_ALERT_TYPE = "SUBSCRIPTION_PAYMENT_SET_ASIDE";

export interface SetAsidePayment {
  txid: string;
  vout: number;
  amount_sats: number;
  member_pubkey: string;
  /** The confirming block's time, ms. */
  confirmed_at: number;
  /** The price when it was set aside; null for a row from before migration 096. */
  price_sats: number | null;
  resolution: "counted" | "left" | null;
}

const COLUMNS = "txid, vout, amount_sats, member_pubkey, confirmed_at, price_sats, resolution";

/** Not dealt with yet, oldest first. */
export function listSetAsidePayments(): SetAsidePayment[] {
  return db
    .prepare(
      `SELECT ${COLUMNS} FROM subscription_pending_attribution
        WHERE resolution IS NULL ORDER BY confirmed_at, txid, vout`,
    )
    .all() as SetAsidePayment[];
}

export const sats = (n: number): string => `${n.toLocaleString("en-US")} sats`;

/** The operator's day, as the Members page shows it in their browser. */
export const day = (ms: number): string =>
  new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: DAY_BOUNDARY_TZ });

export function setAsideAlert(payments: SetAsidePayment[], nowMs: number): TreasuryAlert | null {
  if (payments.length === 0) return null;
  const [p] = payments;
  const name = channelPeerName(p.member_pubkey);
  const howToEnd = "To count one or clear it, see 'Counting a payment by hand' in the operator runbook.";
  let what: string;
  if (payments.length === 1) {
    const below = p.price_sats === null ? "it was below the price at the time" : `it was below the price, ${sats(p.price_sats)}`;
    what =
      `A payment of ${sats(p.amount_sats)} from ${name}, confirmed ${day(p.confirmed_at)}, wasn't counted: ${below}. ` +
      `${name} got no membership time for it and hasn't been told.`;
  } else if (payments.every((x) => x.member_pubkey === p.member_pubkey)) {
    what =
      `${payments.length} membership payments from ${name} weren't counted because they were below the price. ` +
      `${name} got no membership time for them and hasn't been told.`;
  } else {
    what =
      `${payments.length} membership payments weren't counted because they were below the price. ` +
      "The members got no membership time for them and haven't been told.";
  }
  return {
    type: SET_ASIDE_ALERT_TYPE,
    heading: payments.length === 1 ? "Membership payment not counted" : "Membership payments not counted",
    severity: "warning",
    message: `${what} ${howToEnd}`,
    data: {
      count: payments.length,
      payments: payments.map((x) => ({
        outpoint: `${x.txid}:${x.vout}`,
        member: x.member_pubkey.slice(0, 16),
        amount_sats: x.amount_sats,
        confirmed_at: x.confirmed_at,
        price_sats: x.price_sats,
      })),
    },
    at: nowMs,
  };
}

export type SetAsideDecision = { count_days: number } | "leave";

export type DecisionOutcome =
  | { kind: "counted"; payment: SetAsidePayment; paid_through: number }
  | { kind: "left"; payment: SetAsidePayment }
  | { kind: "already_counted" }
  | { kind: "already_left" }
  | { kind: "not_set_aside" };

/**
 * Counts a set-aside payment, or marks it as looked at. The member is the one the
 * payment's address belongs to; the caller can't name another.
 *
 * One IMMEDIATE transaction around the checks and the write, so a second run, or
 * two at once, find the first one's result. The scan never credits an output that
 * has a row here (detector.ts, alreadyRecorded), so it can't count it as well. A
 * payment left before can still be counted; a counted one never changes again.
 */
export function decideSetAside(txid: string, vout: number, decision: SetAsideDecision, nowMs: number): DecisionOutcome {
  return db.transaction((): DecisionOutcome => {
    if (db.prepare("SELECT 1 FROM subscription_payment WHERE txid = ? AND vout = ?").get(txid, vout)) {
      return { kind: "already_counted" };
    }
    const payment = db
      .prepare(`SELECT ${COLUMNS} FROM subscription_pending_attribution WHERE txid = ? AND vout = ?`)
      .get(txid, vout) as SetAsidePayment | undefined;
    if (!payment) return { kind: "not_set_aside" };

    const resolve = (resolution: "counted" | "left") =>
      db
        .prepare("UPDATE subscription_pending_attribution SET resolved_at = ?, resolution = ? WHERE txid = ? AND vout = ?")
        .run(nowMs, resolution, txid, vout);

    if (decision === "leave") {
      if (payment.resolution === "left") return { kind: "already_left" };
      resolve("left");
      return { kind: "left", payment };
    }
    const { paid_through } = creditOnchainPayment(
      {
        member_pubkey: payment.member_pubkey,
        txid,
        vout,
        amount_sats: payment.amount_sats,
        // Today's dollar price isn't the one at receipt.
        amount_usd_cents: null,
        detected_at_ms: nowMs,
        confirmed_at_ms: payment.confirmed_at,
        days: decision.count_days,
      },
      getSubscriptionPolicy(),
    );
    resolve("counted");
    return { kind: "counted", payment, paid_through };
  }).immediate();
}
