// guards: money, consent-text
// catches: with no internet, a phone sent away to a wallet that can't open, and then told that money which never left may have gone; and that same
// refusal taken for an answer about an EARLIER request for the same money, which may have gone, so that it is called unsent and paid again.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { askedHere } from "../stablecoin/askedHere";
import { movesHere } from "../stablecoin/moves";
import { createTrips, stillTrue, type Ask, type MoveAsk, type PayAsk, type Trip } from "../stablecoin/walletTrips";
import { createWalletClient } from "./client/node-client.ts";

const [ME, SELLER] = [`0x${"a1".repeat(20)}`, `0x${"b2".repeat(20)}`] as const;
const PAY = { type: "pay", address: ME, recipient: SELLER, amount: "5", tradeRef: `0x${"01".repeat(32)}` } as const;
const SEND = { type: "send", id: "s1", address: ME, recipient: SELLER, amount: "5" } as const;

const listening: [string, EventListener][] = [];
beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  const add = window.addEventListener.bind(window);
  vi.spyOn(window, "addEventListener").mockImplementation((type: string, on: unknown) => { listening.push([type, on as EventListener]); add(type, on as EventListener); });
  vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => {});
});
afterEach(() => {
  for (const [type, on] of listening.splice(0)) window.removeEventListener(type, on);
  vi.restoreAllMocks();
});

/** The page on a phone, wired as useBitcornWallet.ts does it. `online`: whether this browser can read the network. No ticket can be had. */
function phone(online: boolean) {
  const net = { online };
  const [here, moves, end] = [askedHere(() => localStorage), movesHere(() => localStorage), vi.fn(async () => {})];
  let shown: Trip | null = null;
  const trips = createTrips({
    ask: (what) => client.ask(what, "tab"), linked: () => ME, challenge: vi.fn(), register: vi.fn(), onLinked: vi.fn(), linkError: () => "", end, here, moves,
    show: (t) => { shown = t; },
  });
  const client = createWalletClient({ walletOrigin: "https://wallet.test", back: "/", ticket: async () => ({ none: "unchecked" }), reachable: async () => net.online, onAnswer: trips.onAnswer, onSilence: trips.onSilence, onNotLeft: trips.onNotLeft });
  return {
    net, end,
    start(ask: Ask): void {
      const nth = ask.type === "pay" ? here.askAnew(ask.tradeRef, null) : moves.asked(ask as MoveAsk & { id: string });
      trips.start({ ...ask, nth } as Ask, nth === 1);
    },
    left: () => vi.mocked(HTMLFormElement.prototype.submit).mock.calls.length > 0,
    says: () => (shown!.ask.type === "pay" ? stillTrue(shown!, { noneSent: here.saysNoneSent(PAY.tradeRef), read: true, newest: here.isNewest(PAY.tradeRef, (shown!.ask as PayAsk).nth!) }) : shown!),
  };
}

it.each([PAY, SEND])("a first $type with no internet: the page stays, and says that nothing was sent; with only the ticket missing it goes to the wallet as ever", async (ask) => {
  const off = phone(false);
  off.start(ask);
  await vi.waitFor(() => expect(off.says()).toMatchObject({ state: "closed", code: "offline" }));
  expect([off.left(), sessionStorage.length]).toEqual([false, 0]);
  localStorage.clear();
  const on = phone(true);
  on.start(ask);
  await vi.waitFor(() => expect(on.left()).toBe(true));
  expect(on.says().state).toBe("waiting");
});

it.each([PAY, SEND])("a $type that may have gone, asked about again with no internet, is never called unsent", async (ask) => {
  const { net, start, left, says, end } = phone(true);
  start(ask);
  await vi.waitFor(() => expect(left()).toBe(true));
  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })); // back from the wallet, with no answer
  expect(says().state).toBe("unknown");
  net.online = false;
  start(ask);
  expect(says().state).toBe("asking");
  await vi.waitFor(() => expect(says()).toMatchObject({ state: "unknown", code: "offline" }));
  expect(end).not.toHaveBeenCalled(); // nor is the node told so
  if (ask.type === "send") expect(movesHere(() => localStorage).all()).toMatchObject([{ id: "s1", state: "maybe" }]);
});
