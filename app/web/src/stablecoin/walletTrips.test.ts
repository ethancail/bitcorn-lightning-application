// guards: money, trust
// catches: a payment that may have left being called unsent, on this page or on
// the node; a second request taking the place of one still open; and a linked
// wallet replaced without the BitCorn wallet being told there was one.

import { describe, expect, it, vi } from "vitest";
import { createTrips, type Ask, type Trip } from "./walletTrips";

const ME = `0x${"a1".repeat(20)}` as const;
const NEW = `0x${"b2".repeat(20)}` as const;
const TX = `0x${"77".repeat(32)}` as const;
const REF = `0x${"01".repeat(32)}` as const;
const PAY: Ask = { type: "pay", address: ME, recipient: NEW, amount: "5", tradeRef: REF };
const SEND: Ask = { type: "send", address: ME, recipient: NEW, amount: "5" };

function setup({ onChain = null as `0x${string}` | null, linked = null as `0x${string}` | null } = {}) {
  const shown: Trip[] = [];
  const d = {
    ask: vi.fn(), linked: () => linked, challenge: vi.fn(async () => ({ message: "m" })), register: vi.fn(async () => ({})), onLinked: vi.fn(),
    linkError: () => "why", end: vi.fn(async () => {}), find: vi.fn(async () => onChain), show: (t: Trip) => { shown.push(t); }, sleep: async () => {},
  };
  const trips = createTrips(d);
  return { d, trips, states: () => shown.map((t) => t.state), settle: () => new Promise((r) => setTimeout(r, 5)) };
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
    expect(found.d.end.mock.calls).toEqual([[REF, "sent", TX]]);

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
    expect(d.end.mock.calls).toEqual([[REF, "sent", TX]]);
  });

  it("a send, which has no reference, is unknown at once", () => {
    const { d, trips, states } = setup();
    trips.onSilence(SEND, true);
    expect([states(), d.find.mock.calls.length]).toEqual([["unknown"], 0]);
  });
});

it("only the wallet's own word that nothing left makes a payment unsent", () => {
  for (const happens of [
    (t: ReturnType<typeof setup>["trips"]) => t.onAnswer({ type: "cancelled" }, PAY),
    (t: ReturnType<typeof setup>["trips"]) => t.onAnswer({ type: "failed", code: "reverted" }, PAY),
    (t: ReturnType<typeof setup>["trips"]) => t.onSilence(PAY, false),
  ]) {
    const { d, trips } = setup();
    happens(trips);
    expect(d.end.mock.calls).toEqual([[REF, "not_sent", undefined]]);
  }
});

it("while one request is open a second is not asked, and changes nothing on screen", () => {
  const { d, trips, states } = setup();
  expect(trips.start(PAY)).toBe(true);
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
