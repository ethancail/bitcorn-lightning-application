// guards: money, consent-text
// catches: a payment asked for after the member left the page, one that went then
// and is recorded nowhere, a payment stopped without a word, the page's own approval
// held against the member, a "no" said to wait for a check that never comes, an answer
// said to send at once when another try still stops it, and a question about one of two
// equal invoices that reads as one about the other.

import { act } from "react-dom/test-utils";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const WALLET = "0x1111111111111111111111111111111111111111";
const TO = "0x" + "c".repeat(40);
const HASH = "0x" + "b".repeat(64);
const w = vi.hoisted(() => ({
  chain: 8453,
  allowance: 0n,
  nodeDown: false,
  rows: [] as unknown[],
  // What the wallet has sent, in order: each counts, and an approval does too.
  sent: [] as string[],
  write: (_: { functionName: string; args: readonly unknown[] }): Promise<string> => Promise.reject(new Error("unset")),
  switchChain: (): Promise<void> => Promise.reject(new Error("unset")),
}));

vi.mock("wagmi", () => {
  const client = {
    readContract: async (a: { functionName: string }) => (a.functionName === "balanceOf" ? 10n ** 12n : w.allowance),
    getBalance: async () => 1n,
    estimateContractGas: async () => 90_000n,
    getTransactionCount: async () => w.sent.length,
    getTransaction: async ({ hash }: { hash: string }) => ({ from: WALLET, blockNumber: 1n, nonce: w.sent.indexOf(hash) }),
    getCode: async () => undefined,
    getBlock: async () => ({ number: 100n, timestamp: BigInt(Math.floor(Date.now() / 1000)) }),
    waitForTransactionReceipt: async () => ({ status: "success" }),
  };
  return {
    useAccount: () => ({ address: WALLET, isConnected: true, connector: { name: "MetaMask" } }),
    useChainId: () => 8453,
    useConfig: () => client,
    usePublicClient: () => client,
    useSendCalls: () => ({}),
    useSwitchChain: () => ({ switchChainAsync: () => w.switchChain() }),
    useWriteContract: () => ({
      writeContractAsync: async (a: Parameters<typeof w.write>[0]) => {
        const hash = await w.write(a);
        w.sent.push(hash);
        return hash;
      },
    }),
  };
});
vi.mock("wagmi/actions", () => ({ getCapabilities: async () => ({}), getAccount: () => ({ chainId: w.chain }) }));
vi.mock("../wagmi", () => ({ DEFAULT_CHAIN: { id: 8453 } }));
vi.mock("../client", () => ({
  stablecoinApi: {
    screen: async () => ({ result: "clear", listed: null }),
    getSyncCursor: async () => {
      if (w.nodeDown) throw new Error("down");
      return { last_synced_block_number: 99, last_synced_at: Date.now() - 5_000, staleness_seconds: 5, staleness_label: "fresh" };
    },
    getSettlements: async () => ({ settlements: w.rows, next_before_block: null }),
  },
}));

import { getPendingEntries } from "../pendingStore";
import { sharedSettlePrompt } from "../settleFlow";
import { forgetListed } from "../unclearTries";
import SettlementForm from "./SettlementForm";

const ME = "02" + "a".repeat(64);
let root: Root;
let page: HTMLElement;
let asked: { functionName: string; args: readonly unknown[] }[];

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
async function open() {
  page = document.createElement("div");
  document.body.append(page); // a detached form doesn't submit
  root = createRoot(page);
  await act(async () =>
    root.render(
      <SettlementForm
        contractState={{ settlement_router_address: "0x" + "2".repeat(40), current_fee_bps: 0, is_paused: false } as never}
        cursor={null}
        memberPubkey={ME}
        registeredWalletAddress={WALLET}
        subscriptionStatus={null}
        onSubmitted={() => {}}
        onClose={() => {}}
      />,
    ),
  );
}
const leave = () =>
  act(async () => {
    root.unmount();
    page.remove();
  });
async function press(name: string) {
  const button = [...page.querySelectorAll("button")].find((b) => b.textContent!.includes(name))!;
  await act(async () => button.click());
  await settle();
}
async function type(note = "") {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  const inputs = page.querySelectorAll("input");
  for (const [i, value] of [TO, "100", note].entries()) {
    await act(async () => {
      set.call(inputs[i], value);
      inputs[i].dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
}
async function send(note?: string) {
  await type(note);
  await press("Send USDC");
}
/** The wallet answers when told to. */
function parked<T>() {
  let answer!: (value: T) => void;
  const promise = new Promise<T>((r) => (answer = r));
  return { promise, answer };
}

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  sharedSettlePrompt.open = false;
  asked = [];
  Object.assign(w, { chain: 8453, allowance: 0n, nodeDown: false, rows: [], sent: ["0x01", "0x02"] });
});
afterEach(async () => {
  await leave();
  vi.restoreAllMocks();
});

const settles = () => asked.filter((a) => a.functionName === "settle").length;
/** Left before the payment: none is asked for, and the form says so when opened again. */
async function expectStopped() {
  await settle();
  expect(settles()).toBe(0);
  await open();
  expect(page.textContent).toMatch(/stopped when you left this page.*No USDC was sent/);
}

it("refuses: left during the approval, the payment isn't asked for", async () => {
  const approval = parked<string>();
  w.write = (a) => (asked.push(a), a.functionName === "approve" ? approval.promise : Promise.resolve(HASH));
  await open();
  await send();
  expect(asked).toHaveLength(1);
  await leave();
  approval.answer(HASH);
  await expectStopped();
});

it("refuses: left during the switch to Base, the payment isn't started", async () => {
  Object.assign(w, { chain: 1, allowance: 10n ** 12n });
  w.write = async (a) => (asked.push(a), HASH);
  await open();
  await send();
  const change = parked<void>();
  w.switchChain = () => change.promise;
  await press("Switch to Base");
  await leave();
  w.chain = 8453;
  change.answer();
  await expectStopped();
});

it("permits: a payment already asked for is recorded when the wallet answers after that", async () => {
  w.allowance = 10n ** 12n;
  const payment = parked<string>();
  w.write = (a) => (asked.push(a), payment.promise);
  await open();
  await send();
  await leave();
  payment.answer(HASH);
  await settle();
  expect(getPendingEntries(ME).map((e) => e.tx_hash)).toEqual([HASH]);
  await open();
  expect(page.textContent).not.toMatch(/No USDC was sent/);
});

it("says why it stopped, also when the earlier try's entry went during the run", async () => {
  w.allowance = 10n ** 12n;
  w.write = (a) => (asked.push(a), Promise.reject(Object.assign(new Error("Internal"), { code: -32603 })));
  await open();
  await send();
  const ref = asked[0].args[2] as string;
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * 60_000);
  w.allowance = 0n;
  const approval = parked<string>();
  w.write = (a) => (asked.push(a), a.functionName === "approve" ? approval.promise : Promise.resolve(HASH));
  await press("Send USDC");
  expect(asked).toHaveLength(2);
  forgetListed(ME, [ref]); // the list on the page has it
  w.nodeDown = true;
  approval.answer(HASH);
  await settle();
  expect(settles()).toBe(1);
  expect(page.textContent).toMatch(/This try sent no USDC.*Check there before you send again/);
});

