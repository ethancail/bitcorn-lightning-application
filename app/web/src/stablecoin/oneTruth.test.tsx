// guards: money
// catches: one payment told two ways on one page: "you paid" on the panel and "may have been sent, check before you pay it again", or nothing, in the list, while the node is down; and "we still
// can't tell" about an earlier one that the wallet's window has just said went. And the other way round: "you paid" kept up once the node's whole list doesn't have the payment.

import { act } from "react-dom/test-utils";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Answer } from "../bitcorn-wallet/src/conversation.ts";
import type { AskedPayment } from "./client";

const wallet = vi.hoisted(() => ({ says: null as unknown as (a: object, ask: object, id: string) => void }));
const node = vi.hoisted(() => ({ down: false, list: [] as object[], told: [] as string[] }));
vi.mock("./wagmi", () => ({ DEFAULT_CHAIN: { id: 84532, rpcUrls: { default: { http: ["http://127.0.0.1:1"] } } } }));
vi.mock("../bitcorn-wallet/client/node-client.ts", () => ({ createWalletClient: (o: { onAnswer: typeof wallet.says }) => { wallet.says = o.onAnswer; return { ask() {}, resume() {} }; } }));
vi.mock("./client", () => {
  const answer = <T,>(x: () => T) => async () => { if (node.down) throw new Error("down"); return x(); };
  return { stablecoinApi: {
    getAskedPayments: answer(() => ({ payments: node.list, went: [] })), getSyncCursor: answer(() => ({ complete_to: null, staleness_label: "fresh" })),
    endPayment: async (ref: string, state: string) => { await answer(() => null)(); node.told.push(`${ref} ${state}`); },
  } };
});

import { useBitcornWallet, type BitcornWallet } from "./useBitcornWallet";
import type { PayAsk } from "./walletTrips";

const ME = `0x${"a1".repeat(20)}` as const, DAVE = `0x${"b2".repeat(20)}` as const, TX = `0x${"77".repeat(32)}` as const;
const [FIRST, SECOND] = [`0x${"01".repeat(32)}`, `0x${"02".repeat(32)}`] as const;
const pay = (tradeRef: typeof FIRST): PayAsk => ({ type: "pay", address: ME, recipient: DAVE, amount: "75190000", tradeRef });
const row = (trade_ref: typeof FIRST, state: "maybe" | "sent" = "maybe"): AskedPayment => ({ trade_ref, wallet_address: ME, recipient_address: DAVE, amount_units_raw: "75190000", note: null, asked_at: Date.now(), state, tx_hash: state === "sent" ? TX : null });

let page: BitcornWallet, root: Root;
const STATUS = { wallet_address: ME, registered_at: 1, registered_seconds_ago: 3_600, is_active: true, bitcorn_wallet_url: "https://wallet.test", wallet_kind: "bitcorn", test_network: true } as const;
const ROWS: never[] = [], linked = () => {};
function Page() { page = useBitcornWallet({ walletStatus: STATUS, contractState: null, onLinked: linked, rows: ROWS })!; return null; }
beforeEach(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Page />));
});
afterEach(async () => { await act(async () => root.unmount()); });
const says = (a: Answer, ask: PayAsk) => act(async () => wallet.says(a, { ...ask, nth: 1 }, "r"));
const readAgain = () => act(async () => page.readOthers());
const inList = () => ({ doubts: page.maybe.map((p) => p.trade_ref), paid: page.onTheirWay.map((p) => p.trade_ref) });

it("the panel and the list say the same of a payment: with the node down, after the wallet has told of an earlier one, and once the node's own list speaks against it", async () => {
  await act(async () => { page.start(pay(FIRST)); });
  node.down = true;
  await says({ type: "sent", txHash: TX, userOpHash: TX }, pay(FIRST));
  expect([page.trip!.state, inList()]).toEqual(["sent", { doubts: [], paid: [FIRST] }]); // the node was never read since
  node.down = false;
  node.list = [row(FIRST)];
  await readAgain();
  expect(inList()).toEqual({ doubts: [], paid: [FIRST] }); // it wrote the payment down, and hasn't heard the end
  node.down = true;
  await readAgain();
  expect(inList()).toEqual({ doubts: [], paid: [FIRST] });
  // Up again: it hears so, lists it as sent, and finds later that no block has it.
  node.down = false;
  node.list = [row(FIRST, "sent")];
  await readAgain();
  node.list = [row(FIRST)];
  await readAgain();
  expect([page.trip!.state, inList()]).toEqual(["unknown", { doubts: [FIRST], paid: [] }]);

  // Another one's answer is lost. The next try is cancelled, after its window has said that the first one went.
  const [LOST, NEXT] = [`0x${"03".repeat(32)}`, SECOND] as const;
  await act(async () => page.clearTrip());
  await act(async () => { page.start(pay(LOST)); });
  node.list = [row(LOST)];
  await says({ type: "unsure", userOpHash: TX }, pay(LOST));
  expect(inList().doubts).toEqual([LOST]);
  await act(async () => { page.start(pay(NEXT)); });
  await says({ type: "cancelled", upTo: 1, all: true, went: [{ ref: LOST, txHash: TX }] }, pay(NEXT));
  expect([page.trip!.state, inList(), node.told.includes(`${LOST} sent`)]).toEqual(["cancelled", { doubts: [], paid: [LOST] }, true]);
});
