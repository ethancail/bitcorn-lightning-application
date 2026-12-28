// Pure math helpers for subscription payment processing.
// No I/O, no dependencies on db / lnd / config. Easy to unit-test.
//
// Source of truth: bitcorn-research/specs/2026-05-08-member-subscription.md §4

export interface SubscriptionPolicySnapshot {
  price_sats: number;
  period_days: number;
  underpay_tolerance_pct: number;
}

export type CreditOutcome =
  | { kind: "credit"; period_extension_days: number }
  | { kind: "pending_attribution"; reason: string };

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** How long after a price change a payment at the old price still counts. */
export const OLD_PRICE_COUNTS_MS = 48 * 60 * 60 * 1000;
/** A replaced price that stood for less than this was a slip, and never counts. */
export const MIN_PRICE_STOOD_MS = 60 * 60 * 1000;

/** One row of subscription_price_change (migration 096), oldest first. */
export interface PriceChange {
  price_sats: number;
  changed_at: number;
}

/**
 * The prices a payment confirmed at `confirmedAtMs` may be measured against, in
 * the order to try them:
 *
 *   1. the price in force when it confirmed;
 *   2. the price now;
 *   3. any price in force in the 48 hours before it confirmed, highest first.
 *
 * The block's time decides, not when the treasury noticed the payment, so a
 * treasury that was off during a raise, or that replays an older database copy,
 * comes to the same answer.
 *
 * ⚠ Only what is on record counts. A history that doesn't end in today's price
 * can't be trusted, and before its first row no price is known: both leave today's
 * price alone, and a payment below that is set aside for the operator.
 */
export function pricesForPayment(
  confirmedAtMs: number,
  priceNowSats: number,
  history: readonly PriceChange[],
): number[] {
  if (history.length === 0 || history[history.length - 1].price_sats !== priceNowSats) return [priceNowSats];
  const spans = history
    .map((c, i) => ({ price: c.price_sats, from: c.changed_at, until: history[i + 1]?.changed_at ?? Infinity, first: i === 0 }))
    // The first row's price was in force before the record began, for how long
    // nobody wrote down; a raise soon after this update must not void it.
    .filter((s) => (s.first ? s.until >= s.from : s.until - s.from >= MIN_PRICE_STOOD_MS));
  const atConfirmation = spans.filter((s) => s.from <= confirmedAtMs && confirmedAtMs < s.until);
  const shortlyBefore = spans
    .filter((s) => s.from <= confirmedAtMs && s.until > confirmedAtMs - OLD_PRICE_COUNTS_MS)
    .sort((a, b) => b.price - a.price);
  return [...new Set([...atConfirmation.map((s) => s.price), priceNowSats, ...shortlyBefore.map((s) => s.price)])];
}

/**
 * Decides whether an incoming receipt is a creditable payment or
 * lands in the pending-attribution bucket per spec §4 / §4.1.
 *
 * Below `underpay_tolerance_pct` of `price_sats` → pending bucket.
 * At or above tolerance → credit pro-rata, floor on whole days.
 *
 * `pricesToTry` (pricesForPayment) are taken in order. The first the amount meets
 * in full decides the days; only when it meets none in full, the first it meets
 * at tolerance. So the exact old price after a small raise buys its whole period,
 * not 95% of a new one. Without the list, today's price alone.
 *
 * Worked examples from the spec:
 * - amount = 100,000 sats, price = 50,000, period = 30 → 60 days
 * - amount = 47,500 sats (95% of price), period = 30 → 28 days (floor)
 * - amount = 47,499 sats → pending bucket
 */
export function attributePayment(
  amountSats: number,
  policy: SubscriptionPolicySnapshot,
  pricesToTry: readonly number[] = [policy.price_sats],
): CreditOutcome {
  if (!Number.isFinite(amountSats) || amountSats <= 0) {
    return { kind: "pending_attribution", reason: "non-positive or non-finite amount" };
  }
  const toleranceAt = (price: number) => (price * policy.underpay_tolerance_pct) / 100;
  // A price of 0 or less would buy endless time.
  const prices = pricesToTry.filter((p) => p > 0);
  const price = prices.find((p) => amountSats >= p) ?? prices.find((p) => amountSats >= toleranceAt(p));
  if (price === undefined) {
    return {
      kind: "pending_attribution",
      reason: `below ${policy.underpay_tolerance_pct}% tolerance (${amountSats} < ${Math.ceil(toleranceAt(policy.price_sats))} sats)`,
    };
  }
  // Pro-rata: full periods + floor of partial period.
  // periodExtensionDays = floor((amountSats / priceSats) * periodDays)
  const exactDays = (amountSats / price) * policy.period_days;
  return { kind: "credit", period_extension_days: Math.floor(exactDays) };
}

/**
 * Computes the new `paid_through` value after a creditable payment per
 * spec §4.2. Branches on whether the member was within their paid window
 * or already lapsed AT THE CREDIT TIME.
 *
 * `creditTimeMs` is the payment's credit time. For an on-chain credit it
 * is the deposit output's CONFIRMATION TIME — the confirming block's
 * header nTime × 1000 — never the wall clock (recredit-check ruling (b),
 * bitcorn-research specs/2026-11-13-recredit-check-credit-from-
 * confirmation-time-spec.md §3, which supersedes the 2026-05-08 spec's
 * "now()" here). A chain fact, so a replay after a DB restore computes
 * the same value as the original credit.
 *
 * - Early payment (creditTime <= currentPaidThrough): stack forward from
 *   currentPaidThrough.
 * - Late payment OR pre-payment first-ever (creditTime >
 *   currentPaidThrough, i.e. lapsed or grandfathered/prepay sentinel):
 *   reset from creditTime.
 *
 * Pre-payment first-ever is naturally handled by the late-payment
 * branch because `paid_through = created_at` < creditTime at first payment.
 */
export function computeNewPaidThrough(
  currentPaidThroughMs: number,
  periodExtensionDays: number,
  creditTimeMs: number,
): number {
  const extensionMs = periodExtensionDays * MS_PER_DAY;
  if (creditTimeMs <= currentPaidThroughMs) {
    return currentPaidThroughMs + extensionMs;
  }
  return creditTimeMs + extensionMs;
}
