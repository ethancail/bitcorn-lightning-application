// guards: money, consent-text
// catches: a page that the browser brings back from memory still saying that nothing has left, about a payment whose answer another page has had;
// and the same silence told twice.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWalletClient, type Ask } from "./client/node-client.ts";

const WALLET = "https://wallet.test";
const PAY: Ask = { type: "pay", address: `0x${"a1".repeat(20)}`, recipient: `0x${"b2".repeat(20)}`, amount: "5", tradeRef: `0x${"01".repeat(32)}` };
const listening: [string, EventListener][] = [];
beforeEach(() => {
  sessionStorage.clear();
  const add = window.addEventListener.bind(window);
  vi.spyOn(window, "addEventListener").mockImplementation((type: string, on: unknown) => { listening.push([type, on as EventListener]); add(type, on as EventListener); });
  vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => {});
});
afterEach(() => {
  for (const [type, on] of listening.splice(0)) window.removeEventListener(type, on);
  vi.restoreAllMocks();
});
const page = () => {
  const o = { walletOrigin: WALLET, back: "/", onAnswer: vi.fn(), onSilence: vi.fn() };
  return { ...o, client: createWalletClient(o) };
};
const broughtBack = (persisted = true) => window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }));
const left = () => vi.waitFor(() => expect(HTMLFormElement.prototype.submit).toHaveBeenCalled());

it.each([["still seeing its own copy of the note", false], ["with the note gone", true]])("brought back %s: it says once that it hasn't heard, and can ask again", async (_, gone) => {
  const { client, onSilence, onAnswer } = page();
  client.ask(PAY, "tab");
  await left();
  if (gone) sessionStorage.clear();
  broughtBack(false);
  expect(onSilence).not.toHaveBeenCalled();
  broughtBack();
  broughtBack();
  expect(onSilence.mock.calls).toEqual([[PAY, true, expect.any(String)]]);
  client.ask(PAY, "tab");
  expect(onAnswer).not.toHaveBeenCalled(); // not "busy"
});

it("brought back with the wallet's window still open: what the window said before doesn't count any more, and its answer still does", async () => {
  const w = { closed: false, postMessage: vi.fn(), focus: vi.fn() };
  vi.spyOn(window, "open").mockReturnValue(w as unknown as Window);
  const { client, onSilence, onAnswer } = page();
  client.ask(PAY, "window");
  const { id } = JSON.parse(sessionStorage.getItem("bitcorn-wallet-asked")!) as { id: string };
  const says = (what: object) => window.dispatchEvent(new MessageEvent("message", { origin: WALLET, data: { v: "bitcorn-wallet/1", id, ...what } }));
  says({ type: "unsent" });
  broughtBack();
  expect(onSilence.mock.calls).toEqual([[PAY, true, id]]);
  says({ type: "sent", txHash: "0x1", userOpHash: "0x2" });
  expect(onAnswer.mock.calls).toEqual([[{ type: "sent", txHash: "0x1", userOpHash: "0x2" }, PAY, id]]);
});
