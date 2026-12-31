// One bill and two wallets: a member who pays with MetaMask one day and with a
// BitCorn wallet the next, or with another BitCorn wallet than before.
//
// Each side keeps its own record of what it was asked for: unclearTries.ts for
// MetaMask, in this browser, and the node's list (`stablecoin_payment`) with
// askedHere.ts for the BitCorn wallet. Neither knows of the other's, and nor does
// either wallet. So before one is asked, what the others were asked for is looked at here.
//
// ONE THAT WENT HOLDS LIKE ONE THAT MAY HAVE GONE. Knowing that the first payment went is
// the best reason there is not to pay the bill again, and only the words are different. The
// page doesn't show it by itself: its list has only the linked wallet's payments.
//
// THE SAME BILL ISN'T ALWAYS THE SAME AMOUNT. On both forms a member types what the other
// person gets, and the fee goes on top: a bill of 100.00 leaves as 100.26 from either wallet. But as 100.51
// once the fee is 0.5%; and until 2026-12-29 (R-131) a member typed what leaves on MetaMask's form, so what was
// tried or paid there before, or is by an older version in another browser, is 100.00. Two amounts to the same
// address that are no further apart than BitCorn's fee can ever make them count as one bill.
// Counted so by mistake, it costs the member one question. MetaMask's own tries go by the same rule (unclearTries.ts).
//
// A LIST THAT WAS NEVER READ ISN'T AN EMPTY ONE. While this page hasn't read the node's list once for the wallet linked now, it doesn't know what the
// others paid, and holds every bill. That ends by itself with the first answer. When the node goes on not answering (about a minute, PATIENCE),
// the member can look in their other wallets and say that the bill isn't paid: or nobody could pay while that one address fails.
//
// THIS VERY WALLET'S OWN PAYMENTS WARN, AND DON'T HOLD (`paidBefore`). The wallet's window remembers what left from its own browser, and says so there. Its other browser
// doesn't, and the node does. For three days, as in the window: a second try by mistake comes within those, and a bill that comes every week never does, paid three days early or late too.
// And with no question, because paying the same person the same amount again is ordinary.
//
// Another wallet's payment holds until the member says that this is another payment. That is said for as long as the form is
// open, and kept nowhere: the next bill is asked about again.

import type { Hex } from "viem";
import type { AskedPayment, SettlementRow, WentPayment } from "./client";
import type { Move } from "./moves";
import type { PendingEntry } from "./pendingStore";
import type { UnclearTry } from "./unclearTries";

/** The most the contract can take is 1% (SettlementRouter.sol). A cent more, because the BitCorn wallet's form rounds up to one. */
const MOST_FEE = 100n;
const CENT = 10_000n;
/** As long as the node tells of one that went (bitcornWallet.ts, TOLD_FOR_MS). */
const TOLD_FOR_MS = 28 * 86_400_000;

export interface Bill { recipient: string; units: bigint }
export function sameBill(a: Bill, b: Bill): boolean {
  if (a.recipient.trim().toLowerCase() !== b.recipient.trim().toLowerCase()) return false;
  const [less, more] = a.units < b.units ? [a.units, b.units] : [b.units, a.units];
  return more - less <= more / MOST_FEE + CENT;
}

/** MetaMask's tries that may have paid this bill, the newest first. For the BitCorn wallet's form. `others`: the references of those the member has said are for something else, since it was opened. */
export function heldByMetaMask(tries: readonly UnclearTry[], bill: Bill, others: ReadonlySet<string>): UnclearTry[] {
  return tries.filter((t) => !t.put_away_at && !others.has(t.ref) && sameBill({ recipient: t.recipient, units: BigInt(t.units) }, bill)).reverse();
}

