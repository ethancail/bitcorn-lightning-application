// guards: money, logic
// catches: a page left open that goes on saying "Not paid yet" after the buyer paid, so the
// seller asks again and is paid twice; a list read for ever, or behind a hidden tab; and
// payments older than the newest 50 that can't be reached.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import { MemoryRouter } from "react-router-dom";

const stub = vi.hoisted(() => ({
  getNetworkPayments: vi.fn(),
  getContacts: vi.fn(),
  getExchangeRate: vi.fn(),
  getMemberStats: vi.fn(),
  createNetworkInvoice: vi.fn(),
}));
vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});

import Payments from "./Payments";

const row = (id: number, status: string) => ({
  id, payment_hash: `hash${id}`, direction: "receive", status, amount_sats: 5_000 + id, fee_sats: 0, amount_usd: null,
  memo: null, counterparty_pubkey: null, payment_request: `lnbc${id}`, created_at: 1_000 + id, settled_at: null, fee_state: "none",
});
/** What the node holds, newest first. */
let held: ReturnType<typeof row>[] = [];
let visibility = "visible";
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility as DocumentVisibilityState);
  stub.getNetworkPayments.mockImplementation(async ({ limit }: { limit: number }) => held.slice(0, limit));
  stub.getContacts.mockResolvedValue([]);
  stub.getExchangeRate.mockResolvedValue({ usd: null, state: "none", fetched_at: null });
  stub.getMemberStats.mockResolvedValue({ treasury_channel: { capacity_sats: 3_000_000, room_to_send_sats: 0, room_to_receive_sats: 1_900_000 } });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function open() {
  await act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(Payments, { title: "My Payments" }))); });
  await pass(0);
}
async function press(text: string) {
  const b = Array.from(host.querySelectorAll("button")).find((x) => x.textContent === text)!;
  await act(async () => { b.click(); });
  await pass(0);
}
const reads = () => stub.getNetworkPayments.mock.calls.length;
const request = () => host.querySelector(".invoice-display")!.textContent;

it("a request just made says it is paid once the node knows, and the reading stops there", async () => {
  held = [];
  await open();
  stub.createNetworkInvoice.mockImplementation(async () => {
    held = [row(1, "pending")];
    return { payment_hash: "hash1", payment_request: "lnbc1", amount_sats: 5_000, amount_usd: null };
  });
  const box = host.querySelector('input[aria-label="Amount"]') as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, "5000");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await press("Create Payment Request");
  expect(request()).not.toContain("Paid.");
  held = [row(1, "succeeded")];
  await pass(15_000);
  expect(request()).toContain("Paid.");
  const then = reads();
  await pass(120_000);
  expect(reads()).toBe(then);
});

it("a request opened from the list says so too, and a hidden tab reads nothing until it is seen again", async () => {
  held = [row(1, "pending")];
  await open();
  await act(async () => { (host.querySelector("tbody tr") as HTMLElement).click(); });
  held = [row(1, "succeeded")];
  visibility = "hidden";
  const before = reads();
  await pass(120_000);
  expect(reads()).toBe(before);
  visibility = "visible";
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  await pass(0);
  expect(request()).toContain("Paid.");
});

it("Show more reaches the older payments, a read by itself keeps them, and the button goes at the end", async () => {
  held = Array.from({ length: 70 }, (_, i) => row(70 - i, i === 0 ? "pending" : "succeeded"));
  const rows = () => host.querySelectorAll("tbody tr").length;
  await open();
  expect(rows()).toBe(50);
  stub.getNetworkPayments.mockRejectedValueOnce(new Error("503"));
  await press("Show more");
  expect(rows()).toBe(50);
  await press("Show more");
  expect(rows()).toBe(70);
  await pass(15_000);
  expect(rows()).toBe(70);
  expect(host.textContent).not.toContain("Show more");
});
