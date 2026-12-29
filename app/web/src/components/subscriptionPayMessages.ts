// Error-code → human message maps for the subscription action buttons.
//
// Source of truth: decisions/2026-06-11-subscription-panel-action-
// button-behaviors.md § Backend endpoint design (pay-from-node error
// contract). No silent failures: every code maps to a clear sentence. The raw
// LND/backend `detail` is never in the sentence: the pay window shows it
// behind "Details". "Nothing was sent" stands only where the API proves it.
// The Coinbase button's errors are in onramp/onrampError.ts.
//
// Codes arrive on the thrown Error's `.code` field (apiFetch sets
// `code = err.error`); `.detail` carries the raw LND/backend detail.

import { trustCopy, trustStateOfRefusal } from "./paymentTrust";
import { renewalAmount } from "./subscriptionBanner";
import { fmtSats } from "../api/client";

/** Is it unknown whether the payment went out? The API says so itself; and no
 *  answer, a proxy's page or the server's own failure say nothing either way.
 *  Every other answer of the API's is a refusal from before the send. */
export function payMayBeOut(e: { status?: number; code?: string; body?: unknown; message?: string } | null | undefined): boolean {
  if ((e?.body as { may_have_been_sent?: unknown } | undefined)?.may_have_been_sent === true) return true;
  if (e?.status == null) return true;
  return e.status >= 500 && !(e.code != null && REFUSED_WITH_5XX.has(e.code));
}
/** errorHttpStatus's 502 and 503 codes (api payFromNode.ts). */
const REFUSED_WITH_5XX = new Set([
  "status_unavailable", "status_unverified", "status_incomplete", "lnd_unavailable", "fee_estimate_failed", "send_failed",
]);

/** Why the confirm step has no fee to show. Nothing has been asked for yet, so any
 *  failure sent nothing; one without a sentence of its own gets the general one. */
export function quoteErrorMessage(code?: string): string {
  return code != null && REFUSED_WITH_5XX.has(code)
    ? payErrorMessage(code)
    : "Nothing was sent. Your node couldn't estimate the network fee. Try again in a moment.";
}

export function payErrorMessage(code?: string, _detail?: string, body?: unknown): string {
  // treasury-price-trust S1–S6 (spec §8; DRAFT copy, paymentTrust.ts). S4's
  // price is in sats here: this map has no rate.
  const trust = trustStateOfRefusal(code, body);
  if (trust) {
    return trustCopy(
      trust,
      trust.state === "S4_price_above_cap" ? renewalAmount(trust.price_sats, null).text : undefined,
    ).text;
  }
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  // The send was asked for and its outcome isn't known, whatever the code.
  if (b.may_have_been_sent === true) {
    return "Your node's wallet didn't confirm the payment, so it may have been sent. Wait an hour and check again before you pay another way.";
  }
  switch (code) {
    case "insufficient_funds": {
      const short = b.shortfall_sats;
      const reserve = typeof b.reserve_sats === "number" ? b.reserve_sats : 0;
      if (short === 0) {
        return "Nothing was sent. There's enough bitcoin in your node's wallet, but some of it isn't confirmed yet. Try again once it is.";
      }
      if (typeof short !== "number") {
        return "Nothing was sent. Your node's wallet doesn't have enough for the payment, the network fee and what it must keep back.";
      }
      return reserve > 0
        ? `Nothing was sent. Your node's wallet is short by ${fmtSats(short)}: it must also keep ${reserve.toLocaleString("en-US")} back for its connections.`
        : `Nothing was sent. Your node's wallet is short by ${fmtSats(short)} for the payment and the network fee.`;
    }
    case "fee_estimate_failed":
      return "Nothing was sent. Your node can't get a network fee it can use right now. Try again later.";
    case "fee_rate_too_low":
      return "Nothing was sent. The Bitcoin network now asks for a higher fee than the one shown. Try again to see the new fee.";
    case "lnd_unavailable":
      return "Nothing was sent. Your node's wallet is unavailable right now. Try again in a moment.";
    // Without may_have_been_sent this one comes from reading the wallet.
    case "send_failed":
      return "Nothing was sent. Your node couldn't read its wallet. Try again in a moment.";
    case "status_unavailable":
      // Slice 5, ruling (6): "…with BitCorn", not "…with the treasury".
      return "Couldn't confirm your membership details with BitCorn. Try again in a moment.";
    case "status_incomplete":
      return "Nothing was sent. Your node couldn't read your membership status; try again later.";
    case "payment_in_flight":
      return "A payment is already being sent from this node. Wait for it to finish before trying again.";
    case "member_required":
      return "This action is only available on member nodes.";
    // The route's own body check (pay-from-node D1). The confirmation gate's
    // two refusals render through actionConfirm/confirmErrors.ts instead.
    case "invalid_request":
      return "Nothing was sent: this window's payment details didn't reach your node intact. Close it and try again.";
    case "pay_target_changed":
      return "The payment details changed, and the new ones couldn't be loaded. Nothing was sent. Try again in a moment.";
    default:
      return "Something went wrong sending the payment.";
  }
}
