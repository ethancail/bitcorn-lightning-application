// guards: money, consent-text
// catches: a payment asked for after the member left the page, one that went then
// and is recorded nowhere, a payment stopped without a word, the page's own approval
// held against the member, a "no" said to wait for a check that never comes, an answer
// said to send at once when another try still stops it, a question about one of two
// equal invoices that reads as one about the other, and a bill that the BitCorn wallet
// may have paid, or did, paid again with MetaMask, whose amount for it is another one,
// or one that another MetaMask account has just paid;
// the member's "another payment" about one bill taken for the next one; a list
// that was never read taken for an empty one; the fee taken out of what was typed, or another total
// asked of the wallet than the page showed; a bill tried before the fee went on top paid again after it; and the warning about an address nobody has paid taken away by a device on the farm's
// network, which can tell the node that a payment went, or link a wallet of its own for a moment;
// and a payment to the member's own address, taken for the one of whoever they owe;
// and the browser's Back while MetaMask is open taken for "stop" or for a new payment;
// a green tick on a bill that this wallet has paid already;
// and "you never paid them", or a number of times, said from a part of the list.

import { act } from "react-dom/test-utils";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const WALLET = "0x1111111111111111111111111111111111111111";
const TO = "0x" + "c".repeat(40);
const HASH = "0x" + "b".repeat(64);
const w = vi.hoisted(() => ({
  metaMask: true,
  chain: 8453,
  allowance: 0n,
  /** The contract's own rate. The node says `nodeBps`, which may be older. */
  feeBps: 0,
  nodeBps: 0,
  nodeDown: false,
  rows: [] as unknown[],
  // What the wallet has sent, in order: each counts, and an approval does too.
  sent: [] as string[],
  // What the node says the BitCorn wallet was asked for.
  askedOfBitcorn: [] as unknown[],
  wentElsewhere: [] as unknown[],
  askedDown: false,
  write: (_: { functionName: string; args: readonly unknown[] }): Promise<string> => Promise.reject(new Error("unset")),
  switchChain: (): Promise<void> => Promise.reject(new Error("unset")),
}));

