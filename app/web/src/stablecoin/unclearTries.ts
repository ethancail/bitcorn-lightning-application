// The payments this browser asked the wallet for whose end isn't known: they may
// have gone. Kept so that the same payment isn't sent again while the first could
// still be missing from the list, so that a second try has the first one's
// reference, and so that the page never says "nothing was sent" over a payment
// that may have been.
//
// One entry per request to the wallet, written down BEFORE the wallet is asked
// and taken out only when it is certain that this request sent nothing, or when
// the member's list has it. So a page closed or loaded again while the wallet was
// open counts as unclear, as it must.
//
// In the browser's storage, one key per member, like pendingStore.ts, and it
// tells the page of a change with the same event.

import type { Hex } from "viem";
import { load, save } from "./browserStore";
import type { SettlementRow, SettlementsResponse, SyncCursorResponse } from "./client";
import { PENDING_CHANGED_EVENT } from "./pendingStore";
import { newTradeRef } from "./tradeRef";

const KEY_PREFIX = "bitcorn:stablecoin:unclear:";
const MOST = 50;
const MOST_PAGES = 10;
/** How long an unclear try is shown whatever the member is doing. One for the
 *  same address and amount is shown however old it is. */
const RECENT_MS = 24 * 60 * 60 * 1000;

// ─── How long a payment can be missing from the list ──────────────────────
//
// The node reads only blocks 64 below the newest (env.ts BASE_CONFIRMATION_DEPTH;
// 128 s at Base's 2 s a block), looks once a minute (base/sync.ts), and the list
// is read every 15 s: up to 3 min 23 s when all goes well.

const DEPTH_BLOCKS = 64;
const BLOCK_MS = 2_000;
const MINUTE = 60_000;
/** A look at Base this long after a payment has read its block: the 128 s, and
 *  room for a payment that takes a while to get into a block. */
const LOOK_HAS_IT_MS = 4 * MINUTE;
/** When such a look is to be expected: one look later, with room for a missed one. */
const SHOWS_WITHIN_MS = LOOK_HAS_IT_MS + 2 * MINUTE;
/** Without a good look for this long the node is behind (RAIL_STALE_THRESHOLD_MS). */
const NODE_BEHIND_MS = 3 * MINUTE;

/** What makes two tries the same payment. */
export interface Payment {
  recipient: string;
  amountUnits: bigint;
  note: string;
}

export interface UnclearTry {
  id: string;
  ref: Hex;
  recipient: string;
  units: string;
  note: string;
  asked_at: number;
  /** When the wallet answered. Without an answer it can still go at any time. */
  ended_at?: number;
  /** One with this reference went: the next payment like it is a new one. */
  went?: true;
  /** It went and has a row of its own; kept to count the list's rows by. */
  sent?: true;
  /** The member looked in the wallet and said that it didn't go. */
  put_away_at?: number;
}

/** The try this page is waiting on right now: not unclear yet. */
let waitingOn: string | null = null;
/** Tries this page asked for that the wallet hasn't answered. */
const live = new Set<string>();

function read(memberPubkey: string): UnclearTry[] {
  try {
    const kept: unknown = JSON.parse(load(KEY_PREFIX + memberPubkey.toLowerCase()) ?? "[]");
    if (!Array.isArray(kept)) return [];
    return kept.filter(
      (t) =>
        typeof t?.id === "string" &&
        typeof t.ref === "string" &&
        typeof t.recipient === "string" &&
        /^\d+$/.test(t.units) &&
        !(Date.now() - t.put_away_at > RECENT_MS),
    );
  } catch {
    return [];
  }
}

function write(memberPubkey: string, tries: UnclearTry[]): void {
  // One that went is kept only while another with its reference is unclear.
  const open = new Set(tries.filter((t) => !t.sent).map((t) => t.ref));
  save(
    KEY_PREFIX + memberPubkey.toLowerCase(),
    JSON.stringify(tries.filter((t) => open.has(t.ref)).slice(-MOST)),
  );
  window.dispatchEvent(new Event(PENDING_CHANGED_EVENT));
}

function isFor(t: UnclearTry, p: Payment): boolean {
  return (
    t.recipient === p.recipient.trim().toLowerCase() &&
    t.units === p.amountUnits.toString() &&
    t.note === p.note.trim()
  );
}

/** The tries under which this same payment may have gone, and none of their references is known to have. */
export function triesOf(memberPubkey: string, p: Payment): UnclearTry[] {
  const tries = read(memberPubkey).filter((t) => isFor(t, p));
  const went = new Set(tries.filter((t) => t.sent || t.went).map((t) => t.ref));
  return tries.filter((t) => !went.has(t.ref));
}

