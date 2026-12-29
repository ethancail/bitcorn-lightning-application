// guards: money, integrity, consent-text
// catches: the wallet opened again for a payment that went but isn't in the list
// yet, also on the member's word; a warning left over from a try after its retry
// went; two payments sharing a reference, or a second try getting a new one; a try
// that surely didn't go wiping out an earlier one that may have; and a node that is
// behind taken for one that has caught up, or the other way round; a payment
// from a wallet that isn't linked now, or one the node's list lacks for good, taken
// for one that didn't go; the member asked when only a read failed, or when only the
// page's own approval was sent since; a corrected note paid a second time; one of
// two equal invoices taken for the other; one that MetaMask's relayer still sends
// paid again, because the wallet itself had sent nothing; and a bill tried before the fee went on
// top, or before the fee changed, paid again because its amount is another one now.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SettlementRow, SyncCursorResponse } from "./client";
import {
  canSayNo, checkEarlier, type EarlierReads, forgetListed, holdOn, lastLook, ownSent, refFor, saidAnother, saidNo, saidYes,
  stoppedWaiting, triesOf, tryAsked, tryEnded, tryToLookFor, unclearTries, type TryEnd,
} from "./unclearTries";

const ME = "02" + "a".repeat(64);
const PAY = { recipient: "0x" + "Ab".repeat(20), amountUnits: 100_000_000n, note: "Invoice 1042" };
const MIN = 60_000;
const WALLET = "0x" + "11".repeat(20);

/** The wallet is asked; `end` undefined: the page never hears how it ended. */
function attempt(p = PAY, end?: TryEnd, alone = true) {
  const ref = refFor(ME, p);
  const id = tryAsked(ME, ref, p, WALLET, 5, undefined, alone);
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
  numberOf: async () => null,
  sleep: async () => {},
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
  for (const other of [{ ...PAY, amountUnits: 1n }, { ...PAY, recipient: "0x" + "c".repeat(40) }]) {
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
  expect(hold(Date.now() - 4 * MIN)).toMatchObject({ kind: "node_behind" }); // no time is promised
  for (const other of [{ ...PAY, amountUnits: 1n }, { ...PAY, recipient: "0x" + "c".repeat(40) }]) {
    expect(hold(Date.now(), other)).toBeNull();
  }
  later(60 * MIN);
  expect(hold(Date.now() - 30_000)).toBeNull();
  // Time alone proves nothing: the node stopped, never looked, or isn't known.
  for (const look of [ended + MIN, lastLook(cursor({ staleness_label: "never_synced", staleness_seconds: 0 }), Date.now())]) {
    expect(hold(look)).toMatchObject({ kind: "node_behind" });
  }
  expect(hold(null)).toMatchObject({ kind: "unread" });
});

// Catches a request still open in the wallet cleared by the clock after a reload.
it("a try the wallet never answered is cleared by the member's word only, not by time", async () => {
  attempt(PAY, "unclear");
  const ref = attempt(); // no answer
  later(30 * MIN);
  expect(await checkEarlier(ME, PAY, WALLET, triesOf(ME, PAY), node([]))).toMatchObject({ kind: "ask" });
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
  expect(await check(behind)).toMatchObject({ kind: "node_behind" });

  // The way out when the node stays behind: by now a node that works would have it.
  later(7 * MIN);
  expect(await check(behind)).toMatchObject({ kind: "node_behind" });
  saidNo(ME, ref);
  expect(tryToLookFor(unclearTries(ME), PAY)).toBeUndefined();
  expect(unclearTries(ME)).toHaveLength(1); // still counts for the page's words
  expect(await check(behind)).toBeNull();
  expect(await check(node([ref]))).toMatchObject({ kind: "went" }); // the member was wrong
});

// Catches a second payment asked for after the list on the page found the first.
it("an earlier try found in the list during a run stops it, also when its entry is already gone", async () => {
  const first = attempt(PAY, "unclear");
  const kept = triesOf(ME, PAY);
  forgetListed(ME, [first]); // the list's own refresh
  expect(await checkEarlier(ME, PAY, WALLET, kept, node([first]))).toMatchObject({ kind: "went" });
  expect(await checkEarlier(ME, PAY, WALLET, kept, down)).toMatchObject({ kind: "unread" });
  // The list lacks it: the member said "it's there" in another tab, or paid from there.
  expect(await checkEarlier(ME, PAY, WALLET, kept, node([]))).toMatchObject({ kind: "unread" });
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
  for (const [why, kind, reads, over] of [
    ["it says it is current, and read only a part", "node_behind", blocks(40 * MIN)],
    ["the page's Base node stands still too", "node_behind", blocks(40 * MIN, 40 * MIN)],
    ["the node's clock is slow", "node_behind", blocks(40 * MIN), { last_synced_at: Date.now() - 39 * MIN }],
    ["the block's time can't be read", "unread", { block: (b) => (b === undefined ? blocks(0).block() : Promise.reject(new Error("down"))) }],
    ["the block is from the future", "unread", blocks(-10 * MIN)],
  ] as [string, string, Partial<EarlierReads>, object?][]) {
    expect(await check(reads, over), why).toMatchObject({ kind });
  }
});

