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
const ROUTER = `0x${"c3".repeat(20)}`;
const PAY: PayAsk = { type: "pay", address: ME, recipient: NEW, amount: "5", tradeRef: REF, nth: 1 };
const SEND: MoveAsk = { type: "send", id: "s1", address: ME, recipient: NEW, amount: "5" };

/** What a browser remembers, in all its tabs. */
const storage = () => {
  const kept = new Map<string, string>();
  return () => ({ getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) }) as unknown as Storage;
};
const browser = () => askedHere(storage());
/** One tab. `asked`: how often this browser had asked for the payment, this tab's request included. */
function setup({ linked = null as `0x${string}` | null, asked = 1, here = browser() } = {}) {
  const shown: Trip[] = [];
  const ask = (): PayAsk => { const nth = here.askAnew(REF, ROUTER); here.named(REF, `r${nth}`); return { ...PAY, nth }; };
  const pay = Array.from({ length: asked }, ask).at(-1) ?? PAY;
  const d = {
    ask: vi.fn(), linked: () => linked, challenge: vi.fn(async () => ({ message: "m" })), register: vi.fn(async () => ({})), onLinked: vi.fn(),
    linkError: () => "why", end: vi.fn(async () => {}), show: (t: Trip) => { shown.push(t); }, here,
  };
  const trips = createTrips(d);
  /** What the page says now. `settled`: the node lists the payment. `read`: its list has been read. */
  const says = (settled?: typeof TX, read = true) => { const t = shown.at(-1)!; return stillTrue(t, { noneSent: here.saysNoneSent(REF), read, newest: here.isNewest(REF, (t.ask as PayAsk).nth!), settled }).state; };
  /** The node's list is whole for long enough by now, and doesn't have it (tradeRef.ts, "over"). The page then does this. The requests that it settles. */
  const listAnswers = () => { here.notListed(REF); return here.noneSent(REF); };
  return { d, trips, here, pay, ask, says, listAnswers, shown, states: () => shown.map((t) => t.state), settle: () => new Promise((r) => setTimeout(r, 5)) };
}

describe("a payment nobody has said the end of", () => {
  it.each([
    ["unsure", undefined, (t: ReturnType<typeof setup>) => t.trips.onAnswer({ type: "unsure", userOpHash: TX }, t.pay)],
    ["a wallet that had this very request before, and has forgotten what came of it", undefined, (t: ReturnType<typeof setup>) => t.trips.onAnswer({ type: "unsure", noMemory: true }, t.pay)],
    ["a busy wallet", undefined, (t: ReturnType<typeof setup>) => t.trips.onAnswer({ type: "busy" }, t.pay)],
    ["silence: the member is asked whether they approved it", true, (t: ReturnType<typeof setup>) => t.trips.onSilence(t.pay, true)],
  ] as const)("%s: unknown, and never unsent, also when the node's list doesn't have it; sent as soon as it does", (_, unheard, happens) => {
    const t = setup();
    happens(t);
    expect([t.says(), t.shown.at(-1)!.unheard]).toEqual(["unknown", unheard]);
    expect([t.listAnswers(), t.says(), t.d.end.mock.calls.length]).toEqual([[], "unknown", 0]);
    expect(t.says(TX)).toBe("sent");
  });

  it("an answer that still comes is what counts, and this browser's other pages can know of it", () => {
    const { d, trips, states, here } = setup();
    trips.onSilence(PAY, true);
    trips.onAnswer({ type: "sent", txHash: TX, userOpHash: TX }, PAY);
    expect(states()).toEqual(["unknown", "sent"]);
    expect([d.end.mock.calls, here.of(REF)!.txHash]).toEqual([[[REF, "sent", TX, undefined]], TX]);
  });

  it("a send, which has no reference, is unknown at once", () => {
    const { trips, states } = setup();
    trips.onSilence(SEND, true);
    expect(states()).toEqual(["unknown"]);
  });
});

