// guards: money, integrity, consent-text
// catches: the wallet opened again for a payment that went but isn't in the list
// yet, also on the member's word; a warning left over from a try after its retry
// went; two payments sharing a reference, or a second try getting a new one; a try
// that surely didn't go wiping out an earlier one that may have; and a node that is
// behind taken for one that has caught up, or the other way round; and a payment
// from a wallet that isn't linked now, or one the node's list lacks for good, taken
// for one that didn't go.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SettlementRow, SyncCursorResponse } from "./client";
import {
  canSayNo, checkEarlier, type EarlierReads, forgetListed, holdOn, lastLook, refFor, saidNo, stoppedWaiting, triesOf, tryAsked,
  tryEnded, tryToLookFor, unclearTries, type TryEnd,
} from "./unclearTries";

const ME = "02" + "a".repeat(64);
const PAY = { recipient: "0x" + "Ab".repeat(20), amountUnits: 100_000_000n, note: "Invoice 1042" };
const MIN = 60_000;
const WALLET = "0x" + "11".repeat(20);

/** The wallet is asked; `end` undefined: the page never hears how it ended. */
function attempt(p = PAY, end?: TryEnd) {
  const ref = refFor(ME, p);
  const id = tryAsked(ME, ref, p, WALLET, 5);
  if (end) tryEnded(ME, id, end);
  stoppedWaiting();
  return ref;
}
const cursor = (over: Partial<SyncCursorResponse> = {}): SyncCursorResponse => {
  const age = over.staleness_seconds ?? 20;
  return {
    last_synced_block_number: 1, last_synced_at: Date.now() - age * 1000, staleness_seconds: age, staleness_label: "fresh", ...over,
  };
};
/** Base, by the ages of the node's last block and of the newest one. */
const blocks = (nodes: number, newest = 0) => ({
  block: async (number?: number) => ({ number: number ?? 100, time: Date.now() - (number === undefined ? newest : nodes) }),
});
/** A node whose list has `listed`, newest first, `size` rows to a page. */
const node = (listed: string[], over: Partial<SyncCursorResponse> = {}, size = 50): EarlierReads => ({
  cursor: async () => cursor(over),
  ...blocks(33_000),
  payer: async () => ({ count: 5, hasCode: false }),
  page: async (before = Infinity) => {
    const rows = listed.map((trade_ref, i) => ({
      trade_ref, tx_hash: `0x${i}`, log_index: 0, block_number: 1000 - i, direction: "sent", discovered_at: Date.now(),
    }) as SettlementRow).filter((r) => r.block_number < before);
    const settlements = rows.slice(0, size);
    return { settlements, next_before_block: rows.length > size ? settlements[size - 1].block_number : null };
  },
});
const down: EarlierReads = { ...node([]), cursor: () => Promise.reject(new Error("down")) };

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

it("every new payment has a reference of its own, with the same note or none", () => {
  const refs = [PAY, PAY, { ...PAY, note: "" }, { ...PAY, note: "" }].map((p) => attempt(p, "sent"));
  expect(new Set(refs).size).toBe(4);
  for (const r of refs) expect(r).toMatch(/^0x[0-9a-f]{64}$/);
  expect(refs[0].slice(0, 34)).toBe(refs[1].slice(0, 34)); // the note's own code
  expect(refs[2].slice(0, 34)).not.toBe(refs[3].slice(0, 34));
});

it("a payment that may have gone keeps its reference until the list has it; another payment never gets it", () => {
  const first = attempt();
  expect(refFor(ME, { ...PAY, recipient: PAY.recipient.toLowerCase() })).toBe(first);
  for (const other of [{ ...PAY, amountUnits: 1n }, { ...PAY, note: "Invoice 1043" }, { ...PAY, recipient: "0x" + "c".repeat(40) }]) {
    expect(refFor(ME, other)).not.toBe(first);
  }
  forgetListed(ME, [first]);
  expect(unclearTries(ME)).toEqual([]);
  expect(refFor(ME, PAY)).not.toBe(first);
});

// Catches the first try still said to "may have gone", and next month's payment held for it.
it("a later try that surely didn't go leaves the earlier one unclear; one that went ends it", () => {
  const first = attempt(PAY, "unclear");
  attempt(PAY, "not_sent");
  expect(unclearTries(ME)).toHaveLength(1);
  expect(refFor(ME, PAY)).toBe(first);
  attempt(PAY, "sent");
  expect(unclearTries(ME)).toEqual([]);
  expect(refFor(ME, PAY)).not.toBe(first);
  // The same when the page never heard the retry's end, and the list has it: one row.
  const again = attempt(PAY, "unclear");
  attempt();
  forgetListed(ME, [again]);
  expect(unclearTries(ME)).toEqual([]);
});

