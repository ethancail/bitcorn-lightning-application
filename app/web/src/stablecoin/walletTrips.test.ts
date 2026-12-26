// guards: money, trust
// catches: a payment that may have left, or that another tab or window can still
// send, being called unsent, on this page or on the node; "nothing has left yet"
// said of one that may have, or that the node lists; a move the page's own list says went, asked about; a certain no that settles nothing; a second request
// taking the place of one still open; and a linked wallet replaced without its
// member being asked about that very one.

import { describe, expect, it, vi } from "vitest";
import { askedHere } from "./askedHere";
import { movesHere } from "./moves";
import { createTrips, stillTrue, type Ask, type MoveAsk, type PayAsk, type Trip } from "./walletTrips";

const ME = `0x${"a1".repeat(20)}` as const;
const NEW = `0x${"b2".repeat(20)}` as const;
const TX = `0x${"77".repeat(32)}` as const;
const REF = `0x${"01".repeat(32)}` as const;
const PAY: PayAsk = { type: "pay", address: ME, recipient: NEW, amount: "5", tradeRef: REF, nth: 1 };
const SEND: MoveAsk = { type: "send", id: "s1", address: ME, recipient: NEW, amount: "5" };

/** What a browser remembers, in all its tabs. */
const storage = () => {
  const kept = new Map<string, string>();
  return () => ({ getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) }) as unknown as Storage;
};
const browser = () => askedHere(storage());
/** One tab. `asked`: how often this browser had asked for the payment, this tab's request included. */
function setup({ onChain = null as `0x${string}` | null, linked = null as `0x${string}` | null, asked = 1, here = browser() } = {}) {
  const shown: Trip[] = [];
  const ask = (): PayAsk => { const nth = here.askAnew(REF); here.named(REF, `r${nth}`); return { ...PAY, nth }; };
  const pay = Array.from({ length: asked }, ask).at(-1) ?? PAY;
  const d = {
    ask: vi.fn(), linked: () => linked, challenge: vi.fn(async () => ({ message: "m" })), register: vi.fn(async () => ({})), onLinked: vi.fn(),
    linkError: () => "why", end: vi.fn(async () => {}), find: vi.fn(async (): Promise<`0x${string}` | null | undefined> => onChain), show: (t: Trip) => { shown.push(t); }, sleep: async () => {}, here,
  };
  const trips = createTrips(d);
  /** What the page says now. */
  const says = () => { const t = shown.at(-1)!; return stillTrue(t, { noneSent: here.saysNoneSent(REF), newest: here.isNewest(REF, (t.ask as PayAsk).nth!) }).state; };
  return { d, trips, here, pay, ask, says, shown, states: () => shown.map((t) => t.state), settle: () => new Promise((r) => setTimeout(r, 5)) };
}

describe("a payment nobody has said the end of", () => {
  it.each([
    ["unsure", (t: ReturnType<typeof setup>["trips"]) => t.onAnswer({ type: "unsure", userOpHash: TX }, PAY)],
    ["a busy wallet", (t: ReturnType<typeof setup>["trips"]) => t.onAnswer({ type: "busy" }, PAY)],
  ])("%s: looked for on the chain first, and found it is sent; not found it is unknown, never unsent", async (_, happens) => {
    const found = setup({ onChain: TX });
    happens(found.trips);
    await found.settle();
    expect(found.states()).toEqual(["looking", "sent"]);
    expect(found.d.end.mock.calls).toEqual([[REF, "sent", TX, undefined]]);

    const not = setup();
    happens(not.trips);
    await not.settle();
    expect(not.states()).toEqual(["looking", "unknown"]);
    expect(not.d.find).toHaveBeenCalledTimes(5);
    expect(not.d.end).not.toHaveBeenCalled();
  });

  it("silence: the member is asked at once whether they approved it, and it is looked for meanwhile", async () => {
    const [found, not] = [setup({ onChain: TX }), setup()];
    for (const t of [found, not]) { t.trips.onSilence(PAY, true); await t.settle(); }
    expect([found.states(), not.states()]).toEqual([["unknown", "sent"], ["unknown"]]);
    expect([not.d.find.mock.calls.length, not.d.end.mock.calls.length]).toEqual([5, 0]);
  });

  it("a chain that can't be read says nothing either", async () => {
    const { d, trips, states, settle } = setup();
    d.find.mockRejectedValue(new Error("down"));
    trips.onSilence(PAY, true);
    await settle();
    expect([states().at(-1), d.end.mock.calls.length]).toEqual(["unknown", 0]);
  });

  it("an answer that still comes, while looking, is what counts", async () => {
    const { d, trips, states, settle } = setup();
    trips.onSilence(PAY, true);
    trips.onAnswer({ type: "sent", txHash: TX, userOpHash: TX }, PAY);
    await settle();
    expect(states()).toEqual(["unknown", "sent"]);
    expect(d.end.mock.calls).toEqual([[REF, "sent", TX, undefined]]);
  });

  it("a send, which has no reference, is unknown at once", () => {
    const { d, trips, states } = setup();
    trips.onSilence(SEND, true);
    expect([states(), d.find.mock.calls.length]).toEqual([["unknown"], 0]);
  });
});