// catches: a later "no" taken for an answer about an earlier move, so that its money is sent a second time (review A, 1 and 6)
describe("money moved out, or brought in: only the wallet's answer for that very request ends it", () => {
  const COLLECT: MoveAsk = { type: "collect", id: "c1", address: ME };
  const page = (store: () => Storage) => {
    const moves = movesHere(store);
    const t = setup();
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
    const { trips, start, doubts, state, shown, moves } = page(storage());
    start(SEND);
    trips.onSilence(SEND, true);
    for (const no of [{ type: "cancelled", noMemory: true }, { type: "failed", code: "x", noMemory: true }, { type: "unsure", noMemory: true }] as const) {
      start(SEND);
      trips.onAnswer(no, SEND);
      expect([state(), doubts()]).toEqual(["unknown", ["s1"]]);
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
it.each(["cancelled", "failed", "closed"] as const)("%s, in the only window it was ever asked in: unsent at once", (state) => {
  const t = setup();
  ends[state](t);
  expect([t.says(), t.d.end.mock.calls]).toEqual([state, [[REF, "not_sent", undefined, ["r1"]]]]);
});

// catches: "Nothing was sent" said on the word of a window or of the wallet about one request, while nobody has answered for another one; and said never, or hours late, when somebody has
describe("what the node's list has to answer for", () => {
  it("a window that was closed speaks for its own request, and never for another one that may have sent it, before or after", () => {
    const [before, after] = [setup(), setup()];
    before.trips.onSilence(before.pay, true); // its answer was lost
    ends.closed(before, before.ask());
    ends.cancelled(after, after.ask()); // that no doesn't say what the wallet knows of the first
    ends.closed(after);
    for (const t of [before, after]) expect([t.says(), t.d.end.mock.calls.length]).toEqual(["unknown", 0]);
  });

  it("the wallet's no to a later request: for those before it, when nothing is known of them", () => {
    const t = setup({ asked: 2 });
    ends.cancelled(t);
    expect([t.says(), t.d.end.mock.calls.length]).toEqual(["unknown", 0]);
    expect([t.listAnswers(), t.says()]).toEqual([["r1", "r2"], "cancelled"]);
  });

  it("nothing, when the wallet itself knows what became of every request there was; but the list still does when it has forgotten one, or a newer request was made", () => {
    for (const no of [{ type: "cancelled", upTo: 2, all: true }, { type: "failed", code: "x", upTo: 2, all: true }] as const) {
      const t = setup({ asked: 2 });
      t.trips.onAnswer(no, t.pay);
      expect([t.says(), t.d.end.mock.calls]).toEqual([no.type, [[REF, "not_sent", undefined, ["r1", "r2"]]]]);

      const [forgot, newer] = [setup({ asked: 2 }), setup({ asked: 2 })];
      forgot.trips.onAnswer({ ...no, noMemory: true }, forgot.pay);
      newer.ask();
      newer.trips.onAnswer(no, newer.pay);
      for (const other of [forgot, newer]) expect([other.says(), other.d.end.mock.calls.length]).toEqual(["unknown", 0]);
    }
  });

  it("cancelled or closed, tried again, and the same again: nothing is left for it to answer, so it is unsent at once", () => {
    for (const first of ["cancelled", "closed"] as const) for (const second of ["cancelled", "closed"] as const) {
      const t = setup();
      ends[first](t);
      ends[second](t, t.ask());
      expect(t.says(), `${first}, ${second}`).toBe(second);
    }
  });

  it("it has answered for a payment of yesterday, and the wallet is asked now: its no settles that at once, and a closed window waits for the wallet's no to the first", () => {
    for (const [now, says] of [["cancelled", "cancelled"], ["closed", "unknown"]] as const) {
      const t = setup();
      t.trips.onSilence(t.pay, true);
      expect(t.listAnswers()).toEqual([]); // the wallet hasn't said no to it yet
      ends[now](t, t.ask());
      expect(t.says(), now).toBe(says);
    }
  });
});

describe("another request for the same payment was made, in whatever tab", () => {
  it.each(Object.entries(ends))("%s here, and the node lists it: it was sent", (_, happens) => {
    const t = setup({ asked: 2 });
    happens(t);
    expect([t.says(), t.says(TX), t.d.end.mock.calls.length]).toEqual(["unknown", "sent", 0]);
  });

  it("the older one's no says nothing for a newer one, whose window may only be loading; the newest one's holds for all", () => {
    const here = browser();
    const [a, b] = [setup({ here }), setup({ here })];
    ends.cancelled(a);
    expect([a.listAnswers(), a.says()]).toEqual([[], "unknown"]);
    // Tried again there, and closed: b's can still send it.
    ends.closed(a, a.ask());
    expect([a.listAnswers(), a.says()]).toEqual([[], "unknown"]);
    // The wallet says how far its no holds.
    b.trips.onAnswer({ type: "cancelled", upTo: 3 }, b.pay);
    expect([b.listAnswers(), b.says()]).toEqual([["r1", "r2", "r3"], "cancelled"]);
  });

  it("asked for again after a certain no, from any tab: the no isn't said any more", () => {
    const here = browser();
    const [a, b] = [setup({ here }), setup({ here, asked: 0 })];
    ends.cancelled(a);
    expect(a.says()).toBe("cancelled");
    const again = b.ask();
    expect(a.says()).toBe("unknown");
    ends.closed(b, again);
    b.listAnswers();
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
});

// catches: a payment that went, called unsent by a wallet whose data was cleared, and so paid twice (review D, 1)
it("the no of a wallet that doesn't remember an earlier try speaks for its own request: the payment is unsent only when the earlier ones are known to be over", () => {
  for (const no of [{ type: "cancelled", upTo: 2, noMemory: true }, { type: "failed", code: "x", upTo: 2, noMemory: true }] as const) {
    const doubt = setup({ asked: 2 });
    doubt.trips.onAnswer(no, doubt.pay);
    expect([doubt.listAnswers(), doubt.says(), doubt.shown.at(-1)!.forgotten]).toEqual([[], "unknown", true]);

    const over = setup({ asked: 2 });
    over.here.wasClosed(REF, 1); // the first never reached the wallet
    over.trips.onAnswer(no, over.pay);
    expect([over.says(), over.listAnswers(), over.says()]).toEqual(["unknown", ["r1", "r2"], no.type]);
  }
});

// catches: "Nothing was sent" said of money that went, by a tab that comes back after its browser died and lost the count of its last request (review G, 2)
it("a tab that comes back after a crash: its own request counts, and no doubt ends before the node's list has been read", () => {
  /** Cancelled once, and over. Then asked again; what the browser wrote down of that is lost, and the tab still knows of it. */
  const died = () => { const t = setup(); ends.cancelled(t); return t; };
  const t = died();
  t.trips.onSilence({ ...PAY, nth: 2 }, true);
  expect([t.says(undefined, false), t.says(), t.says(TX)]).toEqual(["unknown", "unknown", "sent"]);
  expect(t.here.askNext(REF, ROUTER, 2)).toEqual({ nth: 3, firstTry: false });
  expect(died().here.askNext(REF, ROUTER, 2)).toEqual({ nth: 3, firstTry: false }); // without the panel's word for it
  // The tab's note is the first request's: only the list can say that there was another.
  const old = died();
  old.trips.onSilence(old.pay, true);
  expect([old.says(undefined, false), old.says()]).toEqual(["unknown", "closed"]);
  expect(old.here.askNext(REF, ROUTER, 1, null)).toEqual({ nth: 2, firstTry: false });
  // The wallet's own no needs no list.
  expect(died().says(undefined, false)).toBe("cancelled");
});

it("one the wallet never got is unsent at once; but not when one was asked for before", () => {
  const says = (asked: number) => { const t = setup({ asked }); t.trips.onSilence(t.pay, false); return t.says(); };
  expect([says(1), says(2)]).toEqual(["closed", "unknown"]);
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
  expect(here.askNext(REF, ROUTER)).toEqual({ nth: 1, firstTry: true });
  expect(here.askNext(REF, ROUTER, 1)).toEqual({ nth: 2, firstTry: false });
  here.isOver(REF, 2);
  here.noneSent(REF);
  // The node says otherwise: this browser died, and forgot a request. That one is counted, and nothing is certain any more.
  expect(here.askNext(REF, ROUTER, 2, true)).toEqual({ nth: 4, firstTry: false });
  expect([here.saysNoneSent(REF), here.clearTo(REF)]).toEqual([false, 0]);
  here.isOver(REF, 4);
  here.noneSent(REF);
  expect(here.askNext(REF, ROUTER, 4)).toEqual({ nth: 5, firstTry: true });
  // This browser's data was cleared: from the node's list, and from a panel that still shows it.
  expect(browser().askNext(REF, ROUTER, undefined, true)).toEqual({ nth: 2, firstTry: false });
  expect(browser().askNext(REF, ROUTER, 1)).toEqual({ nth: 2, firstTry: false });
});
