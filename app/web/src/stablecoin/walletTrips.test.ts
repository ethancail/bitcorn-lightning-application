// guards: money, trust
// catches: a payment that may have left being called unsent, on this page or on
// the node, with two tabs and two wallet windows too; "nothing has left yet" said
// of one that may have; a second request taking the place of one still open; and a
// linked wallet replaced without its member being asked about that very one.

import { describe, expect, it, vi } from "vitest";
import { createTrips, type Ask, type Trip } from "./walletTrips";

const ME = `0x${"a1".repeat(20)}` as const;
const NEW = `0x${"b2".repeat(20)}` as const;
const TX = `0x${"77".repeat(32)}` as const;
const REF = `0x${"01".repeat(32)}` as const;
const PAY: Ask = { type: "pay", address: ME, recipient: NEW, amount: "5", tradeRef: REF };
const SEND: Ask = { type: "send", address: ME, recipient: NEW, amount: "5" };

/** `asked`: how often this browser has asked for the payment, in all its tabs. */
function setup({ onChain = null as `0x${string}` | null, linked = null as `0x${string}` | null, asked = 1 } = {}) {
  const shown: Trip[] = [];
  const count = { n: asked };
  const d = {
    ask: vi.fn(), linked: () => linked, challenge: vi.fn(async () => ({ message: "m" })), register: vi.fn(async () => ({})), onLinked: vi.fn(),
    linkError: () => "why", end: vi.fn(async () => {}), find: vi.fn(async () => onChain), show: (t: Trip) => { shown.push(t); }, sleep: async () => {}, asked: () => count.n,
  };
  const trips = createTrips(d);
  return { d, trips, count, states: () => shown.map((t) => t.state), settle: () => new Promise((r) => setTimeout(r, 5)) };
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

const says = {
  cancelled: (t: ReturnType<typeof setup>["trips"]) => t.onAnswer({ type: "cancelled" }, PAY, "r1"),
  failed: (t: ReturnType<typeof setup>["trips"]) => t.onAnswer({ type: "failed", code: "reverted" }, PAY, "r1"),
  closed: (t: ReturnType<typeof setup>["trips"]) => t.onSilence(PAY, false, "r1"),
};
it.each(Object.entries(says))("%s, in the only window it was ever asked in: unsent, in that request's name", async (state, happens) => {
  const { d, trips, states, settle } = setup();
  happens(trips);
  await settle();
  expect([states().at(-1), d.end.mock.calls]).toEqual([state, [[REF, "not_sent", undefined, "r1"]]]);
});

describe("another window has the same payment, or had it", () => {
  it.each(Object.entries(says))("%s here: the chain is looked at first, and what is on it was sent", async (_, happens) => {
    const { d, trips, states, settle } = setup({ asked: 2, onChain: TX });
    happens(trips);
    await settle();
    expect([states(), d.end.mock.calls]).toEqual([["looking", "sent"], [[REF, "sent", TX, undefined]]]);
  });

  it("a window that is closed says nothing for the other one; the wallet's own no does, once the chain could be read", async () => {
    const closed = setup({ asked: 2 });
    says.closed(closed.trips);
    await closed.settle();
    expect([closed.states().at(-1), closed.d.end.mock.calls.length]).toEqual(["unknown", 0]);

    const no = setup({ asked: 2 });
    says.cancelled(no.trips);
    await no.settle();
    expect([no.states(), no.d.end.mock.calls]).toEqual([["looking", "cancelled"], [[REF, "not_sent", undefined, "r1"]]]);

    const blind = setup({ asked: 2 });
    blind.d.find.mockRejectedValue(new Error("down"));
    says.cancelled(blind.trips);
    await blind.settle();
    expect([blind.states().at(-1), blind.d.end.mock.calls.length]).toEqual(["unknown", 0]);
  });

  it("one opened while the chain is being looked at counts too", async () => {
    const { d, trips, count, states, settle } = setup();
    d.find.mockImplementationOnce(async () => { count.n = 2; return null; });
    says.closed(trips);
    await settle();
    expect([states().at(-1), d.end.mock.calls.length]).toEqual(["unknown", 0]);
  });
});

it("asked again about a payment that may have gone, it is 'asking', on its way too, until there is an answer", () => {
  const { trips, states, d } = setup({ asked: 2 });
  trips.start(PAY);
  trips.onAnswer({ type: "unsent" }, PAY, "r1");
  expect(states()).toEqual(["asking"]);
  trips.onAnswer({ type: "sending", userOpHash: TX }, PAY, "r1");
  expect([states().at(-1), d.end.mock.calls.length]).toEqual(["sending", 0]);
});

it("while one request is open a second is not asked, and changes nothing on screen", () => {
  const { d, trips, states } = setup();
  expect(trips.start(PAY)).toBe(true);
  expect(trips.start({ ...PAY, amount: "6" })).toBe(false);
  trips.onAnswer({ type: "busy" }, SEND);
  expect([d.ask.mock.calls.length, states()]).toEqual([1, ["waiting"]]);
  trips.onAnswer({ type: "cancelled" }, PAY, "r1");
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