// Catches a payment that is past the first page taken for one that didn't go.
it("a payment further down the list is found, and a list that can't be read whole proves nothing", async () => {
  const first = attempt(PAY, "unclear");
  later(30 * MIN);
  const others = Array.from({ length: 7 }, (_, i) => `0x${i}`);
  const check = (n: EarlierReads) => checkEarlier(ME, PAY, WALLET, triesOf(ME, PAY), n);
  expect(await check(node(others, {}, 3))).toBeNull();
  expect(await check(node(Array(40).fill("0x"), {}, 2))).toMatchObject({ kind: "unread" }); // too long to read
  expect(await check(node(others, {}, 1))).toMatchObject({ kind: "unread" }); // one block fills a page
  expect(await check(node([...others, first], {}, 3))).toMatchObject({ kind: "went" });
});

// Catches a second payment after another wallet was linked: its list never has the first.
it("a try from a wallet that isn't linked now is held until the member says no, or links it again", async () => {
  attempt(PAY, "unclear");
  const [{ ref }] = unclearTries(ME);
  later(30 * MIN);
  const check = (wallet: string) => checkEarlier(ME, PAY, wallet, triesOf(ME, PAY), node([]));
  const NEW = "0x" + "22".repeat(20);
  expect(await check(NEW)).toMatchObject({ kind: "other_wallet" });
  expect(await check(WALLET.toUpperCase().replace("0X", "0x"))).toBeNull();
  // One kept without its wallet: nobody knows whose list to look in.
  const [key] = Object.keys(localStorage);
  const kept = localStorage.getItem(key)!;
  localStorage.setItem(key, kept.replace(`"from":"${WALLET}",`, ""));
  expect(await check(WALLET)).toMatchObject({ kind: "ask" });
  for (const before of [localStorage.getItem(key)!, kept]) {
    localStorage.setItem(key, before);
    saidNo(ME, ref);
    expect(await check(NEW)).toBeNull();
  }
  // Paid to the wallet that is linked now: its list has the payment, as received.
  const received = { trade_ref: ref, direction: "received", discovered_at: 0 } as SettlementRow;
  const list = { ...node([]), page: async () => ({ settlements: [received], next_before_block: null }) };
  expect(await checkEarlier(ME, PAY, NEW, triesOf(ME, PAY), list)).toMatchObject({ kind: "went" });
});

// Catches a second payment when the node's list lacks the first for good.
it("a payment that isn't in the list is sent again only when the wallet has sent nothing since, or on the member's word", async () => {
  const ref = attempt(PAY, "unclear");
  later(30 * MIN);
  const check = (payer: EarlierReads["payer"]) => checkEarlier(ME, PAY, WALLET, triesOf(ME, PAY), { ...node([]), payer });
  expect(await check(async () => ({ count: 5, hasCode: false }))).toBeNull();
  const moved: EarlierReads["payer"] = async () => ({ count: 6, hasCode: false });
  const upgraded: EarlierReads["payer"] = async () => ({ count: 5, hasCode: true }); // somebody else can send for it
  for (const payer of [moved, upgraded]) expect(await check(payer)).toMatchObject({ kind: "ask" });
  saidNo(ME, ref);
  expect(await check(moved)).toBeNull();
});

// Catches the member asked, or the payment sent, because one of Base's servers lacked the newest block.
it("a count that can't be read is read again, and proves nothing either way when it never can", async () => {
  attempt(PAY, "unclear");
  later(30 * MIN);
  const check = (failures: number, count: number) => {
    const payer = async () => {
      if (failures-- > 0) throw new Error("block not found");
      return { count, hasCode: false };
    };
    return checkEarlier(ME, PAY, WALLET, triesOf(ME, PAY), { ...node([]), payer });
  };
  expect(await check(2, 5)).toBeNull();
  expect(await check(2, 6)).toMatchObject({ kind: "ask" });
  expect(await check(Infinity, 5)).toMatchObject({ kind: "unread" });
});