/** A payment by a wallet that isn't the one about to pay, or an earlier one by that very wallet (`paidBefore`). */
export interface Elsewhere {
  /** Its reference; for money moved out, its id; for MetaMask's own not yet on the node, its transaction. */
  key: string;
  recipient: string;
  units: bigint;
  /**
   * `went`: the node has read it from the network, or, for money moved out, which no node reads, this browser's own wallet said so.
   * `sent`: only that it was sent. It can still fail, or be cancelled in MetaMask, and any device on the member's network can tell the node of one.
   * `maybe`: nobody has said how it ended.
   */
  state: "maybe" | "sent" | "went";
  by: "bitcorn" | "other";
  /** null: not known. */
  wallet: string | null;
  /** When it was asked for the first time; null when that isn't known. */
  at: number | null;
  /** On the network by then: the time of its block, or, while that isn't known, when the node read it. */
  seenAt?: number | null;
  note: string | null;
  txHash: Hex | null;
  /** Money moved out, which isn't a payment through BitCorn. */
  moved?: true;
  /** Somebody told the node so, and this browser doesn't know it by itself. */
  told?: true;
}
export interface Known { asked: readonly AskedPayment[]; went: readonly WentPayment[]; moves: readonly Move[]; /** This browser's own of MetaMask's, by whichever account. */ pending?: readonly PendingEntry[] }

/** Everything known of the other wallets' payments, the surest and the latest first. `paying`: the wallet about to pay. */
export function elsewhere({ asked, went, moves, pending = [] }: Known, paying: string, now = Date.now()): Elsewhere[] {
  const me = paying.toLowerCase();
  const all: Elsewhere[] = [
    ...went.map((p): Elsewhere => ({ key: p.trade_ref, recipient: p.recipient_address, units: BigInt(p.amount_units_raw), by: p.by, wallet: p.wallet_address, at: p.asked_at, seenAt: p.seen_at, note: p.note, txHash: p.tx_hash, ...(p.indexed ? { state: "went" } : { state: "sent", told: true }) })),
    ...asked.map((p): Elsewhere => ({ key: p.trade_ref, recipient: p.recipient_address, units: BigInt(p.amount_units_raw), by: "bitcorn", wallet: p.wallet_address, at: p.asked_at, note: p.note, txHash: p.tx_hash, ...(p.state === "sent" ? { state: "sent", told: true } : { state: "maybe" }) })),
    ...moves.filter((m) => m.to !== null && m.units !== null && now - (m.sentAt ?? m.at) < TOLD_FOR_MS)
      .map((m): Elsewhere => ({ key: m.id, recipient: m.to!, units: BigInt(m.units!), state: m.state === "sent" ? "went" : "maybe", by: "bitcorn", wallet: m.wallet, at: m.at, note: null, txHash: m.txHash ?? null, moved: true })),
    ...pending.filter((p) => !p.onNode && p.status === "submitted" && now - p.submitted_at < TOLD_FOR_MS && !went.some((w) => w.indexed && (w.tx_hash === p.tx_hash || w.trade_ref === p.trade_ref)))
      .map((p): Elsewhere => ({ key: p.trade_ref ?? p.tx_hash, recipient: p.recipient_address, units: BigInt(p.amount_units_raw), state: "sent", by: "other", wallet: p.wallet ?? null, at: p.submitted_at, note: null, txHash: p.tx_hash })),
  ];
  return all.filter((p) => p.wallet?.toLowerCase() !== me).sort((a, b) => rank(a) - rank(b) || (lastAt(b) ?? 0) - (lastAt(a) ?? 0));
}
/**
 * With several for one bill the first is the one told of. So what the node was only told comes last, after a doubt: any device on the member's network can make
 * that up, and it would stand before a payment that is real.
 */
const rank = (p: Elsewhere): number => (p.told ? 3 : ["went", "sent", "maybe"].indexOf(p.state));
const DAY = 86_400_000;
/** When the node read it, where that says more than when it was first asked for: a payment tried again keeps the time of its first try. */
export const readLater = (p: Elsewhere): number | null => (p.seenAt && (p.at === null || p.seenAt - p.at > DAY) ? p.seenAt : null);
export const lastAt = (p: Elsewhere): number | null => readLater(p) ?? p.at;