// catches: a later "no" taken for an answer about an earlier move, so that its money is sent a second time (review A, 1 and 6)
describe("money moved out, or brought in: only the wallet's answer for that very request ends it", () => {
  const COLLECT: MoveAsk = { type: "collect", id: "c1", address: ME };
  const page = (store: () => Storage, onChain: `0x${string}` | null = null) => {
    const moves = movesHere(store);
    const t = setup({ onChain });
    const trips = createTrips({ ...t.d, moves });
    const start = (ask: MoveAsk) => { const nth = moves.asked(ask as Parameters<typeof moves.asked>[0]); trips.start({ ...ask, nth }, nth === 1); };
    return { t, trips, moves, start, doubts: () => moves.all().filter((m) => m.state === "maybe").map((m) => m.id), state: () => t.states().at(-1), shown: () => t.shown.at(-1)! };
  };

  it.each([SEND, COLLECT])("one in doubt stays so, whatever is said of the next one like it", (ask) => {
    const { trips, start, doubts, moves, state } = page(storage());
    start(ask);
    trips.onAnswer({ type: "sending", userOpHash: TX }, ask);
    trips.onSilence(ask, true);
    for (const [i, end] of (["cancelled", "failed", "sent", "closed"] as const).entries()) {
      const next = { ...ask, id: `next${i}` };
      start(next);
      if (end === "closed") trips.onSilence(next, false);
      else trips.onAnswer(end === "sent" ? { type: end, txHash: TX, userOpHash: TX } : { type: end, code: "x" }, next);
      expect([state(), doubts()]).toEqual([end, [ask.id]]);
    }
    // Asked for with its own id, the wallet says what became of it.
    start(ask);
    expect(state()).toBe("asking");
    trips.onAnswer({ type: "sent", txHash: TX, userOpHash: TX }, ask);
    expect([doubts(), moves.all().find((m) => m.id === ask.id)!.txHash]).toEqual([[], TX]);
  });

  it("a closed window ends one that was asked for once; asked for again, in another tab too, only the wallet's no does", () => {
    const store = storage();
    const [a, b] = [page(store), page(store)];
    a.start(SEND);
    b.start(SEND);
    a.trips.onSilence(SEND, false);
    expect([a.state(), a.doubts()]).toEqual(["unknown", ["s1"]]);
    b.trips.onAnswer({ type: "cancelled" }, SEND);
    expect([b.state(), b.doubts()]).toEqual(["cancelled", []]);
  });

  it("nor does the no of a wallet that doesn't remember the first try; and the page knows then that the wallet can't tell", () => {
    const { t, trips, start, doubts, state, shown, moves } = page(storage());
    start(SEND);
    trips.onSilence(SEND, true);
    for (const no of [{ type: "cancelled", noMemory: true }, { type: "failed", code: "x", noMemory: true }] as const) {
      start(SEND);
      trips.onAnswer(no, SEND);
      expect([state(), doubts(), t.d.find.mock.calls.length]).toEqual(["unknown", ["s1"], 0]);
      expect([shown().forgotten, moves.all()[0].forgotten]).toEqual([true, true]);
    }
  });

  it("the browser's data cleared while the page still asks about it: it is asked as one that was asked before, or the wallet, cleared too, would call it unsent", () => {
    const { moves } = page(storage());
    expect(moves.asked({ ...SEND, id: "s1", nth: 1 } as never)).toBe(2);
    expect([moves.closed("s1"), page(storage()).moves.closed("s1", 2)]).toEqual([false, false]); // cleared once more, with its window open
  });

  it("one that its own list says went is said to have gone, to a page that Back brought from memory too", () => {
    const store = storage();
    const [before, after] = [page(store), page(store)];
    before.start(SEND);
    after.trips.onAnswer({ type: "sent", txHash: TX, userOpHash: TX }, SEND);
    before.trips.onSilence(SEND, true);
    expect(before.shown()).toEqual({ ask: SEND, state: "sent", txHash: TX });
  });

  it("a doubt is never dropped to make room", () => {
    const store = storage();
    const { moves, start } = page(store);
    start(SEND);
    for (let i = 0; i < 700; i++) { moves.asked({ ...SEND, type: "send", id: `m${i}` } as never); moves.sent(`m${i}`, TX); }
    expect([moves.all().length, moves.all()[0].id]).toEqual([501, "s1"]);
  });
});

