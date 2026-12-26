// The payments this browser asked the wallet for whose end isn't known: they may
// have gone. Kept so that the same payment isn't sent again while the first could
// still be missing from the list, so that a second try has the first one's
// reference, and so that the page never says "nothing was sent" over a payment
// that may have been.
//
// One entry per request to the wallet, written down BEFORE the wallet is asked
// and taken out only when it is certain that this request sent nothing, or when
// the payment is known to have gone: the list has its reference, or a later try
// got its hash. So a page closed or loaded again while the wallet was open counts
// as unclear, as it must.
//
// A payment is tried again only once the node must have seen the try before, or
// the member said that it didn't go (holdOn, saidNo). So one row in the list
// settles every try with its reference.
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
// The node reads only blocks 64 below the newest (env.ts BASE_CONFIRMATION_DEPTH),
// looks once a minute (base/sync.ts), and the list is read every 15 s: about a
// minute and a half when all goes well. How long 64 blocks take is Base's to
// change (128 s until 2026-11-05, 13 s since), so nothing here works a time out
// from a number of blocks: the last block the node read says when it was made.

const MINUTE = 60_000;
/** How old the last block of a good look may be. One older than this makes the
 *  look count as that much earlier. */
const BLOCK_AGE_MS = 2 * MINUTE;
/** A look at Base this long after a payment has read its block: the 2 minutes
 *  above, and 2 more for a payment that takes a while to get into a block. So
 *  the node has read all blocks made up to 2 minutes after the wallet's answer. */
const LOOK_HAS_IT_MS = 2 * MINUTE + BLOCK_AGE_MS;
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
  /** The wallet that was asked. The list has only the linked wallet's payments. Missing
   *  on an entry from before this was kept: then the list proves nothing. */
  from?: string;
  /** How many transactions that wallet had sent just before it was asked. */
  count?: number;
  asked_at: number;
  /** When the wallet answered. Without an answer it can still go at any time. */
  ended_at?: number;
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
  save(KEY_PREFIX + memberPubkey.toLowerCase(), JSON.stringify(tries.slice(-MOST)));
  window.dispatchEvent(new Event(PENDING_CHANGED_EVENT));
}

function isFor(t: UnclearTry, p: Payment): boolean {
  return (
    t.recipient === p.recipient.trim().toLowerCase() &&
    t.units === p.amountUnits.toString() &&
    t.note === p.note.trim()
  );
}

/** The tries under which this same payment may have gone. */
export function triesOf(memberPubkey: string, p: Payment): UnclearTry[] {
  return read(memberPubkey).filter((t) => isFor(t, p));
}

/** This payment's reference: the one it was tried with when that try may have gone, else a new one. */
export function refFor(memberPubkey: string, p: Payment): Hex {
  return triesOf(memberPubkey, p)[0]?.ref ?? newTradeRef(p.note);
}

/** Just before the wallet is asked for the payment itself. Returns the try's id. */
export function tryAsked(memberPubkey: string, ref: Hex, p: Payment, wallet: string, count?: number): string {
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
      from: wallet.toLowerCase(),
      count,
      asked_at: Date.now(),
    },
  ]);
  return id;
}

/**
 * The wallet's answer to a try.
 *   sent       it went, and has its hash
 *   not_sent   it surely didn't go
 *   not_taken  it didn't, because the wallet has another request waiting,
 *              which may be an earlier try: that one can still go
 *   unclear    it may have gone, but not later than now
 */
export type TryEnd = "sent" | "not_sent" | "not_taken" | "unclear";

