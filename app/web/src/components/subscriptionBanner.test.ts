// guards: consent-text, money
import { describe, it, expect } from "vitest";
import { bannerFor, priceChangeBannerFor, autoPayAlertContent } from "./subscriptionBanner";
import type { SubscriptionStatusApplicable, SubscriptionTier, AutoPayConfig } from "../api/client";

const PRICE = 50_000;
const NOW = 1_700_000_000_000; // fixed reference instant for determinism

// A fixed paid_through; the banner formats it via toLocaleDateString,
// which is locale/TZ-dependent, so the assertions below check the
// stable parts of the copy (headline / action label / amount / day
// count) rather than the formatted date string itself.
const PAID_THROUGH = 1_690_000_000_000;

function applicable(
  tier: SubscriptionTier,
  overrides: Partial<SubscriptionStatusApplicable> = {},
): SubscriptionStatusApplicable {
  return {
    applicable: true,
    member_pubkey: "02abc",
    current_tier: tier,
    paid_through: PAID_THROUGH,
    price_sats: PRICE,
    period_days: 30,
    deposit_address: "bc1qexampledepositaddress",
    last_payment_at: null,
    last_payment_txid: null,
    grace: {
      fresh_until: NOW + 30 * 86_400_000,
      worker_until: PAID_THROUGH + 7 * 86_400_000,
      routing_until: PAID_THROUGH + 30 * 86_400_000,
      close_at: NOW + 5 * 86_400_000, // 5 days out from NOW by default
    },
    ...overrides,
  };
}

describe("bannerFor — what each gated tier asks the member to pay", () => {
  it("routing_lapsed → Renew action, membership-gating M2 item 3's words", () => {
    const d = bannerFor(applicable("routing_lapsed"), NOW);
    expect(d.render).toBe(true);
    expect(d.body).toBe(
      "Hosted services are paused: Auto\u2011Buy, with its Valuation Chart, and Stablecoin settlements. Pay 50,000 sats to restore them.",
    );
    expect(d.actionLabel).toBe("Renew 50,000 sats");
  });

  it("close_due → routing_lapsed's words and Renew action (L2: Tier 3 issues no close)", () => {
    const d = bannerFor(applicable("close_due"), NOW);
    expect(d.render).toBe(true);
    expect(d.body).toBe(
      "Hosted services are paused: Auto\u2011Buy, with its Valuation Chart, and Stablecoin settlements. Pay 50,000 sats to restore them.",
    );
    expect(d.actionLabel).toBe("Renew 50,000 sats");
  });

  it("price flows from status.price_sats, never hardcoded 50k", () => {
    const d = bannerFor(applicable("prepay", { price_sats: 75_000 }), NOW);
    expect(d.actionLabel).toBe("Pay 75,000 sats");
    expect(d.body).toContain("75,000 sats");
  });
});

function autoPay(over: Partial<AutoPayConfig> = {}): AutoPayConfig {
  return {
    enabled: true,
    enabled_at: 1,
    last_acknowledged_price: 50_000,
    last_acknowledged_price_at: 1,
    current_price: 50_000,
    price_change_pending: false,
    active_alerts: [],
    badge: { active_count: 0, highest_severity: null },
    ...over,
  };
}

describe("priceChangeBannerFor — non-dismissible price-change banner", () => {
  it("renders with the new and previous prices when pending", () => {
    const d = priceChangeBannerFor(
      autoPay({ price_change_pending: true, current_price: 60_000, last_acknowledged_price: 50_000 }),
    );
    expect(d.render).toBe(true);
    expect(d.headline).toMatch(/price/i);
    // It pays nothing at the new price until the member accepts it.
    expect(d.body).toMatch(/^Auto-pay waits until you accept 60,000 sats\./);
    expect(d.body).toContain("50,000");
  });
  it("names no earlier price, and no change, where the member never accepted one", () => {
    const d = priceChangeBannerFor(autoPay({ price_change_pending: true, last_acknowledged_price: null }));
    expect(d.body).toBe("Auto-pay waits until you accept 50,000 sats.");
    expect(d.headline).not.toMatch(/changed/);
  });
});

