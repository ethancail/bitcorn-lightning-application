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
// The same bill is the same payment, whatever the note: a note with a letter
// corrected must not pay twice. For two real invoices of the same amount the member
// says that this is another payment (saidAnother).
//
// THE SAME BILL ISN'T ALWAYS THE SAME AMOUNT (twoWallets.ts, sameBill). `units` is what
// leaves, BitCorn's fee in it. So it is another figure once the fee has changed. And until
// the fee went on top (R-131, 2026-12-29) a member typed what leaves: a $25 bill was
// tried as 25.00 then, and is 25.07 now. Counted as one bill by mistake, it costs a question.
//
// In the browser's storage, one key per member, like pendingStore.ts, and it
// tells the page of a change with the same event.

import type { Hex } from "viem";
import { load, save } from "./browserStore";
import type { SettlementRow, SettlementsResponse, SyncCursorResponse } from "./client";
import { PENDING_CHANGED_EVENT } from "./pendingStore";
import { newTradeRef } from "./tradeRef";
import { sameBill } from "./twoWallets";
import { waitForWallet } from "./walletPrompt";

const KEY_PREFIX = "bitcorn:stablecoin:unclear:";
const MOST = 50;
const MOST_PAGES = 10;
/** How long an unclear try is shown whatever the member is doing. One for the
 *  same address and amount is shown however old it is. */
const RECENT_MS = 24 * 60 * 60 * 1000;

// ─── How long a payment can be missing from the list ──────────────────────
//
// The node reads only blocks 64 below the newest (env.ts BASE_CONFIRMATION_DEPTH),
// looks once a minute while this page asks (base/sync.ts), and the list is read every 15 s: about a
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

/** The address and the amount, but for BitCorn's fee, make two tries the same payment. */
export interface Payment {
  recipient: string;
  /** What leaves the wallet. */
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
  /** This page's other transactions from that wallet since then: approvals, and other
   *  payments. They count too, and aren't this payment. */
  own?: Hex[];
  /** The wallet can only have sent it itself: it was asked for as a plain transaction, of a wallet that can't take its fee in USDC.
   *  Missing for anything else, and on an entry from before this was kept: then the count proves nothing (sentNothing). */
  alone?: true;
  /** The notes under which the member said that it is another payment than this. */
  others?: string[];
  /** The same for payments with this try's own note, or like it with none: by their amount, since nothing else tells them apart. */
  otherUnits?: string[];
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
    const key = KEY_PREFIX + memberPubkey.toLowerCase();
    const kept: unknown = JSON.parse(load(key) ?? "[]");
    if (!Array.isArray(kept)) return [];
    const now = Date.now();
    const tries: UnclearTry[] = kept.filter(
      (t) =>
        typeof t?.id === "string" &&
        typeof t.ref === "string" &&
        typeof t.recipient === "string" &&
        /^\d+$/.test(t.units) &&
        !(now - t.put_away_at > RECENT_MS),
    );
    // Asked or ended later than now: the clock was fast then, and has been set right.
    // It was by now at the latest, so the wait starts now, and this is kept.
    if (!tries.some((t) => Math.max(t.asked_at, t.ended_at ?? 0) > now)) return tries;
    const right = tries.map((t) => ({
      ...t,
      asked_at: Math.min(t.asked_at, now),
      ended_at: t.ended_at === undefined ? undefined : Math.min(t.ended_at, now),
    }));
    save(key, JSON.stringify(right));
    return right;
  } catch {
    return [];
  }
}

function write(memberPubkey: string, tries: UnclearTry[]): void {
  save(KEY_PREFIX + memberPubkey.toLowerCase(), JSON.stringify(tries.slice(-MOST)));
  window.dispatchEvent(new Event(PENDING_CHANGED_EVENT));
}

const billOf = (t: UnclearTry) => ({ recipient: t.recipient, units: BigInt(t.units) });
const isSameBill = (t: UnclearTry, p: Payment): boolean => sameBill(billOf(t), { recipient: p.recipient, units: p.amountUnits });
/** Whether the member has said that this payment is another one than that try. */
const isAnother = (t: UnclearTry, p: Payment): boolean =>
  (t.others?.includes(p.note.trim()) ?? false) || (t.note === p.note.trim() && (t.otherUnits?.includes(p.amountUnits.toString()) ?? false));
