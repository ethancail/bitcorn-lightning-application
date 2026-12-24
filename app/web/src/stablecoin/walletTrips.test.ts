// guards: money, trust
// catches: a payment that may have left, or that another tab or window can still
// send, being called unsent, on this page or on the node; "nothing has left yet"
// said of one that may have, or that the node lists; a certain no that settles nothing; a second request
// taking the place of one still open; and a linked wallet replaced without its
// member being asked about that very one.

import { describe, expect, it, vi } from "vitest";
import { askedHere } from "./askedHere";
import { createTrips, stillTrue, type Ask, type PayAsk, type Trip } from "./walletTrips";

const ME = `0x${"a1".repeat(20)}` as const;
const NEW = `0x${"b2".repeat(20)}` as const;
const TX = `0x${"77".repeat(32)}` as const;
const REF = `0x${"01".repeat(32)}` as const;
const PAY: PayAsk = { type: "pay", address: ME, recipient: NEW, amount: "5", tradeRef: REF, nth: 1 };
const SEND: Ask = { type: "send", address: ME, recipient: NEW, amount: "5" };

/** What a browser remembers, in all its tabs. */
const browser = () => {
  const kept = new Map<string, string>();
  return askedHere(() => ({ getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) }) as unknown as Storage);
};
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
  return { d, trips, here, pay, ask, says, states: () => shown.map((t) => t.state), settle: () => new Promise((r) => setTimeout(r, 5)) };
}

describe("a payment nobody has said the end of", () => {
  it.each([
    ["unsure", (t: ReturnType<typeof setup>["trips"]) => t.onAnswer({ type: "unsure", userOpHash: TX }, PAY)],
    ["silence", (t: ReturnType<typeof setup>["trips"]) => t.onSilence(PAY, true)],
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
    expect(states()).toEqual(["looking", "sent"]);
    expect(d.end.mock.calls).toEqual([[REF, "sent", TX, undefined]]);
  });

  it("a send, which has no reference, is unknown at once", () => {
    const { d, trips, states } = setup();
    trips.onSilence(SEND, true);
    expect([states(), d.find.mock.calls.length]).toEqual([["unknown"], 0]);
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