/** As long as the wallet's own window tells of one (RECENT_MS in wallet/src/money.ts). */
export const AGAIN_MS = 3 * DAY;
/** What this wallet itself paid. `pending`: those on the node are its own. `moves`: only this browser's. */
export interface OwnPayments { rows: readonly SettlementRow[]; pending: readonly PendingEntry[]; moves: readonly Move[]; /** When a block was made, or undefined. */ timeOf: (block: number) => number | undefined }
/**
 * The same bill paid by this very wallet in the last three days, from whichever browser, the surest and the latest first. They count from when it went. While nobody has said when the
 * block was made, from when the node read it, which is never earlier: so it can only warn for longer. One that the node was only told of has no such limit: it is minutes old, or
 * soon in doubt.
 */
export function paidBefore({ rows, pending, moves, timeOf }: OwnPayments, bill: Bill, paying: string, now = Date.now()): Elsewhere[] {
  const wallet = paying.toLowerCase();
  const own = { by: "bitcorn", wallet } as const;
  const lately = (at: number) => now - at < AGAIN_MS;
  const all: Elsewhere[] = [
    ...rows.filter((r) => r.direction === "sent" && !r.missing_since && lately(timeOf(r.block_number) ?? r.discovered_at)).map((r): Elsewhere => {
      const at = timeOf(r.block_number) ?? null;
      return { ...own, key: r.trade_ref, recipient: r.recipient_address, units: BigInt(r.amount_units_raw), state: "went", at, seenAt: at === null ? r.discovered_at : null, note: r.note ?? null, txHash: r.tx_hash as Hex };
    }),
    ...pending.filter((p) => p.onNode).map((p): Elsewhere => ({ ...own, key: p.trade_ref ?? p.tx_hash, recipient: p.recipient_address, units: BigInt(p.amount_units_raw), at: p.submitted_at, note: p.note ?? null, txHash: p.tx_hash, ...(p.told ? { state: "sent", told: true } : { state: "went" }) })),
    ...moves.filter((m) => m.state === "sent" && m.wallet === wallet && m.to !== null && m.units !== null && lately(m.sentAt ?? m.at))
      .map((m): Elsewhere => ({ ...own, key: m.id, recipient: m.to!, units: BigInt(m.units!), state: "went", at: m.sentAt ?? m.at, note: null, txHash: m.txHash ?? null, moved: true })),
  ];
  return all.filter((p) => sameBill(p, bill)).sort((a, b) => rank(a) - rank(b) || (lastAt(b) ?? 0) - (lastAt(a) ?? 0));
}

/** What this page has read of the other wallets' payments, for the wallet linked now. `fails`: how often in a row the node didn't answer. */
export interface OthersRead { read: boolean; fails: number }
/** So many reads fail, 15 seconds apart, before the member's own look will do. */
export const PATIENCE = 4;
/** Among the answers of a form: the member has looked themselves, and this bill isn't paid. */
export const LOOKED = "looked";

/** On MetaMask's form one that doesn't say which account sent it counts as the linked one's own, which is in the list there. */
export const fromKnownWallets = (pending: readonly PendingEntry[]): PendingEntry[] => pending.filter((p) => p.wallet);

/**
 * Another wallet paid this bill, or may have. All of them at once, the surest first, never none: one question about each would be tapped away
 * without a look, and any device on the member's network can make up a hundred. The answer counts for these, so a new one asks again.
 */
export type ElsewhereHold = { kind: "elsewhere"; on: Elsewhere[] } | { kind: "elsewhere_unread" };
export function heldElsewhere(all: readonly Elsewhere[], bill: Bill, others: ReadonlySet<string>): Extract<ElsewhereHold, { kind: "elsewhere" }> | null {
  const on = all.filter((p) => !others.has(p.key) && sameBill(p, bill));
  return on.length > 0 ? { kind: "elsewhere", on } : null;
}
