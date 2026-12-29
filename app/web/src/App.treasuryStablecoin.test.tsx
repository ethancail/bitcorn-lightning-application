// guards: money, trust
// catches: the treasury losing its way to the USDC send form, its form sending
// from an account that is not the linked wallet, or a payment reaching the wallet
// before the check screen has shown the whole address it pays; a payment dated by
// when the node read it, days after it was made, or one with no day held up for it.
//
// Harness: the REAL App as the treasury, with the REAL RailScope (without it
// around the treasury shell, wagmi throws) over wagmi's own mock wallet. One
// fetch stub answers both the app's API and Base; what counts as "a send
// reached the wallet" is an eth_sendTransaction there. No test sends anything.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import { toFunctionSelector } from "viem";
import { connect, disconnect } from "wagmi/actions";

const wallet = vi.hoisted(() => {
  localStorage.setItem("bitcorn_theme", "dark"); // App reads it at import; jsdom has no matchMedia
  return { accounts: [] as `0x${string}`[] };
});

const stub = vi.hoisted(() => ({
  getNode: vi.fn(),
  getAutoBuyAlertBadge: vi.fn(),
  getSubscriptionStatus: vi.fn(),
}));

vi.mock("./api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api/client")>();
  return { ...actual, api: { ...actual.api, ...stub } };
});

vi.mock("./stablecoin/wagmi", async () => {
  const { createConfig, http } = await import("wagmi");
  const { baseSepolia } = await import("wagmi/chains");
  const { mock } = await import("wagmi/connectors");
  return {
    DEFAULT_CHAIN: baseSepolia,
    isWalletConnectConfigured: false,
    wagmiConfig: createConfig({
      chains: [baseSepolia],
      connectors: [mock({ accounts: wallet.accounts as unknown as readonly [`0x${string}`] })],
      transports: { [baseSepolia.id]: http() },
      batch: { multicall: false },
    }),
  };
});

import App from "./App";
import { wagmiConfig } from "./stablecoin/wagmi";
import { USDC_ADDRESS_BY_CHAIN } from "./stablecoin/contract";

