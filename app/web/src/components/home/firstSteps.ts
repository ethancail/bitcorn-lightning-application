// The first-day card's logic: what is done, what is under way and what comes
// next, from what the node really says. Nothing here says "done" of something
// that couldn't be read: a fact that is null makes its step "unknown".
//
// Lightning is no step and counts for nothing here (Ethan, R-140).

import type { SubscriptionStatus } from "../../api/client";
import type { PendingView } from "../pendingPayment";

export type StepState = "done" | "underWay" | "next" | "skipped" | "unknown";

export type Membership =
  /** Never paid. */
  | "unpaid"
  /** Never credited yet, but this node has sent a payment, or may have, that waits for its confirmation. */
  | "onItsWay"
  | "paid"
  /** Paid once, and lapsed: no first day any more. */
  | "lapsed"
  /** Not read. */
  | null;

/** The one reading of the membership that the whole dashboard goes by. */
export function membershipOf(status: SubscriptionStatus | null, waiting: PendingView | null): Membership {
  if (!status || status.applicable !== true) return null;
  if (status.current_tier === "current") return "paid";
  if (status.current_tier !== "prepay") return "lapsed";
  return waiting ? "onItsWay" : "unpaid";
}

export type StartFacts = {
  /** Caught up with the bitcoin network. null: not read, or read too long ago. */
  synced: boolean | null;
  /** The node's own bitcoin wallet. null: not read. */
  wallet: { confirmed: number; pending: number; everArrived: boolean } | null;
  /** The membership alone, in sats. null: not known. */
  price: number | null;
  /** The membership and its network fee, in sats. null: not known. */
  needed: number | null;
  membership: Membership;
};

export type Start = { sync: StepState; buy: StepState; pay: StepState; allDone: boolean };

export function startOf({ synced, wallet, price, needed, membership }: StartFacts): Start {
  const sync: StepState = synced === null ? "unknown" : synced ? "done" : "underWay";
  const pay: StepState =
    membership === null || membership === "lapsed" ? "unknown"
    : membership === "paid" ? "done"
    : membership === "onItsWay" ? "underWay"
    : "next";
  const paying = membership === "paid" || membership === "onItsWay";
  const buy: StepState =
    wallet === null ? "unknown"
    // Once it is paid for, the wallet may be empty again: what counts is that bitcoin came.
    : paying ? (wallet.everArrived || wallet.confirmed > 0 ? "done" : "skipped")
    : needed !== null && wallet.confirmed >= needed ? "done"
    // The price is there and the fee isn't known: not surely enough, and no reason to buy more.
    : needed === null && price && wallet.confirmed >= price ? "unknown"
    : wallet.pending > 0 ? "underWay"
    : "next";
  return { sync, buy, pay, allDone: sync === "done" && pay === "done" && (buy === "done" || buy === "skipped") };
}

/** What this browser remembers: "open" while the card has something left to do, "over" once it was seen with everything done, or was never needed. */
export type CardMemory = "open" | "over" | null;

/**
 * Whether the card shows, and what to remember. It is for the first days only:
 * a member who paid before the card existed never sees it, and it goes after it
 * was seen once with everything done. null: too little is known to say.
 */
export function startCard(
  { start, membership, nodeEverRead, memory }: { start: Start; membership: Membership; nodeEverRead: boolean | null; memory: CardMemory },
): { show: boolean | null; memory: CardMemory } {
  if (membership === "lapsed") return { show: false, memory: "over" };
  if (membership === "unpaid" || membership === "onItsWay") return { show: true, memory: "open" };
  if (memory === "over") return { show: false, memory };
  if (memory === "open") return { show: true, memory: start.allDone ? "over" : "open" };
  if (membership === "paid") return { show: false, memory: "over" };
  // Nothing is known of the membership yet: only a node that was never read is surely a new one.
  return nodeEverRead === false ? { show: true, memory: "open" } : { show: null, memory };
}
