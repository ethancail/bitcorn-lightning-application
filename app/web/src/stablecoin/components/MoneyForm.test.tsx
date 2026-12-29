// guards: money
// catches: a bill that MetaMask may have paid paid once more with the BitCorn wallet, which knows nothing of MetaMask's payments and whose amount for the
// same bill is another one; also when MetaMask was asked in another tab after this form was drawn, and once it is known that the first payment went; the
// member's "another payment" about one bill taken for the next one; a bill called paid that was only sent, and so never paid; a list that was never read taken for an empty one; "nothing was sent" said beside a payment that may have gone; and
// a bill that this same wallet paid from the member's other browser paid again without a word, on this form or in the wallet's window.

import { act } from "react-dom/test-utils";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const settle = vi.hoisted(() => ({ submit: vi.fn(async () => {}), step: { kind: "idle" } as object }));
vi.mock("../wagmi", () => ({ DEFAULT_CHAIN: { id: 8453 } }));
vi.mock("../useBitcornSettle", () => ({ BUSY: "busy", useBitcornSettle: () => ({ step: settle.step, ready: true, clear() {}, atCheckScreen() {}, submit: settle.submit }) }));

import { tryAsked, tryEnded } from "../unclearTries";
import MoneyForm from "./MoneyForm";

const ME = "02" + "a".repeat(64), METAMASK = "0x" + "1".repeat(40), WALLET = "0x" + "9".repeat(40), DAVE = "0x" + "c".repeat(40);
let root: Root, page: HTMLElement;
const readOthers = vi.fn();
beforeEach(async () => {
  settle.step = { kind: "idle" };
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  settle.submit.mockClear();
  page = document.body.appendChild(document.createElement("div"));
  await open();
});
/** `went`: what the node says another wallet has paid. */
const open = async (went: object[] = [], pending: object[] = [], others: object = { read: true, fails: 0 }, rows: object[] = []) => {
  root = createRoot(page);
  await act(async () => root.render(
    <MoneyForm
      out={false} to={{ address: DAVE, name: null }} memberPubkey={ME} walletAddress={WALLET} cursor={null} subscriptionStatus={null} balanceUnits={null} disabled={false}
      contractState={{ settlement_router_address: "0x72Bc8c93C9b9b606bc0307cf6Ad3a5bf58a1daaf", current_fee_bps: 25, is_paused: false } as never} names={{ loaded: true, list: [], of: () => null } as never}
      bitcorn={{ trip: null, inDoubt: [], movesInDoubt: [], moves: [], went, others, readOthers } as never} movesInDoubt={[]} people={[]} rows={rows as never} pending={pending as never} readBalance={async () => null} timeOf={() => undefined} onClose={() => {}} onAddMoney={() => {}}
    />,
  ));
};
const openAgain = async (...known: Parameters<typeof open>) => { await act(async () => root.unmount()); await open(...known); };
afterEach(async () => { await act(async () => root.unmount()); page.remove(); vi.restoreAllMocks(); });

const type = async (amount: string) => {
  const field = page.querySelector<HTMLInputElement>("#sc-amount")!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, amount); field.dispatchEvent(new Event("input", { bubbles: true })); });
};
const button = (name: string) => [...page.querySelectorAll("button")].find((b) => b.textContent!.includes(name))!;
const press = (name: string) => act(async () => button(name).click());
/** MetaMask was asked for 100.00 for a bill of $100.00, and nobody knows whether it went. As another tab writes it: without a word to this one. */
const metaMaskTried = (note = "") => {
  const quiet = vi.spyOn(window, "dispatchEvent").mockReturnValue(true);
  tryEnded(ME, tryAsked(ME, `0x${"e".repeat(64)}`, { recipient: DAVE, amountUnits: 100_000_000n, note }, METAMASK), "unclear");
  quiet.mockRestore();
};

it("held until the member says that it didn't go; another amount isn't held", async () => {
  await type("100");
  metaMaskTried();
  await press("Pay $100.26"); // drawn before
  expect(settle.submit).not.toHaveBeenCalled();
  expect(button("Pay $100.26").disabled).toBe(true);
  expect(page.textContent).toMatch(/send \$100\.00.*may have gone.*MetaMask/);

  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * 60_000);
  await type("250");
  await press("Pay $250.63");
  expect(settle.submit).toHaveBeenCalledTimes(1);

  await type("100");
  await press("I've looked in MetaMask");
  await press("No, it didn't go");
  await press("Pay $100.26");
  expect(settle.submit).toHaveBeenCalledTimes(2);
});