const unclear = (a: (typeof asked)[number]) => (
  asked.push(a), Promise.reject(Object.assign(new Error("Internal"), { code: -32603 }))
);
const tenMinutesLater = () => vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * 60_000);

it("the page's own approval isn't held against the member, in the run it was for or in the next", async () => {
  w.allowance = 10n ** 12n;
  w.write = unclear;
  await open();
  await send();
  tenMinutesLater();
  w.allowance = 0n;
  const payment = "0x" + "d".repeat(64);
  w.write = (a) => {
    asked.push(a);
    if (a.functionName === "approve") return Promise.resolve(HASH);
    return Promise.reject(Object.assign(new Error("no"), { code: 4001 }));
  };
  await press("Send USDC"); // approved, and the payment itself turned down in the wallet
  expect(settles()).toBe(2);
  w.allowance = 10n ** 12n;
  w.write = async (a) => (asked.push(a), payment);
  await press("Send USDC");
  expect(settles()).toBe(3);
  expect(getPendingEntries(ME).map((e) => e.tx_hash)).toEqual([payment]);
});

it("what the page says a no does is what it does", async () => {
  w.allowance = 10n ** 12n;
  w.write = unclear;
  await open();
  await send();
  tenMinutesLater();
  w.sent.push("0x03"); // the wallet did something: maybe this payment
  await press("Send USDC");
  expect(settles()).toBe(1);
  expect(page.textContent).toMatch(/pay twice/);
  await press("No, it didn't go");
  expect(page.textContent).toMatch(/pay twice/);
  w.write = (a) => (asked.push(a), new Promise(() => {})); // no answer from here on
  await press("Send USDC");
  expect(settles()).toBe(2);
  // As after a reload with that request open: here a no starts the wait.
  await leave();
  sharedSettlePrompt.open = false;
  const [key] = Object.keys(localStorage).filter((k) => k.includes("unclear"));
  localStorage.setItem(key, localStorage.getItem(key)!.replaceAll('"id":"0x', '"id":"reloaded'));
  await open();
  await send();
  expect(settles()).toBe(2);
  expect(page.textContent).not.toMatch(/pay twice/);
  await press("No, it didn't go");
  await press("Send USDC");
  expect(settles()).toBe(2);
});

it("with three equal invoices, another payment is said to go now only when no other try is in the way", async () => {
  w.allowance = 10n ** 12n;
  w.write = unclear;
  await open();
  await send("Invoice 7");
  await send("Invoice 8");
  await press("This is another payment");
  await press("Yes, send it now");
  expect(settles()).toBe(2);
  await type("Invoice 7"); // under the message about Invoice 8
  expect(page.textContent).toMatch(/earlier try to send [^)]*reference “Invoice 7”/);

  await send("Invoice 9");
  await press("This is another payment");
  expect(page.textContent).not.toMatch(/send it now/);
  await press("Yes, it's another one");
  expect(settles()).toBe(2);
  await press("This is another payment");
  await press("Yes, send it now");
  expect(settles()).toBe(3);
});

it("a no about one of two equal invoices is said to send at once only when the other isn't in the way", async () => {
  w.allowance = 10n ** 12n;
  w.write = unclear;
  await open();
  await send("Invoice 7");
  tenMinutesLater();
  await send("Invoice 8"); // Invoice 7 surely sent nothing by now
  expect(settles()).toBe(2);
  tenMinutesLater();
  w.sent.push("0x03"); // the wallet did something: maybe one of them
  await send("Invoice 7");
  expect(page.textContent).toMatch(/earlier try to send [^)]*reference “Invoice 8”/);
  await press("I've looked in MetaMask");
  expect(page.textContent).not.toMatch(/at once/);
  await press("No, it didn't go");
  expect(page.textContent).not.toMatch(/at once/);
  await press("Send USDC");
  expect(settles()).toBe(2);
  expect(page.textContent).toMatch(/earlier try to send [^)]*reference “Invoice 7”.*at once/);
  await press("No, it didn't go");
  await press("Send USDC");
  expect(settles()).toBe(3);
});
