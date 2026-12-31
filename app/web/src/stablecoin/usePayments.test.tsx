// guards: money
// catches: a payment that 50 newer ones pushed off the newest page missing from the warnings about paying twice, and
// shown as still on its way for good; and the list called whole over a gap.

import { act } from "react-dom/test-utils";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SettlementRow } from "./client";

const node = vi.hoisted(() => ({ rows: [] as { block_number: number; direction: string }[] }));
vi.mock("wagmi", () => ({ usePublicClient: () => undefined }));
vi.mock("./wagmi", () => ({ DEFAULT_CHAIN: { id: 8453 } }));
vi.mock("./client", () => ({
  stablecoinApi: {
    getSettlements: async ({ limit, below, withoutDust }: { limit: number; below?: SettlementRow; withoutDust?: boolean }) => {
      const under = node.rows.filter((r) => (!below || r.block_number < below.block_number) && !(withoutDust && r.direction === "received"));
      return { settlements: under.slice(0, limit), next_before_block: under.length > limit ? under[limit - 1].block_number : null };
    },
  },
}));

import { addPendingEntry, getPendingEntries } from "./pendingStore";
import { usePayments, type Payments } from "./usePayments";

const ME = "02" + "a".repeat(64), WALLET = "0x" + "a1".repeat(20), SELLER = "0x" + "c2".repeat(20);
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as const;
const row = (block: number, direction: "sent" | "received", units: string) => ({
  block_number: block, tx_hash: hash(block), log_index: 0, direction, trade_ref: hash(block), amount_units_raw: units, fee_units_raw: "0",
  recipient_address: direction === "sent" ? SELLER : WALLET, sender_address: direction === "sent" ? WALLET : SELLER, discovered_at: Date.now(), block_made_at: Date.now(),
});
const dust = (from: number, n: number) => Array.from({ length: n }, (_, i) => row(from + n - 1 - i, "received", "1"));

let page: Payments, root: Root;
function Page() { page = usePayments({ memberPubkey: ME, walletAddress: WALLET, contractState: null }); return null; }
beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  root = createRoot(document.createElement("div"));
});
afterEach(async () => { await act(async () => root.unmount()); });
const wait = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));

it("a payment under 300 tiny ones is known, and isn't on its way any more; the page itself shows the newest, and the older ones when asked", async () => {
  node.rows = [...dust(2, 300), row(1, "sent", "1002510000")];
  addPendingEntry(ME, { tx_hash: hash(1), submitted_at: 1, recipient_address: SELLER as `0x${string}`, amount_human: "1002.51", amount_units_raw: "1002510000", rpc_url: null, status: "submitted" });
  await act(async () => root.render(<Page />));
  await wait();
  expect([page.rows.length, page.known.filter((r) => r.direction === "sent").length, page.whole]).toEqual([50, 1, true]);
  expect([page.pending, getPendingEntries(ME)]).toEqual([[], []]);
  await act(async () => page.older!());
  await act(async () => page.older!());
  expect([page.rows.length, page.older]).toEqual([301, null]);
  // More than one reading holds came in at once: the older ones are asked for again, not shown under a gap.
  node.rows = [...dust(302, 60), ...node.rows] as typeof node.rows;
  await act(async () => page.refresh());
  await wait();
  expect([page.rows.length, page.older === null, page.whole]).toEqual([50, false, true]);
});