/** This payment's reference: the one it was tried with when that try may have gone, else a new one. */
export function refFor(memberPubkey: string, p: Payment): Hex {
  return triesOf(memberPubkey, p)[0]?.ref ?? newTradeRef(p.note);
}

/** Just before the wallet is asked for the payment itself. Returns the try's id. */
export function tryAsked(memberPubkey: string, ref: Hex, p: Payment): string {
  const id = newTradeRef();
  waitingOn = id;
  live.add(id);
  write(memberPubkey, [
    ...read(memberPubkey),
    {
      id,
      ref,
      recipient: p.recipient.toLowerCase(),
      units: p.amountUnits.toString(),
      note: p.note.trim(),
      asked_at: Date.now(),
    },
  ]);
  return id;
}

/**
 * The wallet's answer to a try.
 *   sent          it went, and has its hash
 *   sent_no_hash  it went, but only the list can show it
 *   not_sent      it surely didn't go
 *   not_taken     it didn't, because the wallet has another request waiting,
 *                 which may be an earlier try: that one can still go
 *   unclear       it may have gone, but not later than now
 */
export type TryEnd = "sent" | "sent_no_hash" | "not_sent" | "not_taken" | "unclear";

export function tryEnded(memberPubkey: string, id: string, end: TryEnd): void {
  if (waitingOn === id) waitingOn = null;
  live.delete(id);
  const tries = read(memberPubkey);
  const ref = tries.find((t) => t.id === id)?.ref;
  write(
    memberPubkey,
    tries.flatMap((t): UnclearTry[] => {
      if (t.id === id) {
        if (end === "not_sent" || end === "not_taken") return [];
        if (end === "sent") return [{ ...t, sent: true }];
        return [{ ...t, ended_at: Date.now(), ...(end === "sent_no_hash" ? { went: true as const } : {}) }];
      }
      if (t.ref === ref && end === "not_taken") return [{ ...t, ended_at: undefined, put_away_at: undefined }];
      return [t];
    }),
  );
}

/** The page has stopped waiting: a try without an end by now is unclear. */
export function stoppedWaiting(): void {
  if (waitingOn === null) return;
  waitingOn = null;
  window.dispatchEvent(new Event(PENDING_CHANGED_EVENT));
}

/** This page's own request, still open in the wallet (settleFlow.ts rule 0b). */
export function isLive(t: UnclearTry): boolean {
  return live.has(t.id);
}

/** The references of the payments the member sent, one for each row of the list. */
export function sentRefs(rows: readonly SettlementRow[]): string[] {
  return rows.filter((r) => r.direction === "sent").map((r) => r.trade_ref);
}

/**
 * The member's list has these payments (sentRefs). A
 * reference is done with once the list has a row for every try that may have
 * gone; until then another one is still open.
 */
export function forgetListed(memberPubkey: string, listed: readonly string[]): void {
  const tries = read(memberPubkey);
  const next = tries.flatMap((t): UnclearTry[] => {
    const rows = listed.filter((ref) => ref === t.ref).length;
    if (rows === 0) return [t];
    if (rows >= tries.filter((o) => o.ref === t.ref).length) return [];
    return [t.went ? t : { ...t, went: true }];
  });
  if (next.length < tries.length || next.some((t, i) => t !== tries[i])) write(memberPubkey, next);
}

/** The member looked in the wallet and says that this payment didn't go. */
export function putAway(memberPubkey: string, ref: Hex): void {
  write(
    memberPubkey,
    read(memberPubkey).map((t) => (t.ref === ref && !live.has(t.id) ? { ...t, put_away_at: Date.now() } : t)),
  );
}

/** Every payment that may have gone, those the member put away for a day after. */
export function unclearTries(memberPubkey: string): UnclearTry[] {
  return read(memberPubkey).filter((t) => !t.sent && t.id !== waitingOn);
}

/** The one to tell the member about: this same payment, one with its address and amount, or else
 *  the newest of the last day. */
export function tryToLookFor(
  tries: UnclearTry[],
  payment: Payment | null,
  now = Date.now(),
): UnclearTry | undefined {
  const newestFirst = tries.filter((t) => !t.put_away_at).reverse();
  return (
    (payment &&
      (newestFirst.find((t) => isFor(t, payment)) ??
        newestFirst.find((t) => isFor(t, { ...payment, note: t.note })))) ??
    newestFirst.find((t) => now - t.asked_at < RECENT_MS)
  );
}

