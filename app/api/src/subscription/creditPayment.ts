// The one writer of an on-chain credit: the ledger row, paid_through and the
// tier move together or not at all.
//
// Two processes use it: the API's scan (detector.ts) and the operator's command
// (cli/count-payment.ts).

import { db } from "../db";
import { computeNewPaidThrough } from "./paymentMath";
import type { SubscriptionPolicy } from "./policy";
import { recomputeAllTiers, type RecomputeSummary } from "./tierDispatch";

export interface OnchainCredit {
  member_pubkey: string;
  txid: string;
  vout: number;
  amount_sats: number;
  amount_usd_cents: number | null;
  /** When this node recorded it (`received_at`). */
  detected_at_ms: number;
  /** The confirming block's time: the credit's time basis. */
  confirmed_at_ms: number;
  days: number;
}

/**
 * ⚠ IMMEDIATE, with the paid_through read INSIDE. The write lock is taken before
 * the read, so a credit from the other process can't land between the read and
 * the write and be overwritten. A second credit of one output fails on
 * migration 036's unique index and rolls everything back.
 */
export function creditOnchainPayment(
  p: OnchainCredit,
  policy: SubscriptionPolicy,
): { paid_through: number; tiers: RecomputeSummary } {
  return db.transaction(() => {
    const member = db
      .prepare("SELECT paid_through FROM subscription WHERE member_pubkey = ?")
      .get(p.member_pubkey) as { paid_through: number } | undefined;
    if (!member) throw new Error(`Member row vanished mid-scan: ${p.member_pubkey}`);
    const paidThrough = computeNewPaidThrough(member.paid_through, p.days, p.confirmed_at_ms);

    db.prepare(
      `INSERT INTO subscription_payment (
          member_pubkey, txid, vout, amount_sats,
          amount_usd_cents_at_receipt,
          received_at, confirmed_at,
          period_extension_days, kind
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'onchain')`,
    ).run(
      p.member_pubkey,
      p.txid,
      p.vout,
      p.amount_sats,
      p.amount_usd_cents,
      p.detected_at_ms,
      p.confirmed_at_ms,
      p.days,
    );
    // last_payment_at keeps the later of the stored value and this T_conf, so
    // the rescan residual (spec §5 (1)) cannot move it backwards; the txid
    // moves only with it, so the pair stays coherent. SQLite evaluates every
    // SET expression against the row as it was before this UPDATE.
    db.prepare(
      `UPDATE subscription
       SET last_payment_txid = CASE WHEN last_payment_at IS NULL OR last_payment_at <= ? THEN ? ELSE last_payment_txid END,
           last_payment_at   = CASE WHEN last_payment_at IS NULL OR last_payment_at <= ? THEN ? ELSE last_payment_at END,
           paid_through = ?
       WHERE member_pubkey = ?`,
    ).run(p.confirmed_at_ms, p.txid, p.confirmed_at_ms, p.confirmed_at_ms, paidThrough, p.member_pubkey);
    // ⚠ In the same transaction: the scan awaits between credits, and a
    // member's auto-pay that reads the new date beside the old, lapsed tier
    // takes its own payment as credited and pays again.
    return { paid_through: paidThrough, tiers: recomputeAllTiers(policy) };
  }).immediate();
}