const ends = {
  cancelled: (t: ReturnType<typeof setup>, ask = t.pay) => t.trips.onAnswer({ type: "cancelled" }, ask),
  failed: (t: ReturnType<typeof setup>, ask = t.pay) => t.trips.onAnswer({ type: "failed", code: "reverted" }, ask),
  closed: (t: ReturnType<typeof setup>, ask = t.pay) => t.trips.onSilence(ask, false),
};
it.each(Object.entries(ends))("%s, in the only window it was ever asked in: unsent", async (state, happens) => {
  const t = setup();
  happens(t);
  await t.settle();
  expect([t.says(), t.d.end.mock.calls]).toEqual([state, [[REF, "not_sent", undefined, ["r1"]]]]);
});

describe("another request for the same payment was made, in whatever tab", () => {
  it.each(Object.entries(ends))("%s here: the chain is looked at, and what is on it was sent", async (_, happens) => {
    const t = setup({ asked: 2, onChain: TX });
    happens(t);
    await t.settle();
    expect([t.says(), t.d.end.mock.calls]).toEqual(["sent", [[REF, "sent", TX, undefined]]]);
  });

  it("the older one's no says nothing for a newer one, whose window may only be loading; the newest one's holds for all", async () => {
    const here = browser();
    const [a, b] = [setup({ here }), setup({ here })];
    ends.cancelled(a);
    await a.settle();
    expect([a.says(), a.d.end.mock.calls.length]).toEqual(["unknown", 0]);
    // Tried again there, and closed: b's can still send it.
    ends.closed(a, a.ask());
    await a.settle();
    expect([a.says(), a.d.end.mock.calls.length]).toEqual(["unknown", 0]);
    // The wallet says how far its no holds.
    b.trips.onAnswer({ type: "cancelled", upTo: 3 }, b.pay);
    await b.settle();
    expect([b.says(), b.d.end.mock.calls]).toEqual(["cancelled", [[REF, "not_sent", undefined, ["r1", "r2", "r3"]]]]);
  });

  it("asked for again after a certain no, from any tab: the no isn't said any more", async () => {
    const here = browser();
    const [a, b] = [setup({ here }), setup({ here, asked: 0 })];
    ends.cancelled(a);
    await a.settle();
    expect(a.says()).toBe("cancelled");
    const again = b.ask();
    expect(a.says()).toBe("unknown");
    ends.closed(b, again);
    await b.settle();
    expect([a.says(), b.says()]).toEqual(["cancelled", "closed"]); // every request is over now
  });

  it("'nothing has left yet' goes as soon as another tab asks", () => {
    const here = browser();
    const a = setup({ here });
    a.trips.start(a.pay, true);
    expect(a.says()).toBe("waiting");
    setup({ here });
    expect(a.says()).toBe("asking");
  });

  it("a certain no for an old payment isn't lost when the search takes longer, or the chain can't be read", async () => {
    for (const answer of [async () => undefined, async () => { throw new Error("down"); }]) {
      const t = setup({ asked: 2 });
      t.d.find.mockImplementation(answer);
      ends.cancelled(t);
      await t.settle();
      expect([t.says(), t.d.end.mock.calls.length]).toEqual(["unknown", 0]);
      // The page goes on looking; and what the wallet said is kept, for a page loaded anew too.
      expect(t.here.noneSent(REF)).toEqual(["r1", "r2"]);
      expect(t.says()).toBe("cancelled");
    }
  });
});

