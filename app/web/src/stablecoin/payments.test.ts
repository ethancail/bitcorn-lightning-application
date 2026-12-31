// guards: money, trust, logic
// catches: a look-alike address that paid the member offered as someone they paid;
// the total with the fee given for what the other person got, which is what is typed the next time;
// "1,85" sent as 185; a new member shown the wrong next step; money from MetaMask
// whose transaction nobody knows standing above every newer payment for good; a
// payment in neither of the node's two lists for a moment, and its money shown as there;
// a bill that was paid already not told of, or another one taken for it;
// a payment that the network dropped counted as paid; reading back that stops too early, or never,
// or calls a part of the list all of it; and a gap in the list on the page that nobody is told of.

import { describe, expect, it } from "vitest";
import type { AskedPayment, SettlementRow } from "./client";
import { parseUsdcAmount, withoutThousandsCommas } from "./contract";
import { byPlace, droppedBill, nextStartStep, paidPeople, readOn, refreshed, sameBillPaidAt, untilCounted, withNewest } from "./payments";
import { refsIn } from "./unclearTries";

const SELLER = "0x" + "c2".repeat(20);
const STRANGER = "0x" + "d3".repeat(20);
const ME = "0x" + "a1".repeat(20);

function row(direction: "sent" | "received", other: string, block: number, units: string, fee = "0"): SettlementRow {
  return {
    block_number: block, tx_hash: "0x" + String(block).padStart(64, "0"), log_index: 0,
    sender_address: direction === "sent" ? ME : other,
    recipient_address: direction === "sent" ? other : ME,
    amount_units_raw: units, fee_units_raw: fee, amount_human: "", fee_human: "",
    trade_ref: "", settled_at: 0, discovered_at: 0, direction,
  };
}

describe("people this wallet has paid", () => {
  it("permits: someone paid twice, with the latest amount, whatever the rows' order", () => {
    const rows = [row("sent", SELLER, 5, "100"), row("sent", SELLER.toUpperCase().replace("0X", "0x"), 9, "1854740000", "4636850")];
    expect(paidPeople(rows)).toEqual([{ address: SELLER, times: 2, lastUnits: 1_854_740_000n, lastGot: 1_850_103_150n, lastBlock: 9 }]);
  });

  it("refuses: one that the network no longer has, until it is there again", () => {
    const dropped = { ...row("sent", SELLER, 9, "7000000"), missing_since: 5 };
    expect(paidPeople([dropped])).toEqual([]);
    expect(paidPeople([dropped, row("sent", SELLER, 5, "100")])).toMatchObject([{ times: 1, lastUnits: 100n }]);
    expect(refsIn([dropped])).toEqual([]);
    expect(paidPeople([{ ...dropped, missing_since: null }])).toMatchObject([{ times: 1 }]);
  });

  it("refuses: someone who only paid the member", () => {
    expect(paidPeople([row("received", STRANGER, 7, "1")])).toEqual([]);
  });
});

describe("reading back three days, for the warnings", () => {
  const HOUR = 3_600_000, NOW = 1_000 * HOUR;
  /** One payment an hour, the newest at block `newest`; `most` at a time. */
  const node = (newest: number, most = 5) => {
    const page = (below?: SettlementRow) => {
      const from = below ? below.block_number - 1 : newest;
      const settlements = Array.from({ length: Math.min(most, from) }, (_, i) => ({ ...row("sent", SELLER, from - i, "5000000"), block_made_at: NOW - (newest - from + i) * HOUR }));
      return { settlements, next_before_block: from > most ? from - most + 1 : null };
    };
    return { first: page(), page: async (below: SettlementRow) => page(below) };
  };
  it("goes on past the newest ones until three days back, and says that this isn't all", async () => {
    const { first, page } = node(1_000, 10);
    const got = await readOn(first, page, () => NOW);
    expect([got.rows.length, got.whole]).toEqual([80, false]);
  });
  it("is all of it only when the node has no more", async () => {
    const { first, page } = node(12);
    expect(await readOn(first, page, () => NOW)).toMatchObject({ rows: { length: 12 }, whole: true });
  });
  it("has an end: a list that a stranger fills, a node that takes long, one that stops answering, and one that gives the same again", async () => {
    const { first, page } = node(100_000, 1);
    const asked = async (read: typeof page, now = () => NOW) => {
      let n = 0;
      const got = await readOn(first, (below) => (n++, read(below)), now);
      expect(got.whole).toBe(false);
      return [n, got.rows.length];
    };
    expect(await asked(page)).toEqual([10, 11]);
    let clock = NOW;
    expect(await asked((below) => { clock += 11_000; return page(below); }, () => clock)).toEqual([2, 3]);
    expect(await asked(async () => { throw new Error("no answer"); })).toEqual([1, 1]);
    expect(await asked(async () => first)).toEqual([1, 1]);
  });
});

describe("the list on the page, read again", () => {
  const rows = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => row("sent", SELLER, from - i, "5000000"));
  const blocks = (list: { rows: SettlementRow[] }) => list.rows.map((r) => r.block_number);
  it("keeps what was got before under the newest ones, but not over a gap", () => {
    const was = { rows: rows(20, 11), more: true };
    expect(withNewest(was, { settlements: rows(23, 19), next_before_block: 19 })).toEqual({ rows: rows(23, 11), more: true });
    expect(withNewest({ rows: rows(5, 1), more: false }, { settlements: rows(6, 2), next_before_block: 2 })).toEqual({ rows: rows(6, 1), more: false });
    expect(withNewest(was, { settlements: rows(40, 36), next_before_block: 36 })).toEqual({ rows: rows(40, 36), more: true });
  });
  it("an older one is as the node has it now: marked, or gone because it came back as another; dust, and what wasn't read again, stays", () => {
    const list = [...rows(9, 6), row("received", STRANGER, 5, "1"), ...rows(4, 1)];
    const now = [{ ...rows(8, 8)[0], missing_since: 5 }, ...rows(6, 6), ...rows(3, 3)];
    const got = refreshed(list, now);
    expect(blocks({ rows: got })).toEqual([9, 8, 6, 5, 3, 2, 1]);
    expect(got[1].missing_since).toBe(5);
  });
});