// Catches the member asked about a payment because of the page's own approval, and one that went taken for that approval.
it("what this page itself sent since is known not to be the payment; anything else may be it", async () => {
  const [approval, payment, strange] = ["0xa1", "0xa2", "0xa3"] as const;
  const ref = attempt(PAY, "unclear"); // the wallet had sent 5: numbers 0 to 4
  ownSent(ME, WALLET, approval);
  ownSent(ME, WALLET, payment, refFor(ME, { ...PAY, amountUnits: 1n }));
  later(30 * MIN);
  const check = (count: number, numbers: Record<string, number | null | Error>, p = PAY) =>
    checkEarlier(ME, p, WALLET, triesOf(ME, p), {
      ...node([]),
      payer: async () => ({ count, hasCode: false }),
      numberOf: async (hash) => {
        const n = numbers[hash] ?? null;
        if (n instanceof Error) throw n;
        return n;
      },
    });
  expect(await check(7, { [approval]: 5, [payment]: 6 })).toBeNull();
  expect(await check(6, { [approval]: 5, [payment]: null })).toBeNull(); // that one isn't on the chain yet
  // This payment took number 5, and the approval came after it.
  expect(await check(7, { [approval]: 6, [payment]: 7 })).toMatchObject({ kind: "ask" });
  expect(await check(8, { [approval]: 5, [payment]: 6, [strange]: 7 })).toMatchObject({ kind: "ask" });
  expect(await check(7, { [approval]: new Error("down"), [payment]: 6 })).toMatchObject({ kind: "unread" });
  // A retry of this same payment that went is no reason to send it once more.
  ownSent(ME, WALLET, strange, ref);
  expect(await check(6, { [strange]: 5 })).toMatchObject({ kind: "ask" });
  // Read just after its own approval, from a server that was behind: 5, and it had sent 6.
  const next = { ...PAY, amountUnits: 3n };
  tryEnded(ME, tryAsked(ME, refFor(ME, next), next, WALLET, 5, approval, true), "unclear");
  later(30 * MIN);
  expect(await check(6, { [approval]: 5 }, next)).toBeNull();
  expect(await check(7, { [approval]: 5 }, next)).toMatchObject({ kind: "ask" });
});

// Catches a second payment for one that MetaMask's relayer had and sent later: that isn't a transaction of the wallet's own, and doesn't count there.
it("the wallet's count clears only a payment that the wallet can only have sent itself; one that a relayer may have, or that doesn't say, is asked about", async () => {
  const check = () => checkEarlier(ME, PAY, WALLET, triesOf(ME, PAY), node([]));
  attempt(PAY, "unclear", false);
  later(7 * MIN);
  expect(await check()).toMatchObject({ kind: "ask" });
  saidYes(ME, triesOf(ME, PAY)[0].ref);
  attempt(PAY, "unclear");
  later(7 * MIN);
  expect(await check()).toBeNull(); // a wallet that can't take its fee in USDC
  const [key] = Object.keys(localStorage).filter((k) => k.includes("unclear"));
  localStorage.setItem(key, JSON.stringify(JSON.parse(localStorage.getItem(key)!).map(({ alone: _, ...t }: { alone?: true }) => t))); // as 1.18.55 wrote it
  expect(await check()).toMatchObject({ kind: "ask" });
});

// Catches a second payment by somebody who only corrects a letter in the note.
it("the same amount to the same address is held whatever the note, unless the member says it is another payment", async () => {
  const seven = { ...PAY, note: "Invoice 7" };
  const eight = { ...PAY, note: "Invoice 8" };
  const ref = attempt(seven, "unclear");
  const check = (p: typeof PAY, n = node([])) => checkEarlier(ME, p, WALLET, triesOf(ME, p), n);
  for (const p of [eight, { ...PAY, note: "" }]) expect(await check(p)).toMatchObject({ kind: "wait" });
  saidAnother(ME, ref, { ...eight, note: " Invoice 8" });
  expect(await check(eight)).toBeNull();
  expect(await check(seven)).toMatchObject({ kind: "wait" });
  // The other one ends unclear too: neither holds the other, each holds itself.
  attempt(eight, "unclear");
  later(MIN);
  expect(await check(seven)).toMatchObject({ on: { note: "Invoice 7" } });
  expect(await check(eight)).toMatchObject({ on: { note: "Invoice 8" } });
});

