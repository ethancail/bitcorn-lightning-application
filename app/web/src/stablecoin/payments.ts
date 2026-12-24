// What the Stablecoin page works out from the member's payments. Pure, so it
// tests without a renderer.

import type { SettlementRow } from "./client";
import type { PendingEntry } from "./pendingStore";

export interface PaidPerson {
  /** Lower case. */
  address: string;
  times: number;
  lastUnits: bigint;
}

/**
 * Who this wallet has paid, the latest first, from the payments the page holds.
 * Only payments it SENT count: anyone can send it a tiny payment from an address
 * made to look like a seller's, and that must never become someone to pay.
 */
export function paidPeople(rows: readonly SettlementRow[]): PaidPerson[] {
  const people = new Map<string, PaidPerson>();
  const latestFirst = [...rows].sort((a, b) => b.block_number - a.block_number || b.log_index - a.log_index);
  for (const row of latestFirst) {
    if (row.direction !== "sent") continue;
    const address = row.recipient_address.toLowerCase();
    const seen = people.get(address);
    if (seen) seen.times += 1;
    else people.set(address, { address, times: 1, lastUnits: BigInt(row.amount_units_raw) });
  }
  return [...people.values()];
}

export function timesPaid(n: number): string {
  return n === 1 ? "once" : n === 2 ? "twice" : `${n} times`;
}

/** USDC sent from this browser and not yet settled: still in the balance shown. */
export function onItsWayUnits(pending: readonly PendingEntry[]): bigint {
  return pending
    .filter((p) => p.status === "submitted")
    .reduce((sum, p) => sum + BigInt(p.amount_units_raw), 0n);
}

/**
 * The step a new member is on, or null for the ordinary page. Anything not known
 * is not guessed at: only a balance read as 0 (or one the node has not had time
 * to read since the wallet was linked) asks the member to add USDC.
 */
export function nextStartStep(s: {
  hasWallet: boolean;
  /** Settled and on their way; null until loaded. */
  payments: number | null;
  balanceUnits: bigint | null;
  awaitingFirstSync: boolean;
}): "link" | "add" | null {
  if (!s.hasWallet) return "link";
  if (s.payments !== 0) return null;
  if (s.balanceUnits === null) return s.awaitingFirstSync ? "add" : null;
  return s.balanceUnits === 0n ? "add" : null;
}
