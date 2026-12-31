// What the Stablecoin page works out from the member's payments. Pure, so it
// tests without a renderer.

import type { AskedPayment, SavedName, SettlementRow } from "./client";
import type { PendingEntry } from "./pendingStore";
import { inCents } from "./contract";
import { netUnits } from "./settlementAmounts";
import { AGAIN_MS } from "./twoWallets";

export interface PaidPerson {
  /** Lower case. */
  address: string;
  times: number;
  /** What left the last time, BitCorn's fee in it. */
  lastUnits: bigint;
  /** What they got of it: what is typed the next time (amountTyped.ts). */
  lastGot: bigint;
  /** The block of the last one: useBlockTimes.ts knows its day. */
  lastBlock: number;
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
    if (row.direction !== "sent" || row.missing_since) continue;
    const address = row.recipient_address.toLowerCase();
    const seen = people.get(address);
    if (seen) seen.times += 1;
    else people.set(address, { address, times: 1, lastUnits: BigInt(row.amount_units_raw), lastGot: netUnits(row), lastBlock: row.block_number });
  }
  return [...people.values()];
}

/**
 * When this wallet last paid the same bill: the same address, and the same to the cent for them, in the last three days. Null when it didn't,
 * or when nobody can say yet when that was. What they got is compared, not what left: the fee can have changed since.
 */
export function sameBillPaidAt(rows: readonly SettlementRow[], to: string, gets: bigint, timeOf: (block: number) => number | undefined, now = Date.now()): number | null {
  const times = rows
    .filter((r) => r.direction === "sent" && !r.missing_since && r.recipient_address.toLowerCase() === to.trim().toLowerCase() && inCents(netUnits(r)) === inCents(gets))
    .map((r) => timeOf(r.block_number))
    .filter((at): at is number => at !== undefined && now - at < AGAIN_MS);
  return times.length > 0 ? Math.max(...times) : null;
}

export interface Choice { address: string; name: string | null; paid: PaidPerson | undefined }

/**
 * Whom to offer: the people the member has named or paid, the latest paid first;
 * or, for money moved out, their own places. Never somebody who has only paid
 * them, unless they gave that one a name themselves (see paidPeople).
 */
export function whoToOffer(out: boolean, names: readonly SavedName[], people: readonly PaidPerson[]): Choice[] {
  const paid = (address: string) => people.find((p) => p.address === address);
  const named = names.filter((n) => n.place === out).map((n): Choice => ({ address: n.address, name: n.name, paid: paid(n.address) }));
  if (out) return named;
  const rest = people.filter((p) => !names.some((n) => n.address === p.address)).map((p): Choice => ({ address: p.address, name: null, paid: p }));
  const lately = (c: Choice) => (c.paid ? people.indexOf(c.paid) : people.length);
  return [...named, ...rest].sort((a, b) => lately(a) - lately(b));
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
  /** Settled, on their way, and those that may have gone; null until loaded. */
  payments: number | null;
  balanceUnits: bigint | null;
  awaitingFirstSync: boolean;
}): "link" | "add" | null {
  if (!s.hasWallet) return "link";
  if (s.payments !== 0) return null;
  if (s.balanceUnits === null) return s.awaitingFirstSync ? "add" : null;
  return s.balanceUnits === 0n ? "add" : null;
}

/**
 * The node's list of payments that nobody has counted yet, as it is `now`. The node takes one that went off it the moment its own loop has counted it,
 * and this page reads the list of counted ones at another time. So one that went stays until that list has it: otherwise it is in neither for some
 * seconds, and its money looks as if it were still there. Another wallet's don't stay. `counted`: those that list has had. It shows the newest only, so one
 * that newer ones have pushed off it must not come back.
 */
export function untilCounted(was: readonly AskedPayment[], now: readonly AskedPayment[], wallet: string | null, counted: ReadonlySet<string> = new Set()): AskedPayment[] {
  const gone = was.filter((p) => p.state === "sent" && p.tx_hash !== null && p.wallet_address === wallet?.toLowerCase() && !counted.has(p.trade_ref) && !now.some((q) => q.trade_ref === p.trade_ref));
  return [...now, ...gone];
}

/** Something in the list of payments. `block`: null when nobody has told in which one it was. `at`: when it was, or undefined while that isn't known. */
export interface Placed { block: number | null; at: number | undefined }
/**
 * The newest first, by their place on the network. What has no place there goes by its date: above everything older than it. `more`: there are
 * older ones that aren't here, so one that is older than all of these is left out until they are.
 */
export function byPlace<T extends Placed>(all: readonly T[], more = false): T[] {
  const out = all.filter((x) => x.block !== null).sort((a, b) => b.block! - a.block! || (b.at ?? 0) - (a.at ?? 0));
  const dated = out.some((x) => x.at !== undefined);
  for (const x of all.filter((x) => x.block === null).sort((a, b) => (a.at ?? 0) - (b.at ?? 0))) {
    const under = out.findIndex((y) => y.at !== undefined && y.at <= (x.at ?? Infinity));
    if (under >= 0) out.splice(under, 0, x);
    else if (!dated) out.unshift(x); // no date is known yet
    else if (!more) out.push(x);
  }
  return out;
}