describe("an amount typed with commas", () => {
  it.each([["1,850.00", 1_850_000_000n], ["1,234,567.5", 1_234_567_500_000n], ["1850", 1_850_000_000n]])(
    "permits: %s", (typed, units) => expect(parseUsdcAmount(withoutThousandsCommas(typed))).toBe(units),
  );
  it.each(["1,85", "1850,00", "1,8500", "1.850,00"])("refuses: %s", (typed) => {
    expect(parseUsdcAmount(withoutThousandsCommas(typed))).toBeNull();
  });
});

describe("what a new member does next", () => {
  const base = { hasWallet: true, payments: 0, balanceUnits: 0n, awaitingFirstSync: false };
  it.each([
    ["no wallet yet", { hasWallet: false, balanceUnits: null }, "link"],
    ["a wallet with nothing in it", {}, "add"],
    ["just linked, balance not read yet", { balanceUnits: null, awaitingFirstSync: true }, "add"],
    ["USDC but no payments", { balanceUnits: 1n }, null],
    ["payments but nothing left", { payments: 3 }, null],
    ["a balance that can't be read", { balanceUnits: null }, null],
    ["payments not loaded", { payments: null }, null],
  ] as const)("%s", (_name, over, step) => {
    expect(nextStartStep({ ...base, ...over })).toBe(step);
  });
});

it("what has no block goes by its date; and by none while no date is known, or when only older payments could tell", () => {
  const [a, b, c] = [{ block: 30, at: 300 }, { block: 20, at: 200 }, { block: 10, at: undefined }];
  const place = (at: number, more = false) => byPlace([b, { block: null, at }, c, a], more).map((x) => x.block);
  expect([place(400), place(250), place(100)]).toEqual([[null, 30, 20, 10], [30, null, 20, 10], [30, 20, 10, null]]);
  expect(place(100, true)).toEqual([30, 20, 10]);
  expect(byPlace([c, { block: null, at: 5 }]).map((x) => x.block)).toEqual([null, 10]);
});

it("a payment that went stays until it is among the counted ones; one that is in doubt, or another wallet's, goes as the node says", () => {
  const asked = (trade_ref: string, over: object = {}) => ({ trade_ref, wallet_address: ME, state: "sent", tx_hash: "0x1", ...over }) as unknown as AskedPayment;
  const was = [asked("went"), asked("doubt", { state: "maybe", tx_hash: null }), asked("other", { wallet_address: STRANGER })];
  const refs = (all: AskedPayment[]) => all.map((p) => p.trade_ref);
  expect(refs(untilCounted(was, [], ME))).toEqual(["went"]);
  expect(refs(untilCounted(was, [asked("went", { state: "maybe" }), asked("new")], ME))).toEqual(["went", "new"]);
  expect(untilCounted(was, [asked("went", { state: "maybe" })], ME)[0].state).toBe("maybe");
  expect(untilCounted(was, [], null)).toEqual([]);
  // Counted once, and pushed off the newest page of the counted ones since (review D, 3); unless the node itself lists it again.
  expect(refs(untilCounted(was, [], ME, new Set(["went"])))).toEqual([]);
  expect(refs(untilCounted(was, [asked("went")], ME, new Set(["went"])))).toEqual(["went"]);
});

describe("the same bill, paid in the last three days", () => {
  const HOUR = 3_600_000, NOW = 1_000 * HOUR;
  // 850.00 for them, sent when the fee was 0.25% and when it was 0.5%.
  const old = row("sent", SELLER, 1, "852140000", "2130350"), now = row("sent", SELLER, 2, "854280000", "4271400");
  const paidAt = (rows: SettlementRow[], hoursAgo: number | undefined, gets = 850_000_000n, to = SELLER.toUpperCase().replace("0X", "0x")) =>
    sameBillPaidAt(rows, to, gets, (b) => (hoursAgo === undefined ? undefined : NOW - hoursAgo * HOUR + b), NOW);

  it("is found, the latest one, whatever the fee was", () => expect(paidAt([old, now], 71)).toBe(NOW - 71 * HOUR + 2));
  it.each<[string, number | null]>([
    ["a cent more", paidAt([old], 1, 850_010_000n)],
    ["the network no longer has it", paidAt([{ ...old, missing_since: 5 }], 1)],
    ["to somebody else", paidAt([old], 1, undefined, STRANGER)],
    ["they paid the member", paidAt([row("received", SELLER, 1, "852140000", "2130350")], 1, undefined, ME)],
    ["more than three days ago", paidAt([old], 73)],
    ["at a time nobody knows yet", paidAt([old], undefined)],
  ])("isn't: %s", (_, at) => expect(at).toBeNull());

  // Catches a bill paid a second time unwarned while its dropped payment can still come back.
  it("is told of when the network dropped its payment, for three days", () => {
    const told = (r: SettlementRow, gets = 850_000_000n) => droppedBill([r], SELLER, gets, NOW)?.trade_ref;
    const dropped = { ...old, missing_since: NOW - HOUR };
    expect(told(dropped)).toBe(old.trade_ref);
    for (const none of [told(old), told({ ...old, missing_since: NOW - 73 * HOUR }), told(dropped, 850_010_000n)]) expect(none).toBeUndefined();
  });
});