// catches: a payment that went, called unsent by a wallet whose data was cleared, and so paid twice (review D, 1)
it("the no of a wallet that doesn't remember an earlier try speaks for its own request: the payment is unsent only when the earlier ones are known to be over", async () => {
  for (const no of [{ type: "cancelled", upTo: 2, noMemory: true }, { type: "failed", code: "x", upTo: 2, noMemory: true }] as const) {
    const doubt = setup({ asked: 2 });
    doubt.trips.onAnswer(no, doubt.pay);
    await doubt.settle();
    expect([doubt.says(), doubt.shown.at(-1)!.forgotten, doubt.d.end.mock.calls.length]).toEqual(["unknown", true, 0]);

    const over = setup({ asked: 2 });
    over.here.wasClosed(REF, 1); // the first never reached the wallet
    over.trips.onAnswer(no, over.pay);
    await over.settle();
    expect([over.says(), over.d.end.mock.calls]).toEqual([no.type, [[REF, "not_sent", undefined, ["r1", "r2"]]]]);
  }
});

it("one the wallet never got is unsent at once, without a word of looking for it; but not when one was asked for before", async () => {
  const states = async (asked: number) => { const t = setup({ asked }); t.trips.onSilence(t.pay, false, "", false); await t.settle(); return t.states(); };
  expect(await states(1)).toEqual(["closed"]);
  expect((await states(2))[0]).not.toBe("closed");
});

it("asked again about a payment that may have gone, it is 'asking', on its way too, until there is an answer", () => {
  const { trips, states, d } = setup({ asked: 2 });
  trips.start(PAY);
  trips.onAnswer({ type: "unsent" }, PAY);
  expect(states()).toEqual(["asking"]);
  trips.onAnswer({ type: "sending", userOpHash: TX }, PAY);
  expect([states().at(-1), d.end.mock.calls.length]).toEqual(["sending", 0]);
});

it("while one request is open a second is not asked, and changes nothing on screen", () => {
  const { d, trips, states } = setup();
  expect(trips.start(PAY, true)).toBe(true);
  expect(trips.start({ ...PAY, amount: "6" })).toBe(false);
  trips.onAnswer({ type: "busy" }, SEND);
  expect([d.ask.mock.calls.length, states()]).toEqual([1, ["waiting"]]);
  trips.onAnswer({ type: "cancelled" }, PAY);
  expect(trips.start(PAY)).toBe(true);
});

it("the wallet is told which wallet is linked now, when that is another one", async () => {
  for (const [linked, told] of [[ME, { linked: ME }], [NEW, {}], [null, {}]] as const) {
    const { d, trips, settle } = setup({ linked });
    trips.start({ type: "open" });
    trips.onAnswer({ type: "wallet", address: NEW }, { type: "open" });
    await settle();
    expect(d.ask).toHaveBeenLastCalledWith({ type: "link", address: NEW, message: "m", ...told });
    expect(d.register).not.toHaveBeenCalled();
  }
});

it("the node is told which wallet the member was asked about, and when another one is linked by now the page says so and looks again", async () => {
  for (const linked of [ME, null]) {
    const { d, trips, states, settle } = setup({ linked });
    trips.start({ type: "open" });
    trips.onAnswer({ type: "wallet", address: NEW }, { type: "open" });
    await settle();
    d.register.mockRejectedValueOnce(Object.assign(new Error("no"), { code: "linked_changed" }));
    trips.onAnswer({ type: "linked", message: "m", signature: "0x11" }, (d.ask.mock.calls as unknown as [Ask][]).at(-1)![0]);
    await settle();
    expect(d.register).toHaveBeenLastCalledWith("m", "0x11", linked);
    expect([states().at(-1), d.onLinked.mock.calls.length]).toEqual(["failed", 1]);
  }
});

it("asked for again: a first try only when neither this browser nor the node knows of it, or it is certain that none sent it", () => {
  const here = browser();
  expect(here.askNext(REF)).toEqual({ nth: 1, firstTry: true });
  expect(here.askNext(REF, 1)).toEqual({ nth: 2, firstTry: false });
  here.isOver(REF, 2);
  here.noneSent(REF);
  expect(here.askNext(REF, 2, true)).toEqual({ nth: 3, firstTry: false }); // the node says otherwise
  here.isOver(REF, 3);
  here.noneSent(REF);
  expect(here.askNext(REF, 3)).toEqual({ nth: 4, firstTry: true });
  // This browser's data was cleared: from the node's list, and from a panel that still shows it.
  expect(browser().askNext(REF, undefined, true)).toEqual({ nth: 2, firstTry: false });
  expect(browser().askNext(REF, 1)).toEqual({ nth: 2, firstTry: false });
});