it("known to have gone, it holds the same bill just as well, and only a word that this is another one lets it go, for this opening alone", async () => {
  const went = [{ trade_ref: "0x" + "d".repeat(64), wallet_address: METAMASK, recipient_address: DAVE, amount_units_raw: "100000000", note: "corn", asked_at: Date.now(), tx_hash: "0x" + "f".repeat(64), by: "other", indexed: true }];
  await openAgain(went);
  await type("100");
  expect(button("Pay $100.26").disabled).toBe(true);
  expect(page.textContent).toMatch(/\$100\.00.*MetaMask.*it went/);
  await press("This is another payment");
  await press("Yes, it's another one");
  await press("Pay $100.26");
  expect(settle.submit).toHaveBeenCalledTimes(1);
  await openAgain(went);
  await type("100");
  expect(button("Pay $100.26").disabled).toBe(true);
});

it("one that was only sent holds the bill too, and isn't said to have gone before the node has read it: it can still be cancelled in MetaMask", async () => {
  const sent = { recipient_address: DAVE, amount_units_raw: "100000000", tx_hash: "0x" + "f".repeat(64) };
  const told = { ...sent, trade_ref: "0x" + "d".repeat(64), wallet_address: "0x" + "8".repeat(40), note: null, asked_at: Date.now(), seen_at: null, by: "bitcorn", indexed: false };
  for (const known of [[[], [{ ...sent, submitted_at: Date.now(), amount_human: "100.00", rpc_url: null, status: "submitted" }]], [[told], []]]) {
    await openAgain(...known);
    await type("100");
    expect(button("Pay $100.26").disabled).toBe(true);
    expect(page.querySelector("[data-earlier]")!.textContent).toMatch(/isn't confirmed yet/);
    expect(page.textContent).not.toMatch(/it went|You paid/);
  }
});

it("held while the node's list of the other wallets' payments was never read; and when that goes on, the member's word is a way on", async () => {
  await openAgain([], [], { read: false, fails: 1 });
  await type("100");
  expect(button("Pay $100.26").disabled).toBe(true);
  expect(button("I've looked myself")).toBeUndefined(); // it can be over in a moment
  await press("Try again");
  expect(readOthers).toHaveBeenCalledTimes(1);
  await openAgain([], [], { read: false, fails: 4 });
  await type("100");
  await press("I've looked myself");
  await press("No, it isn't paid");
  await press("Pay $100.26");
  expect(settle.submit).toHaveBeenCalledTimes(1);
});

it("one that may have gone: 'another payment' lets the next bill go no further than this one, and nothing here says that nothing was sent", async () => {
  metaMaskTried("corn");
  settle.step = { kind: "error", fix: "add_usdc", notSent: true, message: "" };
  await openAgain();
  await type("100");
  await press("This is another payment");
  await press("Yes, it's another one");
  expect(button("Pay $100.26")).toBeDefined();
  expect(page.textContent).toMatch(/MetaMask, and it may have gone/); // the warning stays
  expect(page.textContent).not.toMatch(/nothing was sent/i);
  await openAgain();
  await type("100");
  expect(page.querySelector("[data-earlier]")).not.toBeNull();
});

it("paid by this same wallet in another browser: told of, here and to the wallet's window, by what the node has read or was only told; and never in the way of paying, nor there for a weekly bill", async () => {
  const DAY = 86_400_000, now = Date.now();
  const read = (days: number) => ({ direction: "sent", trade_ref: "0x" + "d".repeat(64), tx_hash: "0x" + "f".repeat(64), block_number: 7, recipient_address: DAVE, amount_units_raw: "100260000", note: "bill 10", discovered_at: now - days * DAY });
  const told = { tx_hash: "0x" + "f".repeat(64), submitted_at: now, recipient_address: DAVE, amount_human: "100.26", amount_units_raw: "100260000", rpc_url: null, status: "submitted", onNode: true, told: true, note: "bill 10" };
  for (const [pending, rows, says, alike] of [
    [[], [read(1)], /already paid \$100\.26.*bill 10.*it went/, { amount: "100260000", at: now - DAY, read: true }],
    [[told], [], /was told that you sent \$100\.26.*bill 10.*isn't confirmed yet/, { amount: "100260000", at: now, read: false }],
    [[], [read(4)], null, undefined],
  ] as const) {
    await openAgain([], [...pending], undefined, [...rows]);
    await type("100");
    const warning = page.querySelector("[data-paid-before]")?.textContent;
    if (says) expect(warning).toMatch(says);
    else expect(warning).toBeUndefined();
    await press("Pay $100.26");
    expect((settle.submit.mock.lastCall as unknown as [{ alike?: object }])[0].alike).toEqual(alike);
  }
  expect(settle.submit).toHaveBeenCalledTimes(3);
  await type("250");
  expect(page.querySelector("[data-paid-before]")).toBeNull();
});