vi.mock("wagmi", () => {
  const client = {
    readContract: async (a: { functionName: string }) => (a.functionName === "feeBps" ? w.feeBps : a.functionName === "allowance" ? w.allowance : a.functionName === "currentWindowVolume" ? 0n : 10n ** 12n),
    getBalance: async () => 10n ** 15n,
    getGasPrice: async () => 10n ** 7n,
    estimateContractGas: async () => 90_000n,
    getTransactionCount: async () => w.sent.length,
    getTransaction: async ({ hash }: { hash: string }) => ({ from: WALLET, blockNumber: 1n, nonce: w.sent.indexOf(hash) }),
    getCode: async () => undefined,
    getBlock: async () => ({ number: 100n, timestamp: BigInt(Math.floor(Date.now() / 1000)) }),
    waitForTransactionReceipt: async () => ({ status: "success" }),
  };
  return {
    useAccount: () => ({ address: WALLET, isConnected: true, connector: { name: w.metaMask ? "MetaMask" : "Rabby" } }),
    // What wagmi says of a wallet it hasn't heard from yet: the first network in its
    // list, the test one. A payment is judged by the network it is sent on.
    useChainId: () => 84532,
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
vi.mock("../metaMask", () => ({ isMetaMask: () => w.metaMask }));
vi.mock("../useConnectLinked", () => ({ useLinkedConnected: () => true, useConnectLinked: () => ({ message: null, connecting: false }) }));
vi.mock("../client", () => ({
  stablecoinApi: {
    screen: async () => ({ result: "clear", listed: null }),
    getSyncCursor: async () => {
      if (w.nodeDown) throw new Error("down");
      return { last_synced_block_number: 99, last_synced_at: Date.now() - 5_000, staleness_seconds: 5, staleness_label: "fresh" };
    },
    getSettlements: async () => ({ settlements: w.rows, next_before_block: null }),
    getAskedPayments: async () => { if (w.askedDown) throw new Error("500"); return { payments: w.askedOfBitcorn, went: w.wentElsewhere }; },
    keepNote: async () => {},
  },
}));

import { addPendingEntry, getPendingEntries } from "../pendingStore";
import type { SettlementRow } from "../client";
import { paidPeople } from "../payments";
import { sharedSettlePrompt } from "../settleFlow";
import { forgetListed } from "../unclearTries";
import SettlementForm from "./SettlementForm";

const ME = "02" + "a".repeat(64);
let root: Root;
let page: HTMLElement;
let asked: { functionName: string; args: readonly unknown[] }[];

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
async function open(bitcorn: object | null = null, paid: SettlementRow[] = [], paidAt = 0, whole = true) {
  page = document.createElement("div");
  document.body.append(page); // a detached form doesn't submit
  root = createRoot(page);
  await act(async () =>
    root.render(
      <SettlementForm
        contractState={{ settlement_router_address: "0x72Bc8c93C9b9b606bc0307cf6Ad3a5bf58a1daaf", current_fee_bps: w.nodeBps, is_paused: false } as never}
        cursor={null}
        memberPubkey={ME}
        registeredWalletAddress={WALLET}
        subscriptionStatus={null}
        balance={null}
        people={paidPeople(paid)}
        rows={paid}
        whole={whole}
        timeOf={() => paidAt}
        pending={[]}
        payAgainTo={null}
        bitcorn={bitcorn as never}
        onSent={() => {}}
        onClose={() => {}}
        onAddUsdc={() => {}}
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
async function fill(selector: string, value: string) {
  const field = page.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
  await act(async () => {
    set.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
/** Up to the amount and the note, from whichever screen the form is on. */
async function type(note = "", amount = "100") {
  for (const back of ["Back to the payment", "Back"]) {
    if (!page.querySelector("#sc-who, #sc-amount") && [...page.querySelectorAll("button")].some((b) => b.textContent === back)) await press(back);
  }
  if (page.querySelector("#sc-who")) {
    await fill("#sc-who", TO);
    await press("Next");
  }
  await fill("#sc-amount", amount);
  await fill("#sc-note", note);
}
/** On from the amount, or from what the page said last, or once more from the check screen. That one takes no tap in its first half second. */
async function sendIt(button = "Send 100") {
  if (page.textContent!.includes("Back to the payment")) await press("Back to the payment");
  if (page.querySelector("#sc-amount")) await press("Next: check it");
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600);
  await press(button);
}
async function send(note?: string) {
  await type(note);
  await sendIt();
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
  Object.assign(w, { metaMask: true, chain: 8453, allowance: 0n, feeBps: 0, nodeBps: 0, nodeDown: false, rows: [], sent: ["0x01", "0x02"], askedOfBitcorn: [], wentElsewhere: [], askedDown: false });
});
afterEach(async () => {
  await leave();
  vi.restoreAllMocks();
});

/** The browser's own Back button. */
const browserBack = async () => { await act(async () => history.back()); await settle(); };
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

it("refuses: the browser's Back while MetaMask is open neither ends the wait nor asks for the payment again", async () => {
  w.allowance = 10n ** 12n;
  const payment = parked<string>();
  w.write = (a) => (asked.push(a), payment.promise);
  await open();
  await send();
  const waiting = page.textContent;
  for (let i = 0; i < 5; i++) await browserBack();
  expect(page.textContent).toBe(waiting);
  payment.answer(HASH);
  await settle();
  expect(settles()).toBe(1);
  expect(getPendingEntries(ME).map((e) => e.tx_hash)).toEqual([HASH]);
});

it("permits: the browser's Back goes one screen back with what was typed, and Forward doesn't pass a screen's checks", async () => {
  await open();
  await type("corn");
  await press("Next: check it");
  await browserBack();
  expect(page.querySelector<HTMLInputElement>("#sc-amount")!.value).toBe("100");
  expect(page.querySelector<HTMLInputElement>("#sc-note")!.value).toBe("corn");
  await act(async () => history.forward());
  await settle();
  expect(page.querySelector("#sc-amount")).not.toBeNull();
  await browserBack();
  expect(page.querySelector<HTMLTextAreaElement>("#sc-who")!.value).toBe(TO);
  expect(JSON.stringify(history.state)).not.toContain(TO);
  expect(asked).toHaveLength(0);
});

it("says why it stopped, also when the earlier try's entry went during the run", async () => {
  w.metaMask = false; // the earlier try is cleared by the wallet's count
  w.allowance = 10n ** 12n;
  w.write = (a) => (asked.push(a), Promise.reject(Object.assign(new Error("Internal"), { code: -32603 })));
  await open();
  await send();
  const ref = asked[0].args[2] as string;
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * 60_000);
  w.allowance = 0n;
  const approval = parked<string>();
  w.write = (a) => (asked.push(a), a.functionName === "approve" ? approval.promise : Promise.resolve(HASH));
  await sendIt();
  expect(asked).toHaveLength(2);
  await act(async () => forgetListed(ME, [ref])); // the list on the page has it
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
  w.metaMask = false; // the earlier try is cleared by the wallet's count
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
  await sendIt(); // approved, and the payment itself turned down in the wallet
  expect(settles()).toBe(2);
  w.allowance = 10n ** 12n;
  w.write = async (a) => (asked.push(a), payment);
  await sendIt();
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
  await sendIt();
  expect(settles()).toBe(1);
  expect(page.textContent).toMatch(/pay twice/);
  await press("No, it didn't go");
  expect(page.textContent).toMatch(/pay twice/);
  w.write = (a) => (asked.push(a), new Promise(() => {})); // no answer from here on
  await sendIt();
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
  await sendIt();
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
  expect(page.textContent).toMatch(/earlier try to send [^)]*note “Invoice 7”/);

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
  w.metaMask = false; // the earlier try is cleared by the wallet's count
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
  expect(page.textContent).toMatch(/earlier try to send [^)]*note “Invoice 8”/);
  await press("I've looked in Rabby");
  expect(page.textContent).not.toMatch(/at once/);
  await press("No, it didn't go");
  expect(page.textContent).not.toMatch(/at once/);
  await sendIt();
  expect(settles()).toBe(2);
  expect(page.textContent).toMatch(/earlier try to send [^)]*note “Invoice 7”.*at once/);
  await press("No, it didn't go");
  await sendIt();
  expect(settles()).toBe(3);
});

const rate = (feeBps: number, nodeBps = feeBps) => Object.assign(w, { feeBps, nodeBps });
/** What the page says leaves, BitCorn takes, and they get. */
const figures = () => [...page.querySelectorAll(".two .r strong")].map((x) => x.textContent!.replace(" USDC", ""));
it("they get what was typed: the total with the fee is what the page shows, what is allowed and what is sent", async () => {
  rate(25);
  w.write = async (a) => (asked.push(a), HASH);
  await open();
  await type("", "25");
  expect(figures()).toEqual(["25.07", "0.07", "25.00"]);
  await sendIt("Send 25.07");
  expect(asked.map((a) => [a.functionName, a.args[1]])).toEqual([["approve", 25_070_000n], ["settle", 25_070_000n]]);
  expect(getPendingEntries(ME)[0].amount_units_raw).toBe("25070000");
});

it("the same bill again is warned of and can still be sent; another amount to the same address keeps its tick", async () => {
  rate(25);
  w.allowance = 10n ** 12n;
  w.write = async (a) => (asked.push(a), HASH);
  await open(null, [{ block_number: 1, log_index: 0, direction: "sent", recipient_address: TO, amount_units_raw: "25070000", fee_units_raw: "62675" } as SettlementRow], Date.now() - 3_600_000);
  await type("", "26");
  expect(page.textContent).toContain("You've paid this address once");
  expect(page.querySelector(".tick")).not.toBeNull();
  await type("", "25");
  await press("Next: check it");
  expect(page.textContent).toMatch(/You already paid this address 25\.00 USDC/);
  expect(page.querySelector(".tick")).toBeNull();
  await sendIt("Send 25.07");
  expect(asked).toHaveLength(1);
});

it("says that an address was never paid, or how often, only when the whole list was read", async () => {
  rate(25);
  const paid = [{ block_number: 1, log_index: 0, direction: "sent", recipient_address: TO, amount_units_raw: "25070000", fee_units_raw: "62675" } as SettlementRow];
  const says: string[] = [];
  for (const [rows, whole] of [[[], true], [[], false], [paid, true], [paid, false]] as const) {
    await open(null, [...rows], 0, whole);
    await type("", "26");
    says.push(page.textContent!);
    await leave();
  }
  await open();
  expect(says.map((x) => /None of your confirmed payments/.test(x))).toEqual([true, false, false, false]);
  expect(says.map((x) => /Check it with them/.test(x))).toEqual([true, true, false, false]);
  expect(says.map((x) => /paid this address( once)?\./.exec(x)?.[1])).toEqual([undefined, undefined, " once", undefined]);
  expect(says[3]).toContain("You've paid this address. Last time they got 25.00");
});

it("a dollar sign before the amount is taken for what it is, and anywhere else the amount is refused", async () => {
  Object.assign(w, { nodeBps: 25, feeBps: 25, allowance: 10n ** 12n });
  w.write = (a) => (asked.push(a), Promise.resolve(HASH));
  await open();
  await type("", "18$50");
  await press("Next: check it");
  expect(page.querySelector("#sc-amount")).not.toBeNull();
  await type("", "$1,850");
  await sendIt("Send 1,854.64");
  expect(asked.map((a) => a.args[1])).toEqual([1_854_640_000n]);
});

it("the fee changed since the node read it: nothing is asked for until the new total was on the page, and then that total", async () => {
  rate(50, 25);
  w.allowance = 10n ** 12n;
  w.write = async (a) => (asked.push(a), HASH);
  await open();
  await type("", "25");
  await sendIt("Send 25.07");
  expect(asked).toEqual([]);
  expect(figures()).toEqual(["25.13", "0.13", "25.00"]);
  await press("Send 25.13"); // a second tap meant for the first figures
  expect(asked).toEqual([]);
  await sendIt("Send 25.13");
  expect(asked.map((a) => a.args[1])).toEqual([25_130_000n]);
});

it("a try from before the fee went on top, of 25.00, holds the same bill of 25.07, until the member says that this is another one", async () => {
  rate(25);
  w.allowance = 10n ** 12n;
  w.write = async (a) => (asked.push(a), HASH);
  // As the version before wrote it.
  localStorage.setItem(`bitcorn:stablecoin:unclear:${ME}`, JSON.stringify([{ id: "old", ref: `0x${"5".repeat(64)}`, recipient: TO, units: "25000000", note: "", from: WALLET, count: 2, others: [], asked_at: Date.now() - 3_600_000, ended_at: Date.now() - 3_600_000 }]));
  await open();
  await type("", "25");
  await sendIt("Send 25.07");
  expect(settles()).toBe(0);
  expect(page.textContent).toMatch(/earlier try to send 25\.00 USDC.*may have gone.*can be this same bill/);
  await press("This is another payment");
  expect(settles()).toBe(0);
  await press("Yes, send it now");
  expect(settles()).toBe(1);
});

// One bill of $100.00 left the BitCorn wallet as 100.26, and MetaMask as 100.00 until the fee went on top there too.
/** This page's own last look at what the BitCorn wallet was asked for: nothing. */
const BITCORN = { inDoubt: [], went: [], moves: [], others: { read: true, fails: 0 } };
it("a bill that the BitCorn wallet may have paid isn't paid with MetaMask until the member says that this is another one", async () => {
  w.allowance = 10n ** 12n;
  w.write = async (a) => (asked.push(a), HASH);
  w.askedOfBitcorn = [{ trade_ref: "0x" + "e".repeat(64), wallet_address: "0x" + "9".repeat(40), recipient_address: TO, amount_units_raw: "100260000", note: null, asked_at: Date.now(), state: "maybe", tx_hash: null }];
  await open(BITCORN); // nor does this page's own last look have it
  await send();
  expect(settles()).toBe(0);
  expect(page.textContent).toMatch(/BitCorn wallet to pay 100\.26 USDC.*may have gone/);
  await press("This is another payment");
  expect(settles()).toBe(0);
  await press("Yes, send it now");
  expect(settles()).toBe(1);
});

it("nor once the node knows that it went; and 'another payment' is said of one bill, not of the next", async () => {
  w.allowance = 10n ** 12n;
  w.write = (a) => (asked.push(a), Promise.reject(Object.assign(new Error("no"), { code: 4001 })));
  w.wentElsewhere = [{ trade_ref: "0x" + "e".repeat(64), wallet_address: "0x" + "9".repeat(40), recipient_address: TO, amount_units_raw: "100260000", note: "corn", asked_at: Date.now(), tx_hash: HASH, by: "bitcorn", indexed: true }];
  await open(BITCORN);
  await send("seed");
  expect(settles()).toBe(0);
  expect(page.textContent).toMatch(/You paid 100\.26 USDC.*BitCorn wallet.*it went/);
  await press("This is another payment");
  await press("Yes, send it now"); // and turned down in MetaMask
  expect(settles()).toBe(1);
  await send("corn");
  expect(settles()).toBe(1);
});

it("one on its way from another MetaMask account holds the same bill, and this account's own doesn't", async () => {
  w.allowance = 10n ** 12n;
  w.write = async (a) => (asked.push(a), HASH);
  const onItsWay = (wallet: string) => addPendingEntry(ME, { tx_hash: `0x${"7".repeat(64)}`, trade_ref: `0x${"8".repeat(64)}`, wallet, submitted_at: Date.now(), recipient_address: TO as `0x${string}`, amount_human: "100.00", amount_units_raw: "100000000", rpc_url: null, status: "submitted" });
  onItsWay("0x" + "9".repeat(40));
  await open(BITCORN);
  await send();
  expect(settles()).toBe(0);
  await act(async () => onItsWay(WALLET));
  await sendIt();
  expect(settles()).toBe(1);
});

it("a list of the BitCorn wallet's payments that was never read isn't an empty one: held, until it can be read", async () => {
  w.allowance = 10n ** 12n;
  w.write = async (a) => (asked.push(a), HASH);
  w.askedDown = true;
  await open({ ...BITCORN, others: { read: false, fails: 1 } });
  await send();
  expect(settles()).toBe(0);
  w.askedDown = false;
  await sendIt();
  expect(settles()).toBe(1);
  await leave();
  w.askedDown = true;
  await open(BITCORN); // read before on this page: that will do
  await send();
  expect(settles()).toBe(2);
});

it("no payment of another wallet takes away the warning about a new address, whether the node has read it or was only told of it", async () => {
  const told = (indexed: boolean) => ({ ...BITCORN, went: [{ trade_ref: "0x" + "e".repeat(64), wallet_address: "0x" + "9".repeat(40), recipient_address: TO, amount_units_raw: "5000000", note: null, asked_at: Date.now(), tx_hash: HASH, by: "bitcorn", indexed }] });
  for (const indexed of [false, true]) {
    await open(told(indexed));
    await type();
    expect(/Check it with them, by phone or in person/.test(page.textContent!)).toBe(true);
    if (!indexed) await leave();
  }
});

it("the member's own address is refused before anything is asked of the wallet, and while an earlier try may have gone the page doesn't say that nothing was sent", async () => {
  w.allowance = 10n ** 12n;
  w.write = unclear;
  await open();
  await send();
  expect(asked).toHaveLength(1);
  await press("Back to the payment");
  await press("Change");
  await fill("#sc-who", WALLET);
  await press("Next");
  expect(page.querySelector("#sc-amount")).toBeNull();
  expect(page.textContent).toMatch(/your own address.*This try sent nothing/);
  expect(page.textContent).not.toMatch(/Nothing was sent/);
  expect(asked).toHaveLength(1);
});