const isFor = (t: UnclearTry, p: Payment): boolean => isSameBill(t, p) && !isAnother(t, p);

/** The tries under which this same payment may have gone. */
export function triesOf(memberPubkey: string, p: Payment): UnclearTry[] {
  return read(memberPubkey).filter((t) => isFor(t, p));
}

/** This payment's reference: the one it was tried with when that try may have gone, else a new
 *  one. Never one of a try with another note: that may be another invoice, and what is known of
 *  the one would then be taken for the other. Nor of one with another amount: the node keeps
 *  one amount for a reference, and takes no other. `words`: what a new one is made from. None where
 *  the BitCorn wallet is on, since the words then stay on the node (tradeRef.ts). */
export function refFor(memberPubkey: string, p: Payment, words = p.note): Hex {
  const same = triesOf(memberPubkey, p).find((t) => t.note === p.note.trim() && t.units === p.amountUnits.toString());
  return same ? same.ref : newTradeRef(words);
}

/** Just before the wallet is asked for the payment itself. Returns the try's id.
 *  `approval`: this payment's own, which a count read just after it may lack.
 *  `alone`: see UnclearTry. */
export function tryAsked(
  memberPubkey: string,
  ref: Hex,
  p: Payment,
  wallet: string,
  count?: number,
  approval?: Hex,
  alone = false,
): string {
  const id = newTradeRef();
  const recipient = p.recipient.toLowerCase();
  const units = p.amountUnits.toString();
  const note = p.note.trim();
  const tries = read(memberPubkey);
  // Another payment than those, so those are another than this.
  const another = tries.filter((t) => isSameBill(t, p) && isAnother(t, p));
  waitingOn = id;
  live.add(id);
  write(memberPubkey, [
    ...tries,
    {
      id,
      ref,
      recipient,
      units,
      note,
      from: wallet.toLowerCase(),
      count,
      own: approval && [approval],
      ...(alone ? { alone } : {}),
      others: another.filter((t) => t.note !== note).map((t) => t.note),
      otherUnits: another.filter((t) => t.note === note).map((t) => t.units),
      asked_at: Date.now(),
    },
  ]);
  return id;
}

/** This page sent something from that wallet: an approval, or with `ref` a payment,
 *  which says nothing about the other tries, but settles those with that reference. */
