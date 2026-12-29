// subscription_policy single-row reader.
//
// The policy row is seeded by migration 036 with the canonical
// 50,000 sats / 30 days / 7-30-60 grace / 95% tolerance defaults.
// Migration 042 added grace_days_fresh (default 30), a pre-payment
// onboarding window that the tier dispatch no longer reads (membership-
// gating D1 removed fresh grace). The column is still read here because
// the status response keeps reporting `grace.fresh_until` for older member
// nodes. Migration 071 moves grace_days_worker from 7 to 30.
// No route edits these values: they change by a migration in a release, as
// 071 did, or by hand in the database. Either way migration 096's triggers record
// a changed price.

import { db } from "../db";
import type { PriceChange, SubscriptionPolicySnapshot } from "./paymentMath";

export interface SubscriptionPolicy extends SubscriptionPolicySnapshot {
  price_sats: number;
  period_days: number;
  grace_days_fresh: number;
  grace_days_worker: number;
  grace_days_routing: number;
  grace_days_close: number;
  underpay_tolerance_pct: number;
  updated_at: number;
  first_run_acknowledged_at: number | null;
}

export function getSubscriptionPolicy(): SubscriptionPolicy {
  const row = db
    .prepare(
      `SELECT price_sats, period_days,
              grace_days_fresh,
              grace_days_worker, grace_days_routing, grace_days_close,
              underpay_tolerance_pct, updated_at, first_run_acknowledged_at
       FROM subscription_policy WHERE id = 1`,
    )
    .get() as SubscriptionPolicy | undefined;
  if (!row) {
    throw new Error(
      "subscription_policy row not found — migration 036 should have seeded it",
    );
  }
  return row;
}

/** The policy and every price on record, as one read: a price changed by hand between two reads would make them disagree. */
export function getPolicyAndPrices(): { policy: SubscriptionPolicy; prices: PriceChange[] } {
  return db.transaction(() => ({
    policy: getSubscriptionPolicy(),
    prices: db
      .prepare("SELECT price_sats, changed_at FROM subscription_price_change ORDER BY id")
      .all() as PriceChange[],
  }))();
}
