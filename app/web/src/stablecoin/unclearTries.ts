// The payments this browser asked the wallet for whose end isn't known: they may
// have gone. Kept so that a second try has the first one's reference, and so that
// the page never says "nothing was sent" over a payment that may have been.
//
// A payment is written down BEFORE the wallet is asked, and taken out only when
// it is certain that no try for it is open any more, or when the member's list
// has it. So a page closed or loaded again while the wallet was open counts as
// unclear, as it must. Tries are counted: a second try that surely didn't go
// says nothing about the first.
//
// In localStorage, one key per member, like pendingStore.ts, and it tells the
// page of a change with the same event.

import type { Hex } from "viem";
import { PENDING_CHANGED_EVENT } from "./pendingStore";
import { newTradeRef } from "./tradeRef";

const KEY_PREFIX = "bitcorn:stablecoin:unclear:";
const MOST = 50;
/** How long an unclear try is shown whatever the member is doing. One for the
 *  same address and amount is shown however old it is. */
const RECENT_MS = 24 * 60 * 60 * 1000;

/** What makes two tries the same payment. */
export interface Payment {
  recipient: string;
  amountUnits: bigint;
  note: string;
}

export interface UnclearTry {
  ref: Hex;
  recipient: string;
  units: string;
  note: string;
  asked_at: number;
  /** How many tries have no known end. */
  open: number;
  /** One of them went: the next payment like it is a new one. */
  went?: true;
}

/** The payment this page is waiting on right now: not unclear yet. */
let waitingOn: Hex | null = null;

function read(memberPubkey: string): UnclearTry[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(KEY_PREFIX + memberPubkey.toLowerCase()) ?? "[]");
    if (!Array.isArray(kept)) return [];
    return kept.filter(
      (t) => typeof t?.ref === "string" && typeof t.recipient === "string" && /^\d+$/.test(t.units) && t.open > 0,
    );
  } catch {
    return [];
  }
}

function write(memberPubkey: string, tries: UnclearTry[]): void {
  try {
    localStorage.setItem(KEY_PREFIX + memberPubkey.toLowerCase(), JSON.stringify(tries.slice(-MOST)));
  } catch {
    // No room, or not allowed: a full store must not stop a payment.
  }
  window.dispatchEvent(new Event(PENDING_CHANGED_EVENT));
}

/** This payment's reference: the one it was tried with when that try may have gone, else a new one. */
export function refFor(memberPubkey: string, p: Payment): Hex {
  const before = read(memberPubkey).find(
    (t) =>
      !t.went &&
      t.recipient === p.recipient.toLowerCase() &&
      t.units === p.amountUnits.toString() &&
      t.note === p.note.trim(),
  );
  return before?.ref ?? newTradeRef(p.note);
}

/** Just before the wallet is asked for the payment itself. */
export function tryAsked(memberPubkey: string, ref: Hex, p: Payment): void {
  waitingOn = ref;
  const tries = read(memberPubkey);
  const before = tries.find((t) => t.ref === ref);
  if (before) before.open += 1;
  else {
    tries.push({
      ref,
      recipient: p.recipient.toLowerCase(),
      units: p.amountUnits.toString(),
      note: p.note.trim(),
      asked_at: Date.now(),
      open: 1,
    });
  }
  write(memberPubkey, tries);
}

/** How a try ended, once that is certain. `sent_no_hash`: it went, but only the
 *  list can show it, so the member is still told to look there. */
export type TryEnd = "sent" | "sent_no_hash" | "not_sent";

export function tryEnded(memberPubkey: string, ref: Hex, end: TryEnd): void {
  if (waitingOn === ref) waitingOn = null;
  const tries = read(memberPubkey).map((t): UnclearTry => {
    if (t.ref !== ref) return t;
    const open = end === "sent_no_hash" ? t.open : t.open - 1;
    return end === "not_sent" ? { ...t, open } : { ...t, open, went: true };
  });
  write(memberPubkey, tries.filter((t) => t.open > 0));
}

/** The page has stopped waiting: whatever has no end by now is unclear. */
export function stoppedWaiting(): void {
  if (waitingOn === null) return;
  waitingOn = null;
  window.dispatchEvent(new Event(PENDING_CHANGED_EVENT));
}

/** The member's list has these payments: their end is known. */
export function forgetListed(memberPubkey: string, refs: ReadonlySet<string>): void {
  const tries = read(memberPubkey);
  const left = tries.filter((t) => !refs.has(t.ref));
  if (left.length < tries.length) write(memberPubkey, left);
}

/** Every payment that may have gone. */
export function unclearTries(memberPubkey: string): UnclearTry[] {
  return read(memberPubkey).filter((t) => t.open > (t.ref === waitingOn ? 1 : 0));
}

/** The one to tell the member about: for this address and amount, or else the newest of the last day. */
export function tryToLookFor(
  tries: UnclearTry[],
  payment: { recipient: string; amountUnits: bigint | null } | null,
  now = Date.now(),
): UnclearTry | undefined {
  const newestFirst = [...tries].reverse();
  return (
    newestFirst.find(
      (t) => t.recipient === payment?.recipient.trim().toLowerCase() && t.units === payment.amountUnits?.toString(),
    ) ?? newestFirst.find((t) => now - t.asked_at < RECENT_MS)
  );
}

/**
 * A sentence about the try that just ended, for a page where an earlier one may
 * have gone: it speaks of this try only.
 */
export function aboutThisTry(message: string): string {
  return message
    .replace(/\bNothing was sent\b/g, "This try sent nothing")
    .replace(/\bNo USDC was sent\b/g, "This try sent no USDC")
    .replace(/\b(nothing was sent|it was not sent)\b/g, "this try sent nothing")
    .replace(/^The settlement didn't go through\b/, "This try failed");
}