const LINKED = `0x${"1".repeat(40)}` as const;
const OTHER = `0x${"2".repeat(40)}` as const;
const RECIPIENT = `0x${"3".repeat(40)}` as const;
const ROUTER = "0xF1Bc89974f8520b7f98e7cF0C689a7077aF04c78" as const;
const now = () => Math.floor(Date.now() / 1000);
const word = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}`;

const RAIL: Record<string, () => unknown> = {
  "/api/stablecoin/wallet": () => ({ wallet_address: LINKED, registered_at: now() - 3600, is_active: true }),
  "/api/stablecoin/contract-state": () => ({
    settlement_router_address: ROUTER, current_fee_bps: 25, is_paused: false,
    fee_recipient_address: ROUTER, as_of_block_number: 1, as_of_at: now(),
  }),
  "/api/stablecoin/sync-cursor": () => ({
    last_synced_block_number: 1, last_synced_at: now(), last_attempt_at: now(),
    staleness_seconds: 0, staleness_label: "fresh",
  }),
  "/api/stablecoin/balance": () => ({
    wallet_address: LINKED, balance_units_raw: "1000000000", decimals: 6, balance_human: "1000.00",
    as_of_block_number: 1, as_of_at: now(), staleness_seconds: 0, staleness_label: "fresh",
  }),
  "/api/stablecoin/settlements": () => ({ settlements: [], next_before_block: null }),
  "/api/stablecoin/screen": () => ({ result: "clear", listed: null }),
};

const ZERO_READS = ["allowance(address,address)", "currentWindowVolume()"].map((f) => toFunctionSelector(`function ${f}`));
const FEE_READ = toFunctionSelector("function feeBps()");

/** The blocks that Base was asked about. It never says when one was made. */
let blocksAsked: number[] = [];
/** Every transaction the wallet was asked to sign. */
let walletSends: { from?: string; to?: string }[] = [];

function chainAnswer({ id, method, params }: { id: number; method: string; params?: any[] }) {
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  if (method === "eth_sendTransaction") {
    walletSends.push(params![0]);
    return { jsonrpc: "2.0", id, error: { code: 4001, message: "User rejected the request." } };
  }
  // Zero: allowance(owner, spender), so a permitted send asks for the approve,
  // and currentWindowVolume(), so nothing of the day's limit is used.
  if (method === "eth_call" && params![0].data.startsWith(FEE_READ)) return ok(word(25n));
  if (method === "eth_call") return ok(word(ZERO_READS.some((r) => params![0].data.startsWith(r)) ? 0n : 1_000_000_000n));
  if (method === "eth_getBalance") return ok("0xde0b6b3a7640000");
  if (method === "eth_accounts") return ok(wallet.accounts);
  if (method === "eth_getBlockByNumber") {
    blocksAsked.push(Number(params![0]));
    return { jsonrpc: "2.0", id, error: { code: -32601, message: "refused" } };
  }
  return ok("0x1");
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  walletSends = [];
  blocksAsked = [];
  stub.getNode.mockResolvedValue({ node_role: "treasury", alias: "hub", pubkey: "02" + "a".repeat(64), synced_to_chain: true });
  stub.getAutoBuyAlertBadge.mockResolvedValue({ active_count: 0, highest_severity: null });
  stub.getSubscriptionStatus.mockImplementation(() => new Promise(() => {}));
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url.pathname.startsWith("/api/")) return json(RAIL[url.pathname]?.() ?? []);
    const body = JSON.parse(init?.body ? String(init.body) : await (input as Request).text());
    return json(Array.isArray(body) ? body.map(chainAnswer) : chainAnswer(body));
  }));
});

afterEach(async () => {
  await act(async () => { await disconnect(wagmiConfig).catch(() => {}); });
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function until(what: string, ready: () => boolean) {
  for (let i = 0; i < 200 && !ready(); i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  expect(ready(), what).toBe(true);
}

async function type(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const button = (text: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent!.trim().startsWith(text));
async function click(text: string) {
  await until(`"${text}" can be clicked`, () => button(text)?.disabled === false);
  await act(async () => { button(text)!.click(); });
}

/** Opens the treasury's Stablecoin page from its menu, with `account` selected in the wallet, and fills in a send up to its check screen. */
async function fillInFromTreasury(account: `0x${string}`, atHome = () => {}) {
  wallet.accounts.splice(0, wallet.accounts.length, account);
  window.history.pushState({}, "", "/peers");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => { root.render(<App />); });
  const link = () => host.querySelector<HTMLAnchorElement>('nav a[href="/stablecoin"]');
  await until("the treasury menu links to the page", () => link() !== null);
  await act(async () => { link()!.click(); });
  await until("the page has its wallet", () => button("Send")?.disabled === false);
  atHome();
  await click("Send");
  await act(async () => { await connect(wagmiConfig, { connector: wagmiConfig.connectors[0] }); });
  await type(host.querySelector<HTMLTextAreaElement>("form textarea")!, RECIPIENT);
  await click("Next");
  await type(host.querySelector<HTMLInputElement>('form input[inputmode="decimal"]')!, "5");
  await click("Next");
}

// 5.00 is typed, for them to get, and BitCorn's fee goes on top: from the treasury too.
it("the treasury reaches the send form, and a send from its linked wallet reaches the wallet only from the check screen", async () => {
  await fillInFromTreasury(LINKED);
  await until("the check screen shows the whole address", () =>
    button("Send 5.02 USDC") !== undefined && host.querySelector(`form [data-address="${RECIPIENT}"]`)?.textContent === RECIPIENT);
  // The second click of a double click on "Next" lands on "Send": it must not send.
  await click("Send 5.02 USDC");
  await act(async () => { await new Promise((r) => setTimeout(r, 600)); });
  expect(walletSends).toEqual([]);
  await click("Send 5.02 USDC");
  await until("the wallet is asked to sign", () => walletSends.length > 0);
  expect(walletSends[0].from?.toLowerCase()).toBe(LINKED);
  expect(walletSends[0].to?.toLowerCase()).toBe(USDC_ADDRESS_BY_CHAIN[wagmiConfig.chains[0].id].toLowerCase());
  // The status call is a member's: the treasury has no subscription to read.
  expect(stub.getSubscriptionStatus).not.toHaveBeenCalled();
});

it("an account that is not the linked wallet is refused before any wallet prompt", async () => {
  await fillInFromTreasury(OTHER);
  await until("the refusal shows", () => /not your linked wallet.*Nothing was sent/s.test(host.textContent ?? ""));
  expect(walletSends).toEqual([]);
});

const paid = (block_number: number, recipient_address: string, block_made_at: number | null) => ({
  block_number, tx_hash: `0x${String(block_number).repeat(64)}`, log_index: 0, sender_address: LINKED, recipient_address, trade_ref: `0x${"d".repeat(64)}`, direction: "sent",
  amount_units_raw: "5020000", fee_units_raw: "12550", net_units_raw: "5007450", amount_human: "5.02", fee_human: "0.01",
  settled_at: Date.parse("2026-06-20T12:00:00Z"), discovered_at: Date.parse("2026-06-20T12:00:00Z"), block_made_at, // the node was off for days, and read them then
});
it("a payment has the day of its block, and one whose block nobody can date has none: never the day the node read it", async () => {
  vi.spyOn(RAIL, "/api/stablecoin/settlements").mockReturnValue({ settlements: [paid(8, OTHER, null), paid(7, RECIPIENT, Date.parse("2026-06-11T12:00:00Z"))], next_before_block: null });
  let list: string[] = [];
  await fillInFromTreasury(LINKED, () => { list = [...host.querySelectorAll(".pays li")].map((x) => x.textContent!); });
  expect(list.map((x) => /Jun \d+/.exec(x)?.[0])).toEqual([undefined, "Jun 11"]);
  await until("the check screen, though Base doesn't answer", () => button("Send 5.02 USDC") !== undefined);
  expect(host.textContent).toMatch(/You've paid this address once\. Last time they got [\d.]+, on Jun\s11/);
  expect(new Set(blocksAsked)).toEqual(new Set([8]));
});