export function tryEnded(memberPubkey: string, id: string, end: TryEnd): void {
  if (waitingOn === id) waitingOn = null;
  live.delete(id);
  const tries = read(memberPubkey);
  const ref = tries.find((t) => t.id === id)?.ref;
  write(
    memberPubkey,
    tries.flatMap((t): UnclearTry[] => {
      if (t.id === id) return end === "unclear" ? [{ ...t, ended_at: Date.now(), put_away_at: undefined }] : [];
      if (t.ref !== ref) return [t];
      // The payment went, and this try was ruled out before the wallet was asked again.
      if (end === "sent" && t.ended_at !== undefined) return [];
      return [end === "not_taken" ? { ...t, ended_at: undefined, put_away_at: undefined } : t];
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

/** The references of the payments the member sent. */
export function sentRefs(rows: readonly SettlementRow[]): string[] {
  return rows.filter((r) => r.direction === "sent").map((r) => r.trade_ref);
}

/** The member's list has these payments (sentRefs): they went. */
export function forgetListed(memberPubkey: string, listed: readonly string[]): void {
  const tries = read(memberPubkey);
  const next = tries.filter((t) => !listed.includes(t.ref));
  if (next.length < tries.length) write(memberPubkey, next);
}

/** Whether the member's word that it didn't go counts by now. Not while this page's
 *  own request is open, nor before a node that works must have seen the payment. */
export function canSayNo(t: UnclearTry, now = Date.now()): boolean {
  return !live.has(t.id) && (t.ended_at === undefined || now >= t.ended_at + SHOWS_WITHIN_MS);
}

/** The member looked in the wallet and says that this payment didn't go. One the
 *  wallet never answered is over as of now, and waits like any other; else it is
 *  put away. */
export function saidNo(memberPubkey: string, ref: Hex): void {
  const now = Date.now();
  write(
    memberPubkey,
    read(memberPubkey).map((t) => {
      if (t.ref !== ref || !canSayNo(t, now)) return t;
      return t.ended_at === undefined ? { ...t, ended_at: now } : { ...t, put_away_at: now };
    }),
  );
}

/** Every payment that may have gone, those the member put away for a day after. */
export function unclearTries(memberPubkey: string): UnclearTry[] {
  return read(memberPubkey).filter((t) => t.id !== waitingOn);
}

/** Whether the linked wallet's list can have this try: not one from another wallet. */
export function isFrom(t: UnclearTry, wallet: string): boolean {
  return t.from === undefined || t.from === wallet.toLowerCase();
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
  /** The wallet never answered, so it can still go, or the list can't tell: only
   *  the member can say (saidNo). */
  | { kind: "ask" }
  /** It was from a wallet that isn't linked now, so the list hasn't got it: only
   *  the member can say, or link that wallet again. */
  | { kind: "other_wallet"; from: string };

/** `tries`: those for one payment. `wallet`: the linked one, whose payments the list has.
 *  `look`: lastLook(), or null when the node's state isn't known. */
export function holdOn(tries: UnclearTry[], wallet: string, look: number | null, now = Date.now()): Hold | null {
  const same = tries.filter((t) => !t.put_away_at);
  if (same.length === 0) return null;
  const elsewhere = same.find((t) => !isFrom(t, wallet));
  if (elsewhere) return { kind: "other_wallet", from: elsewhere.from! };
  if (same.some((t) => t.ended_at === undefined)) return { kind: "ask" };
  const ended = Math.max(...same.map((t) => t.ended_at!));
  if (look !== null && now - look > NODE_BEHIND_MS) return { kind: "node_behind" };
  if (now < ended + SHOWS_WITHIN_MS) return { kind: "wait", until: ended + SHOWS_WITHIN_MS };
  if (look === null || look < ended + LOOK_HAS_IT_MS) return { kind: "node_behind" };
  return same.some((t) => t.from === undefined) ? { kind: "ask" } : null;
}

/** The node and Base, as checkEarlier reads them. */
export interface EarlierReads {
  cursor: () => Promise<SyncCursorResponse>;
  /** This block on Base, and when it was made, in ms; without a number, the newest one. */
  block: (number?: number) => Promise<{ number: number; time: number }>;
  /** The linked wallet as of that block: how many transactions it had sent, and whether
   *  it has code, as a contract does and an upgraded account (EIP-7702). */
  payer: (block: number) => Promise<{ count: number; hasCode: boolean }>;
  /** The member's list, newest first. */
  page: (beforeBlock?: number) => Promise<SettlementsResponse>;
}

/** lastLook(), or earlier when the last block the node read is old: its look may
 *  have read only a part, have taken long, or asked a Base node that stands still.
 *  The block's age is counted from the node's clock or from the newest block,
 *  whichever is later, so neither a slow clock nor a page's Base node that stands
 *  still makes it look newer. This browser's clock isn't used for it. Two reads of
 *  Base. Null when one fails or the times make no sense: it can't be told then.
 *  `block`: the newer of the two. */
async function lookOf(reads: EarlierReads): Promise<{ look: number; block: number } | null> {
  const readAt = Date.now();
  const cursor = await reads.cursor();
  const read = await Promise.all([reads.block(cursor.last_synced_block_number), reads.block()]).catch(() => null);
  if (read === null) return null;
  const [last, newest] = read;
  const nodeNow = cursor.last_synced_at + cursor.staleness_seconds * 1000;
  const age = Math.max(nodeNow, newest.time) - last.time;
  if (!(age >= 0)) return null; // also when a time is missing (NaN)
  return {
    look: Math.min(lastLook(cursor, readAt), readAt - Math.max(0, age - BLOCK_AGE_MS)),
    block: Math.max(last.number, newest.number),
  };
}

/**
 * Whether these tries surely sent nothing, up to that block. The list isn't proof
 * enough: the node reads each block once, so a payment can be missing from it for
 * good (the search was answered by a Base node that lagged, or the chain dropped
 * its newest blocks). settle() takes the money of whoever calls it, and an account
 * without code calls only by a transaction of its own, which counts. An upgrade to
 * a smart account counts too. So the same count, and no code, is proof. With code,
 * somebody else can send for it; with a higher count, it did something, maybe this.
 */
async function sentNothing(tries: readonly UnclearTry[], block: number, reads: EarlierReads): Promise<boolean> {
  const payer = await reads.payer(block).catch(() => null);
  return payer !== null && !payer.hasCode && tries.every((t) => t.count === payer.count);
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
 * a Hold, it can't be ruled out yet; null, nothing stands in the way. `wallet`:
 * the linked one, which pays. `kept`:
 * triesOf() when this run began, since the list on the page may have found the
 * payment, and dropped its entry, while an approval was confirming.
 */
export async function checkEarlier(
  memberPubkey: string,
  p: Payment,
  wallet: string,
  kept: readonly UnclearTry[],
  reads: EarlierReads,
): Promise<{ kind: "went" } | Hold | null> {
  const held = (look: number | null) => holdOn(triesOf(memberPubkey, p), wallet, look);
  const tries = [...kept, ...triesOf(memberPubkey, p)];
  if (tries.length === 0) return null;
  try {
    // The node's last look first: the list read after it is at least as new.
    const look = await lookOf(reads);
    const { refs, all } = await refsSince(Math.min(...tries.map((t) => t.asked_at), Date.now()), reads);
    forgetListed(memberPubkey, refs);
    if (tries.some((t) => refs.includes(t.ref))) return { kind: "went" };
    const hold = held(look !== null && all ? look.look : null);
    const open = triesOf(memberPubkey, p).filter((t) => !t.put_away_at);
    if (hold !== null || look === null || open.length === 0) return hold;
    return (await sentNothing(open, look.block, reads)) ? null : { kind: "ask" };
  } catch {
    // The node doesn't answer. An entry that is gone may have been found in the
    // list, or answered with a no in another tab: the page says to look.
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