describe("autoPayAlertContent — what a member is told about a failed or held payment", () => {
  // Restored by Ethan's W2 ruling (4), 2026-12-10: a blank alert about a failed
  // payment would tell the member nothing.
  it("gives every failure type a non-empty headline + body", () => {
    for (const t of [
      "AUTOPAY_INSUFFICIENT_FUNDS",
      "AUTOPAY_LND_UNAVAILABLE",
      "AUTOPAY_PAYMENT_FAILED",
      "AUTOPAY_FEE_ESTIMATE_FAILED",
    ] as const) {
      const c = autoPayAlertContent(t);
      expect(c.headline.length).toBeGreaterThan(0);
      expect(c.body.length).toBeGreaterThan(0);
    }
  });

  it('says "Nothing was sent" only when the API proved it; a wallet that gave no clear answer never reads as unpaid', () => {
    const said = (type: string, context?: Record<string, unknown>) => autoPayAlertContent(type, context).body;
    for (const t of ["AUTOPAY_INSUFFICIENT_FUNDS", "AUTOPAY_LND_UNAVAILABLE", "AUTOPAY_PAYMENT_FAILED"]) {
      expect(said(t, { nothing_sent: true })).toMatch(/^Nothing was sent\./);
      expect(said(t, { nothing_sent: false })).not.toMatch(/nothing was sent/i);
      expect(said(t, {})).not.toMatch(/nothing was sent/i); // stored before the API said
    }
    for (const t of ["AUTOPAY_LND_UNAVAILABLE", "AUTOPAY_PAYMENT_FAILED"]) {
      expect(autoPayAlertContent(t, { nothing_sent: false, price_sats: 50_000 }).headline).toMatch(/may have been sent/);
    }
  });

  it("waiting for a fee: nothing was sent, no bitcoin is asked for, and paying elsewhere comes with how not to pay twice", () => {
    const { body } = autoPayAlertContent("AUTOPAY_FEE_ESTIMATE_FAILED", { nothing_sent: true });
    expect(body).toMatch(/^Nothing was sent\./);
    expect(body).not.toMatch(/add (at least|bitcoin)|\d/i);
    expect(body).toMatch(/another wallet.*turn auto-pay off first/);
  });

  it('a refused price or address right after a renewal went out never says that nothing was sent', () => {
    for (const reason of ["price_above_cap", "price_not_integer", "deposit_address_changed"]) {
      const said = (renewal_sent: boolean) => autoPayAlertContent("AUTOPAY_PAY_TARGET_REFUSED", { reason, renewal_sent }).body;
      expect(said(true)).not.toMatch(/nothing (was|has been) sent/i);
      expect(said(false)).toMatch(/nothing has been sent/i);
    }
  });

  it("the shortage adds up: what it holds plus what it is short of is the price, the fee and the reserve", () => {
    const { details } = autoPayAlertContent("AUTOPAY_INSUFFICIENT_FUNDS", {
      nothing_sent: true, shortfall_sats: 1_652, total_sats: 68_698, balance_sats: 60_000,
      price_sats: 50_000, estimated_fee_sats: 350, reserve_sats: 20_000,
    });
    const [short, holds, price, fee, reserve] = [...details!.matchAll(/\d[\d,]*/g)].map((m) => Number(m[0].replace(/,/g, "")));
    expect(holds + short).toBe(price + fee + reserve);
    expect(short).toBe(1_652);
  });

  // Catches: bitcoin asked for twice, because what is already on its way isn't counted.
  it("the shortage follows the wallet as it is now", () => {
    const context = {
      nothing_sent: true, shortfall_sats: 28_886, total_sats: 31_400,
      price_sats: 50_000, estimated_fee_sats: 286, reserve_sats: 10_000,
    };
    const said = (wallet?: { confirmed: number; pending: number }, usd: number | null = 87_420.15) =>
      autoPayAlertContent("AUTOPAY_INSUFFICIENT_FUNDS", context, 1, { wallet: wallet ?? null, usd }).body;
    const COMING = "Bitcoin is on its way. Your node pays by itself once it's confirmed.";
    // Not read: the API's own figure.
    expect(said()).toBe("Your node's wallet needs about $25.25 more (28,886 sats) to renew.");
    expect(said(undefined, null)).toBe("Your node's wallet needs about 28,886 sats more to renew.");
    expect(said({ confirmed: 31_400, pending: 28_886 })).toBe(COMING);
    expect(said({ confirmed: 31_400, pending: 28_885 })).toBe("Your node's wallet needs about 1 sat more to renew.");
    expect(said({ confirmed: 31_400, pending: 10_000 })).toContain("(18,886 sats)");
    // All of it confirmed: nothing is on its way any more.
    expect(said({ confirmed: 60_286, pending: 0 })).not.toMatch(/on its way|needs/);
    // The API counted what is unconfirmed already.
    expect(autoPayAlertContent("AUTOPAY_INSUFFICIENT_FUNDS", { ...context, shortfall_sats: 0 }).body).toBe(COMING);
  });

  // G3 rulings R5 and R6 (2026-11-06), pinned as literals: the body must not
  // promise that confirming resolves it, since a confirmed payment under
  // tolerance is never credited.
  it("the settlement-overdue alert reads as ruled at G3", () => {
    const c = autoPayAlertContent("AUTOPAY_SETTLEMENT_OVERDUE");
    expect(c.headline).toBe("Auto-pay is on hold");
    expect(c.body).toBe(
      "A payment your node sent hasn't been credited after 48 hours, and it may never be. " +
        "Auto-pay won't pay while it's outstanding. " +
        "To renew now, pay from this node and choose Send another payment.",
    );
    expect(c.body).not.toMatch(/if it does not confirm/i);
  });
});