it("a payment is unclear once the page stops waiting, not while the wallet is open; a late no clears it", () => {
  const id = tryAsked(ME, refFor(ME, PAY), PAY, WALLET);
  expect(unclearTries(ME)).toEqual([]);
  stoppedWaiting();
  expect(unclearTries(ME)).toHaveLength(1);
  tryEnded(ME, id, "not_sent");
  expect(unclearTries(ME)).toEqual([]);
});

it("the member is told of a try for the same address and amount however old, and of any other for a day", () => {
  attempt();
  const [tried] = unclearTries(ME);
  const after = tried.asked_at + 40 * 86_400_000;
  expect(tryToLookFor([tried], { ...PAY, note: "another" }, after)).toBe(tried);
  expect(tryToLookFor([tried], null, after)).toBeUndefined();
  expect(tryToLookFor([tried], null, tried.asked_at + 1000)).toBe(tried);
});

// Catches the same payment sent twice because the first wasn't in the list yet.
it("the same payment waits until a good look at Base must have found the first; another is never held up", () => {
  attempt(PAY, "unclear");
  const ended = Date.now();
  const hold = (look: number | null, p = PAY) => holdOn(triesOf(ME, p), WALLET, look);
  later(4 * MIN); // the node's worst good case is under 3.5 minutes
  expect(hold(Date.now())).toMatchObject({ kind: "wait" });
  expect(hold(Date.now() - 4 * MIN)).toEqual({ kind: "node_behind" }); // no time is promised
  for (const other of [{ ...PAY, amountUnits: 1n }, { ...PAY, note: "another" }, { ...PAY, recipient: "0x" + "c".repeat(40) }]) {
    expect(hold(Date.now(), other)).toBeNull();
  }
  later(60 * MIN);
  expect(hold(Date.now() - 30_000)).toBeNull();
  // Time alone proves nothing: the node stopped, never looked, or isn't known.
  for (const look of [ended + MIN, lastLook(cursor({ staleness_label: "never_synced", staleness_seconds: 0 }), Date.now()), null]) {
    expect(hold(look)).toEqual({ kind: "node_behind" });
  }
});

// Catches a request still open in the wallet cleared by the clock after a reload.
it("a try the wallet never answered is cleared by the member's word only, not by time", async () => {
  attempt(PAY, "unclear");
  const ref = attempt(); // no answer
  later(30 * MIN);
  expect(await checkEarlier(ME, PAY, WALLET, triesOf(ME, PAY), node([]))).toEqual({ kind: "ask" });
});

// Catches the wallet opened again on the member's word before the node must have seen the first try.
it("the member's no starts the wait for a try the wallet never answered, and ends no wait that is running", async () => {
  attempt();
  expect(canSayNo(unclearTries(ME)[0])).toBe(false); // open in this page: the wallet will say
  // As after a reload: another page's try, open in the wallet.
  const [key] = Object.keys(localStorage);
  localStorage.setItem(key, JSON.stringify(unclearTries(ME).map((t) => ({ ...t, id: "from before the reload" }))));
  const [{ ref }] = unclearTries(ME);
  const check = (n: EarlierReads) => checkEarlier(ME, PAY, WALLET, triesOf(ME, PAY), n);
  const behind = node([], { staleness_seconds: 3600 });

  saidNo(ME, ref);
  expect(await check(node([]))).toMatchObject({ kind: "wait" });
  saidNo(ME, ref); // again at once, also with the node behind
  expect(await check(node([]))).toMatchObject({ kind: "wait" });
  expect(await check(behind)).toEqual({ kind: "node_behind" });

  // The way out when the node stays behind: by now a node that works would have it.
  later(7 * MIN);
  expect(await check(behind)).toEqual({ kind: "node_behind" });
  saidNo(ME, ref);
  expect(tryToLookFor(unclearTries(ME), PAY)).toBeUndefined();
  expect(unclearTries(ME)).toHaveLength(1); // still counts for the page's words
  expect(await check(behind)).toBeNull();
  expect(await check(node([ref]))).toEqual({ kind: "went" }); // the member was wrong
});

// Catches a second payment asked for after the list on the page found the first.
it("an earlier try found in the list during a run stops it, also when its entry is already gone", async () => {
  const first = attempt(PAY, "unclear");
  const kept = triesOf(ME, PAY);
  forgetListed(ME, [first]); // the list's own refresh
  expect(await checkEarlier(ME, PAY, WALLET, kept, node([first]))).toEqual({ kind: "went" });
  expect(await checkEarlier(ME, PAY, WALLET, kept, down)).toEqual({ kind: "node_behind" });
  expect(await checkEarlier(ME, PAY, WALLET, triesOf(ME, PAY), node([first]))).toBeNull(); // the next payment
});

