// guards: money
// catches: a bill that MetaMask may have paid paid once more with the BitCorn wallet, which knows nothing of MetaMask's payments and whose amount for the
// same bill is another one; also when MetaMask was asked in another tab after this form was drawn.

import { act } from "react-dom/test-utils";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const settle = vi.hoisted(() => ({ submit: vi.fn(async () => {}) }));
vi.mock("../wagmi", () => ({ DEFAULT_CHAIN: { id: 8453 } }));
vi.mock("../useBitcornSettle", () => ({ BUSY: "busy", useBitcornSettle: () => ({ step: { kind: "idle" }, ready: true, clear() {}, atCheckScreen() {}, submit: settle.submit }) }));

import { tryAsked, tryEnded } from "../unclearTries";
import MoneyForm from "./MoneyForm";

const ME = "02" + "a".repeat(64), METAMASK = "0x" + "1".repeat(40), WALLET = "0x" + "9".repeat(40), DAVE = "0x" + "c".repeat(40);
let root: Root, page: HTMLElement;
beforeEach(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  settle.submit.mockClear();
  page = document.body.appendChild(document.createElement("div"));
  root = createRoot(page);
  await act(async () => root.render(
    <MoneyForm
      out={false} to={{ address: DAVE, name: null }} memberPubkey={ME} walletAddress={WALLET} cursor={null} subscriptionStatus={null} balanceUnits={null} disabled={false}
      contractState={{ settlement_router_address: "0x" + "2".repeat(40), current_fee_bps: 25, is_paused: false } as never} names={{ loaded: true, list: [], of: () => null } as never}
      bitcorn={{ trip: null, inDoubt: [] } as never} movesInDoubt={[]} people={[]} pending={[]} readBalance={async () => null} timeOf={() => undefined} onClose={() => {}} onAddMoney={() => {}}
    />,
  ));
});
afterEach(async () => { await act(async () => root.unmount()); page.remove(); vi.restoreAllMocks(); });

const type = async (amount: string) => {
  const field = page.querySelector<HTMLInputElement>("#sc-amount")!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, amount); field.dispatchEvent(new Event("input", { bubbles: true })); });
};
const button = (name: string) => [...page.querySelectorAll("button")].find((b) => b.textContent!.includes(name))!;
const press = (name: string) => act(async () => button(name).click());
/** MetaMask was asked for 100.00 for a bill of $100.00, and nobody knows whether it went. As another tab writes it: without a word to this one. */
const metaMaskTried = () => {
  const quiet = vi.spyOn(window, "dispatchEvent").mockReturnValue(true);
  tryEnded(ME, tryAsked(ME, `0x${"e".repeat(64)}`, { recipient: DAVE, amountUnits: 100_000_000n, note: "" }, METAMASK), "unclear");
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