// Catches one of two equal invoices paid twice, or said to be paid, because of what is known of the other.
it("what is known of one invoice says nothing of another of the same amount to the same address", async () => {
  const [seven, eight, nine] = ["Invoice 7", "Invoice 8", "Invoice 9"].map((note) => ({ ...PAY, note }));
  const seventh = attempt(seven, "unclear");
  later(30 * MIN);
  const eighth = attempt(eight, "unclear");
  later(30 * MIN);
  const [key] = Object.keys(localStorage);
  const both = localStorage.getItem(key)!;
  for (const about of [() => forgetListed(ME, [eighth]), () => saidYes(ME, eighth), () => saidNo(ME, eighth)]) {
    localStorage.setItem(key, both);
    about();
    expect(unclearTries(ME).filter((t) => !t.put_away_at).map((t) => t.ref)).toEqual([seventh]);
  }
  // Invoice 8 didn't go, and is put away. Invoice 9 is another payment. Then Invoice 8 again, and that one may have gone.
  const ninth = attempt(nine, "unclear");
  saidAnother(ME, ninth, eight);
  attempt(eight, "unclear");
  later(MIN);
  expect(await checkEarlier(ME, eight, WALLET, triesOf(ME, eight), node([]))).toMatchObject({ kind: "wait", on: { note: "Invoice 8" } });
});

// Catches a $25 bill that may have gone as 25.00, before the fee went on top, paid once more as 25.07; and the same when only the fee has changed.
it("the same bill is held when its total is another one now, under a reference of its own; another amount isn't", async () => {
  const [before, after] = [25_000_000n, 25_070_000n].map((amountUnits) => ({ ...PAY, amountUnits, note: "" }));
  const first = attempt(before, "unclear", false);
  const check = (p: typeof PAY, n = node([])) => checkEarlier(ME, p, WALLET, triesOf(ME, p), n);
  later(30 * MIN);
  expect(await check(after)).toMatchObject({ kind: "ask", on: { ref: first } });
  expect(refFor(ME, after)).not.toBe(first); // the node keeps one amount for a reference
  expect(await check({ ...after, amountUnits: 25_600_000n })).toBeNull();
  // MetaMask says that it has another request open: that may be the one from before.
  attempt(after, "not_taken", false);
  expect(triesOf(ME, after).map((t) => [t.ref, t.ended_at])).toEqual([[first, undefined]]);
  expect(await check(after, node([first]))).toEqual({ kind: "went", otherNote: false, otherUnits: "25000000" });
});

// Catches the first of two bills let go because the member said of the second, a little larger and without a note too, that it is another one.
it("another payment, told apart by its amount alone, is let go and holds neither the first nor itself for the other", async () => {
  const [first, second] = [100_260_000n, 100_760_000n].map((amountUnits) => ({ ...PAY, amountUnits, note: "" }));
  const ref = attempt(first, "unclear");
  const held = (p: typeof PAY) => holdOn(triesOf(ME, p), WALLET, Date.now())?.on.units;
  expect(held(second)).toBe("100260000");
  saidAnother(ME, ref, second);
  expect([held(second), held(first)]).toEqual([undefined, "100260000"]);
  attempt(second, "unclear");
  later(MIN);
  expect([held(second), held(first)]).toEqual(["100760000", "100260000"]);
});

// Catches a payment held for good because the only way out was a "no" that wasn't true.
it("the member's yes ends that payment's tries and no others", () => {
  const ref = attempt(PAY, "unclear");
  attempt({ ...PAY, amountUnits: 1n }, "unclear");
  saidYes(ME, ref);
  expect(unclearTries(ME).map((t) => t.units)).toEqual(["1"]);
});

// Catches a payment held for a day because the clock was a day fast when it was tried.
it("a try from the future ended by now at the latest: it waits from now, once", async () => {
  attempt(PAY, "unclear");
  later(-24 * 60 * MIN);
  const check = () => checkEarlier(ME, PAY, WALLET, triesOf(ME, PAY), node([]));
  expect(await check()).toMatchObject({ kind: "wait" });
  later(7 * MIN);
  expect(await check()).toBeNull();
});

// Catches a warning about a request the wallet never took, and an earlier one cleared while it waits there.
it("a request the wallet didn't take leaves no entry, and an earlier one may be what is waiting", () => {
  attempt(PAY, "not_taken");
  expect(unclearTries(ME)).toEqual([]);
  attempt(PAY, "unclear");
  attempt({ ...PAY, note: "Invoice 1024" }, "not_taken"); // the note corrected since
  expect(unclearTries(ME)).toHaveLength(1);
  expect(holdOn(triesOf(ME, PAY), WALLET, Date.now())).toMatchObject({ kind: "ask" });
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