// Catches a node that has caught up called behind for most of each minute, and a payment in
// blocks the node hasn't read taken for one that didn't go.
it("how far the node has read goes by the time of its last block, not by its word or by a count of blocks", async () => {
  attempt(PAY, "unclear");
  later(30 * MIN);
  const check = (reads: Partial<EarlierReads>, over = {}) => checkEarlier(ME, PAY, WALLET, triesOf(ME, PAY), { ...node([], over), ...reads });
  // Permits: just before the next look, at five blocks a second and at one in two.
  for (const depth of [13_000, 128_000]) expect(await check(blocks(depth + 60_000), { staleness_seconds: 60 })).toBeNull();
  for (const [why, reads, over] of [
    ["it says it is current, and read only a part", blocks(40 * MIN)],
    ["the page's Base node stands still too", blocks(40 * MIN, 40 * MIN)],
    ["the node's clock is slow", blocks(40 * MIN), { last_synced_at: Date.now() - 39 * MIN }],
    ["the block's time can't be read", { block: (b) => (b === undefined ? blocks(0).block() : Promise.reject(new Error("down"))) }],
    ["the block is from the future", blocks(-10 * MIN)],
  ] as [string, Partial<EarlierReads>, object?][]) {
    expect(await check(reads, over), why).toEqual({ kind: "node_behind" });
  }
});

// Catches a payment that is past the first page taken for one that didn't go.
it("a payment further down the list is found, and a list that can't be read whole proves nothing", async () => {
  const first = attempt(PAY, "unclear");
  later(30 * MIN);
  const others = Array.from({ length: 7 }, (_, i) => `0x${i}`);
  const check = (n: EarlierReads) => checkEarlier(ME, PAY, WALLET, triesOf(ME, PAY), n);
  expect(await check(node(others, {}, 3))).toBeNull();
  expect(await check(node(Array(40).fill("0x"), {}, 2))).toEqual({ kind: "node_behind" }); // too long to read
  expect(await check(node(others, {}, 1))).toEqual({ kind: "node_behind" }); // one block fills a page
  expect(await check(node([...others, first], {}, 3))).toEqual({ kind: "went" });
});

// Catches a second payment after another wallet was linked: its list never has the first.
it("a try from a wallet that isn't linked now is held until the member says no, or links it again", async () => {
  attempt(PAY, "unclear");
  const [{ ref }] = unclearTries(ME);
  later(30 * MIN);
  const check = (wallet: string) => checkEarlier(ME, PAY, wallet, triesOf(ME, PAY), node([]));
  const NEW = "0x" + "22".repeat(20);
  expect(await check(NEW)).toEqual({ kind: "other_wallet", from: WALLET });
  expect(await check(WALLET.toUpperCase().replace("0X", "0x"))).toBeNull();
  // One kept without its wallet: nobody knows whose list to look in.
  const [key] = Object.keys(localStorage);
  const kept = localStorage.getItem(key)!;
  localStorage.setItem(key, kept.replace(`"from":"${WALLET}",`, ""));
  expect(await check(WALLET)).toEqual({ kind: "ask" });
  for (const before of [localStorage.getItem(key)!, kept]) {
    localStorage.setItem(key, before);
    saidNo(ME, ref);
    expect(await check(NEW)).toBeNull();
  }
});

// Catches a second payment when the node's list lacks the first for good.
it("a payment that isn't in the list is sent again only when the wallet has sent nothing since, or on the member's word", async () => {
  const ref = attempt(PAY, "unclear");
  later(30 * MIN);
  const check = (payer: EarlierReads["payer"]) => checkEarlier(ME, PAY, WALLET, triesOf(ME, PAY), { ...node([]), payer });
  expect(await check(async () => ({ count: 5, hasCode: false }))).toBeNull();
  const unproven: EarlierReads["payer"][] = [
    async () => ({ count: 6, hasCode: false }),
    async () => ({ count: 5, hasCode: true }), // somebody else can send for it
    () => Promise.reject(new Error("down")),
  ];
  for (const payer of unproven) expect(await check(payer)).toEqual({ kind: "ask" });
  saidNo(ME, ref);
  expect(await check(unproven[0])).toBeNull();
});

// Catches a warning about a request the wallet never took, and an earlier one cleared while it waits there.
it("a request the wallet didn't take leaves no entry, and an earlier one may be what is waiting", () => {
  attempt(PAY, "not_taken");
  expect(unclearTries(ME)).toEqual([]);
  attempt(PAY, "unclear");
  attempt(PAY, "not_taken");
  expect(unclearTries(ME)).toHaveLength(1);
  expect(holdOn(triesOf(ME, PAY), WALLET, Date.now())).toEqual({ kind: "ask" });
});

// Catches "Nothing was sent" and a second payment when the browser stores nothing.
it("with storage full or refused, the page remembers while it is open", () => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("QuotaExceededError");
  });
  const ref = attempt(PAY, "unclear");
  expect(refFor(ME, PAY)).toBe(ref);
  expect(holdOn(triesOf(ME, PAY), WALLET, Date.now())).toMatchObject({ kind: "wait" });
  vi.restoreAllMocks();
  forgetListed(ME, [ref]); // room again: no old copy is left in memory
  expect(unclearTries(ME)).toEqual([]);
});
