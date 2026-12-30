// What the member reads before buying bitcoin for the membership through Coinbase: that it
// goes to the node, and that buying it doesn't pay (Ethan, 2026-12-30). Three sentences, each
// only where it is true; null where none is, and then the panel says what it said before.

import type { AutoPayConfig } from "../../api/client";
import { MEMBERSHIP_COPY as COPY } from "./membershipDescriptor";

/**
 * Will this node pay a lapsed membership by itself once it holds enough? As autoPayTrigger.ts and
 * payFromNode.ts decide it: switched on, at a price the member accepted, and nothing in the way.
 * Too little bitcoin is no hindrance here, it is what they are about to buy.
 */
export function renewsByItself(cfg: AutoPayConfig | null, priceSats: number): boolean {
  return cfg !== null && cfg.enabled && !cfg.price_refusal
    && cfg.last_acknowledged_price !== null && priceSats <= cfg.last_acknowledged_price
    && cfg.active_alerts.every((a) => a.type === "AUTOPAY_INSUFFICIENT_FUNDS");
}

export function coinbaseLine(s: {
  shape: "overdue" | "paidUp" | "due" | "prepay";
  /** The membership's address stands beside it: "not at this address" needs one. */
  addressShown: boolean;
  /** A payment is on its way: nothing more is due, and the button has another name. */
  waiting: boolean;
  renewsByItself: boolean;
}): string | null {
  if (s.waiting || !s.addressShown) return null;
  // Its button is "Pay from your node" only before the first payment; after that it is "Renew from your node".
  if (s.shape === "prepay") return COPY.buyThenPay;
  // Paid up: "isn't paid" would be false.
  if (s.shape === "paidUp") return null;
  return s.shape === "overdue" && s.renewsByItself ? COPY.buyThenRenews : COPY.buyThenRenew;
}
