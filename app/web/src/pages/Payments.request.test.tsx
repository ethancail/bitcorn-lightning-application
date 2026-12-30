// guards: money
// catches: dollars typed into a box that counts sats becoming that many sats
// ("$300" made a request for 300 sats, "300.50" one for 30,050).

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import { MemoryRouter } from "react-router-dom";
import { notSatsLine } from "../components/amount/satsBox";

const HUB = "02" + "b".repeat(64);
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

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  stub.getNetworkPayments.mockResolvedValue([]);
  stub.getContacts.mockResolvedValue([]);
  stub.getExchangeRate.mockResolvedValue({ usd: 100_000, state: "fresh", fetched_at: Date.now() });
  stub.getMemberStats.mockResolvedValue({
    hub_pubkey: HUB,
    treasury_channel: { capacity_sats: 3_000_000, room_to_send_sats: 1_000_000, room_to_receive_sats: 1_900_000 },
  });
  stub.createNetworkInvoice.mockResolvedValue({ payment_request: "lnbc1", amount_usd: null });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

async function open() {
  await act(async () => {
    root.render(React.createElement(MemoryRouter, null, React.createElement(Payments, { title: "Payments" })));
  });
  for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
}
const box = () => host.querySelector('input[aria-label="Amount"]') as HTMLInputElement;
async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box(), value);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function create() {
  const b = Array.from(host.querySelectorAll("button")).find((x) => x.textContent === "Create Payment Request")!;
  await act(async () => { b.click(); });
}
const asked = () => stub.createNetworkInvoice.mock.calls.map(([p]) => p.amount_sats);

it.each(["$300", "300.50", "$1,500.00"])("%s: no request is made, and it stays as typed", async (typed) => {
  await open();
  await type(typed);
  await create();
  expect(asked()).toEqual([]);
  expect(box().value).toBe(typed);
});

it("sats with commas or spaces make the request, also after dollars were typed", async () => {
  await open();
  await type("$300");
  await type("300 000");
  await create();
  expect(asked()).toEqual([300_000]);
});

it("what the dollars are in sats, and no figure where there is none to give", () => {
  expect(notSatsLine("$1,500.50", 100_000)).toMatch(/\$1,500\.50 is about 1,500,500 sats/);
  for (const [typed, price] of [["$300", null], ["$", 100_000], ["1.2.3", 100_000], ["0.00000300", 100_000]] as const) {
    expect(notSatsLine(typed, price)).not.toMatch(/about/);
  }
});