/** When the node last read Base all right, by this browser's clock. 0: never. */
export function lastLook(cursor: SyncCursorResponse, readAt: number): number {
  return cursor.staleness_label === "never_synced" ? 0 : readAt - cursor.staleness_seconds * 1000;
}

/** Why the wallet isn't asked for a payment again yet. */
export type Hold =
  /** It can still be missing from the list, until then. */
  | { kind: "wait"; until: number }
  /** The node is behind or doesn't answer: the time that passes proves nothing. */
  | { kind: "node_behind" }
  /** The wallet never answered, so it can still go: only the member can say. */
  | { kind: "ask" };

/** `look`: lastLook(), or null when the node's state isn't known. */
export function holdOn(tries: UnclearTry[], p: Payment, look: number | null, now = Date.now()): Hold | null {
  const same = tries.filter((t) => !t.sent && !t.put_away_at && isFor(t, p));
  if (same.length === 0) return null;
  if (same.some((t) => t.ended_at === undefined)) return { kind: "ask" };
  const ended = Math.max(...same.map((t) => t.ended_at!));
  if (look !== null && now - look > NODE_BEHIND_MS) return { kind: "node_behind" };
  if (now < ended + SHOWS_WITHIN_MS) return { kind: "wait", until: ended + SHOWS_WITHIN_MS };
  return look !== null && look >= ended + LOOK_HAS_IT_MS ? null : { kind: "node_behind" };
}

/** The node and Base, as checkEarlier reads them. */
export interface EarlierReads {
  cursor: () => Promise<SyncCursorResponse>;
  /** The newest block on Base. */
  tip: () => Promise<bigint>;
  /** The member's list, newest first. */
  page: (beforeBlock?: number) => Promise<SettlementsResponse>;
}

/** lastLook(), or earlier when the node's last block says so: after a long stop
 *  the node counts a look as good that read only part of what it missed. Null
 *  when Base doesn't answer: that can't be told then. */
async function lookOf(reads: EarlierReads): Promise<number | null> {
  const readAt = Date.now();
  const cursor = await reads.cursor();
  const tip = await reads.tip().catch(() => null);
  if (tip === null) return null;
  const missed = Number(tip) - cursor.last_synced_block_number - DEPTH_BLOCKS;
  return Math.min(lastLook(cursor, readAt), readAt - Math.max(0, missed) * BLOCK_MS);
}

/** The references sent since a day before `since` (the node has another clock).
 *  `all` is false when some of them may not have been read. */
async function refsSince(since: number, reads: EarlierReads): Promise<{ refs: string[]; all: boolean }> {
  const rows = new Map<string, SettlementRow>();
  let all = true;
  let before: number | undefined;
  for (let i = 0; i < MOST_PAGES; i++) {
    const { settlements, next_before_block: last } = await reads.page(before);
    for (const row of settlements) rows.set(`${row.tx_hash} ${row.log_index}`, row);
    const oldest = settlements[settlements.length - 1];
    if (last === null || !oldest || oldest.discovered_at < since - RECENT_MS) {
      return { refs: sentRefs([...rows.values()]), all };
    }
    // That block's other rows are on the next page, unless one block fills a page.
    if (before === last + 1) all = false;
    before = before === last + 1 ? last : last + 1;
  }
  return { refs: sentRefs([...rows.values()]), all: false };
}

/**
 * An earlier try for this same payment, read afresh: `went`, it is in the list;
 * a Hold, it can't be ruled out yet; null, nothing stands in the way. `kept`:
 * triesOf() when this run began, since the list on the page may have found the
 * payment, and dropped its entry, while an approval was confirming.
 */
export async function checkEarlier(
  memberPubkey: string,
  p: Payment,
  kept: readonly UnclearTry[],
  reads: EarlierReads,
): Promise<{ kind: "went" } | Hold | null> {
  const held = (look: number | null) => holdOn(unclearTries(memberPubkey), p, look);
  const tries = [...kept, ...triesOf(memberPubkey, p)];
  if (tries.length === 0 && !held(null)) return null;
  try {
    // The node's last look first: the list read after it is at least as new.
    const look = await lookOf(reads);
    const { refs, all } = await refsSince(Math.min(...tries.map((t) => t.asked_at), Date.now()), reads);
    forgetListed(memberPubkey, refs);
    return tries.some((t) => refs.includes(t.ref)) ? { kind: "went" } : held(all ? look : null);
  } catch {
    // The node doesn't answer. An entry that is gone may have been found in the list.
    const left = new Set(triesOf(memberPubkey, p).map((t) => t.ref));
    return held(null) ?? (kept.some((t) => !left.has(t.ref)) ? { kind: "node_behind" } : null);
  }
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