export function ownSent(memberPubkey: string, wallet: string, hash: Hex, ref?: Hex): void {
  const tries = read(memberPubkey);
  if (tries.length === 0) return;
  write(
    memberPubkey,
    tries.map((t) =>
      t.from !== wallet.toLowerCase() || t.ref === ref
        ? t
        : { ...t, own: [...(t.own ?? []), hash].slice(-MOST) },
    ),
  );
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
  const asked = tries.find((t) => t.id === id);
  write(
    memberPubkey,
    tries.flatMap((t): UnclearTry[] => {
      if (t.id === id) return end === "unclear" ? [{ ...t, ended_at: Date.now(), put_away_at: undefined }] : [];
      // The payment went, and this try was ruled out before the wallet was asked again.
      if (end === "sent" && t.ref === asked?.ref && t.ended_at !== undefined) return [];
      // Whatever its note: the note may have been corrected since.
      const maybeWaiting = end === "not_taken" && asked !== undefined && sameBill(billOf(t), billOf(asked));
      return [maybeWaiting ? { ...t, ended_at: undefined, put_away_at: undefined } : t];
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

/** The references in the member's list. Received ones too: a payment from a wallet that
 *  was linked before to the one linked now is in the list as received. Not one that the network
 *  no longer has: that is no proof that it went. */
export function refsIn(rows: readonly SettlementRow[]): string[] {
  return rows.filter((r) => !r.missing_since).map((r) => r.trade_ref);
}

/** The member's list has these payments (refsIn): they went. */
export function forgetListed(memberPubkey: string, listed: readonly string[]): void {
  const tries = read(memberPubkey);
  const next = tries.filter((t) => !listed.includes(t.ref));
  if (next.length < tries.length) write(memberPubkey, next);
}

/** From when the member's word that it didn't go counts: a node that works must have
 *  seen the payment by then. */
export function noCountsFrom(t: UnclearTry): number {
  return t.ended_at === undefined ? 0 : t.ended_at + SHOWS_WITHIN_MS;
}

/** Whether it counts by now. Not while this page's own request is open. */
export function canSayNo(t: UnclearTry, now = Date.now()): boolean {
  return !live.has(t.id) && now >= noCountsFrom(t);
}

/** The member looked in the wallet and says that this payment didn't go. One the
 *  wallet never answered is over as of now, and waits like any other; else it is
 *  put away, and holds nothing any more (others may: othersHold). */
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

/** The member looked in the wallet and says that this payment went: its tries end. */
export function saidYes(memberPubkey: string, ref: Hex): void {
  write(memberPubkey, read(memberPubkey).filter((t) => t.ref !== ref));
}

/** The member says that this payment is another one than that try. It is known again by its note, or by its amount when the note is the same. */
export function saidAnother(memberPubkey: string, ref: Hex, { note, amountUnits }: Payment): void {
  write(
    memberPubkey,
    read(memberPubkey).map((t) => {
      if (t.ref !== ref) return t;
      return t.note === note.trim()
        ? { ...t, otherUnits: [...(t.otherUnits ?? []), amountUnits.toString()] }
        : { ...t, others: [...(t.others ?? []), note.trim()] };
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

/** The one to tell the member about: this same payment, first one with its note, or else the
 *  newest of the last day. */
export function tryToLookFor(
  tries: UnclearTry[],
  payment: Payment | null,
  now = Date.now(),
): UnclearTry | undefined {
  const newestFirst = tries.filter((t) => !t.put_away_at).reverse();
  return (
    (payment &&
      (newestFirst.find((t) => isFor(t, payment) && t.note === payment.note.trim()) ??
        newestFirst.find((t) => isFor(t, payment)))) ??
    newestFirst.find((t) => now - t.asked_at < RECENT_MS)
  );
}

/** Whether, once the member has answered about `on`, another try still holds the payment:
 *  the one in the form when `on` holds that, else `on`'s own. */
export function othersHold(tries: UnclearTry[], on: UnclearTry, form: Payment | null): boolean {
  const own = { recipient: on.recipient, amountUnits: BigInt(on.units), note: on.note };
  const p = form && isFor(on, form) ? form : own;
  return tries.some((t) => !t.put_away_at && t.ref !== on.ref && isFor(t, p));
}

/** When the node last read Base all right, by this browser's clock. 0: never. */
export function lastLook(cursor: SyncCursorResponse, readAt: number): number {
  return cursor.staleness_label === "never_synced" ? 0 : readAt - cursor.staleness_seconds * 1000;
}

/** Why the wallet isn't asked for a payment again yet, and which try is in the way. */
export type Hold = { on: UnclearTry } & (
  /** It can still be missing from the list, until then. */
  | { kind: "wait"; until: number }
  /** The node is behind: the time that passes proves nothing. */
  | { kind: "node_behind" }
  /** Something couldn't be read just now, so nothing is known: not that it didn't
   *  go, and not that only the member can say. */
  | { kind: "unread" }
  /** The wallet never answered, so it can still go, or the list can't tell: only
   *  the member can say (saidNo, saidYes). */
  | { kind: "ask" }
  /** It was from a wallet that isn't linked now, so the list hasn't got it: only
   *  the member can say, or link that wallet again. */
  | { kind: "other_wallet" }
);

function holdOf(on: UnclearTry, wallet: string, look: number | null, now: number): Hold | null {
  if (!isFrom(on, wallet)) return { kind: "other_wallet", on };
  if (on.ended_at === undefined) return { kind: "ask", on };
  if (look !== null && now - look > NODE_BEHIND_MS) return { kind: "node_behind", on };
  const until = on.ended_at + SHOWS_WITHIN_MS;
  if (now < until) return { kind: "wait", until, on };
  if (look === null) return { kind: "unread", on };
  if (look < on.ended_at + LOOK_HAS_IT_MS) return { kind: "node_behind", on };
  return on.from === undefined ? { kind: "ask", on } : null;
}

/** With several tries, the one that takes the most is told first, then the newest: an
 *  older one was ruled out before the wallet was asked again. */
const TOLD_FIRST: Hold["kind"][] = ["other_wallet", "ask", "node_behind", "unread", "wait"];

/** `tries`: those for one payment. `wallet`: the linked one, whose payments the list has.
 *  `look`: lastLook(), or null when the node's state isn't known. */
export function holdOn(tries: UnclearTry[], wallet: string, look: number | null, now = Date.now()): Hold | null {
  const holds = [...tries].reverse().flatMap((t) => (t.put_away_at ? [] : (holdOf(t, wallet, look, now) ?? [])));
  const until = (h: Hold) => (h.kind === "wait" ? h.until : 0);
  holds.sort((a, b) => TOLD_FIRST.indexOf(a.kind) - TOLD_FIRST.indexOf(b.kind) || until(b) - until(a));
  return holds[0] ?? null;
}

/** The node and Base, as checkEarlier reads them. */
export interface EarlierReads {
  cursor: () => Promise<SyncCursorResponse>;
  /** This block on Base, and when it was made, in ms; without a number, the newest one. */
  block: (number?: number) => Promise<{ number: number; time: number }>;
  /** The linked wallet as of that block: how many transactions it had sent, and whether
   *  it has code, as a contract does and an upgraded account (EIP-7702). */
  payer: (block: number) => Promise<{ count: number; hasCode: boolean }>;
  /** That transaction's number among the linked wallet's own (its nonce). Null: it isn't
   *  on the chain, or another account sent it. */
  numberOf: (hash: Hex) => Promise<number | null>;
  /** The member's list, newest first. */
  page: (beforeBlock?: number) => Promise<SettlementsResponse>;
  sleep?: (ms: number) => Promise<void>;
}

/** Base's public address is many servers, some a few blocks behind the others: one that
 *  lacks a new block says so, and has it a second later. So a read that fails, or finds
 *  nothing, is tried again. Null: it finds nothing. Undefined: it can't be read. */
const READS = 5;
const READ_AGAIN_MS = 1000;
const READ_LIMIT_MS = 5000;
async function readAgain<T>(read: () => Promise<T>, reads: EarlierReads): Promise<T | null | undefined> {
  const sleep = reads.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let found: T | null | undefined;
  for (let i = 0; i < READS && (found === undefined || found === null); i++) {
    if (i > 0) await sleep(READ_AGAIN_MS);
    found = await waitForWallet(read(), { timeoutMs: READ_LIMIT_MS }).catch(() => found);
  }
  return found;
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
 * Whether this try surely sent nothing, up to the block `payer` was read at. The list
 * isn't proof enough: the node's first reading of a block can miss a payment (the search
 * was answered by a Base node that lagged, or the chain dropped its newest blocks), and
 * its second comes only once the block is 30 minutes old (base/sync.ts). settle() takes the money of whoever calls it, and an account
 * without code calls only by a transaction of its own, which counts. An upgrade to a
 * smart account counts too. So no code, and the same count, is proof. With code,
 * somebody else can send for it; with a higher count, it did something, maybe this.
 *
 * All of that holds only for a payment the wallet sends itself (`alone`). MetaMask has a relayer of its own, and gives it any
 * payment whose network fee it takes in USDC or pays itself, also from an account with ETH, and often one that it upgrades on
 * the way (its delegation-7702-publish.ts; seen on Base Sepolia, 2026-12-28). The relayer sends that from its own account and
 * can still have it when MetaMask has reported an error. The page isn't told which way a payment went. So nothing asked of
 * MetaMask, or of any wallet that can take its fee in USDC, is ever cleared by the count, and nor is one request for both
 * steps of any wallet: the member is asked.
 *
 * Unless this page did it: a wallet numbers its transactions in order and uses each
 * number once, so when the page's own have every number since, there is none left for
 * this payment. Null: one of those can't be read.
 */
async function sentNothing(
  t: UnclearTry,
  payer: { count: number; hasCode: boolean },
  reads: EarlierReads,
): Promise<boolean | null> {
  if (!t.alone || payer.hasCode || t.count === undefined || payer.count < t.count) return false;
  const own = t.own ?? [];
  const since = payer.count - t.count;
  if (since === 0) return true;
  if (since > own.length) return false;
  const numbers = await Promise.all(own.map((hash) => readAgain(() => reads.numberOf(hash), reads)));
  for (let n = t.count; n < payer.count; n++) {
    if (!numbers.includes(n)) return numbers.includes(undefined) ? null : false;
  }
  return true;
}

/** The references listed since a day before `since` (the node has another clock).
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
      return { refs: refsIn([...rows.values()]), all };
    }
    // That block's other rows are on the next page, unless one block fills a page.
    if (before === last + 1) all = false;
    before = before === last + 1 ? last : last + 1;
  }
  return { refs: refsIn([...rows.values()]), all: false };
}

/** An earlier try that is in the list. `otherNote`: it had another note. `otherUnits`: another amount than this one, which was it. */
export interface Went { kind: "went"; otherNote?: boolean; otherUnits?: string }

/**
 * An earlier try for this same payment, read afresh: `went`, it is in the list;
 * a Hold, it can't be ruled out yet; null, nothing stands in the way. `wallet`:
 * the linked one, which pays. `kept`:
 * triesOf() when this run began, since the list on the page may have found the
 * payment, and dropped its entry, while an approval was confirming. `onReading`:
 * there is such a try, and this takes a moment.
 */
export async function checkEarlier(
  memberPubkey: string,
  p: Payment,
  wallet: string,
  kept: readonly UnclearTry[],
  reads: EarlierReads,
  onReading?: () => void,
): Promise<Went | Hold | null> {
  const held = (look: number | null) => holdOn(triesOf(memberPubkey, p), wallet, look);
  const tries = [...kept, ...triesOf(memberPubkey, p)];
  if (tries.length === 0) return null;
  // One whose entry has gone since: listed, or the member said in another tab that it
  // went, or it went from there. The page says to look.
  const gone = (): Hold | null => {
    const left = new Set(triesOf(memberPubkey, p).map((t) => t.id));
    const on = kept.find((t) => !left.has(t.id));
    return on ? { kind: "unread", on } : null;
  };
  onReading?.();
  try {
    // The node's last look first: the list read after it is at least as new.
    const seen = await lookOf(reads);
    const { refs, all } = await refsSince(Math.min(...tries.map((t) => t.asked_at), Date.now()), reads);
    forgetListed(memberPubkey, refs);
    const went = tries.filter((t) => refs.includes(t.ref));
    if (went.length > 0) {
      const alike = went.some((t) => t.units === p.amountUnits.toString());
      return { kind: "went", otherNote: went.every((t) => t.note !== p.note.trim()), ...(alike ? {} : { otherUnits: went[0].units }) };
    }
    const look = seen !== null && all ? seen.look : null;
    const open = triesOf(memberPubkey, p).filter((t) => !t.put_away_at).reverse(); // newest first
    const hold = held(look);
    if (hold !== null || seen === null || open.length === 0) return hold ?? gone();
    const payer = await readAgain(() => reads.payer(seen.block), reads);
    if (!payer) return held(look) ?? { kind: "unread", on: open[0] };
    for (const on of open) {
      const nothing = await sentNothing(on, payer, reads);
      if (!nothing) return held(look) ?? { kind: nothing === null ? "unread" : "ask", on };
    }
    // Once more: another tab may have asked for it during these reads.
    return held(look) ?? gone();
  } catch {
    // The node doesn't answer.
    return held(null) ?? gone();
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
    .replace(/\bnothing was sent\b/g, "this try sent nothing")
    // Said after an approval too, and that was sent.
    .replace(/\bit was not sent\b/g, "this try sent no USDC")
    .replace(/^The payment didn't go through\b/, "This try failed");
}
