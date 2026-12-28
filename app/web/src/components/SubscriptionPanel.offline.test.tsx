// guards: money, consent-text
// The Membership panel while BitCorn can't be read.
// catches: an address or an amount in front of somebody who has paid, or before
// they said that they haven't.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import { MemoryRouter } from "react-router-dom";

const toDataURL = vi.hoisted(() => vi.fn().mockResolvedValue("data:image/png;base64,AA=="));
vi.mock("qrcode", () => ({ default: { toDataURL } }));
const stub = vi.hoisted(() => ({
  getNode: vi.fn(async () => ({ pubkey: "02" + "c".repeat(64) })),
  getSubscriptionStatus: vi.fn(),
  getAutoPayConfig: vi.fn(async () => null),
  getAutoPayHistory: vi.fn(async () => ({ alerts: [] })),
  getExchangeRate: vi.fn(async () => { throw new Error("no rate"); }),
}));
vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});
import SubscriptionPanel from "./SubscriptionPanel";

const ADDR = "bc1q" + "d".repeat(38);
const at = Date.now() - 3_600_000;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  toDataURL.mockClear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

async function shows(body: object) {
  stub.getSubscriptionStatus.mockRejectedValue(
    Object.assign(new Error("treasury_unreachable"), { status: 503, code: "treasury_unreachable", body }),
  );
  await act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(SubscriptionPanel))); });
  for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
}
const address = () => host.querySelector(".sub-panel-hold > .sub-panel .sub-deposit-address")?.textContent?.replace(/\s/g, "") ?? null;
const text = () => host.textContent ?? "";

it("run out: the address and the amount only after the member says they haven't paid", async () => {
  await shows({ offline: { state: "renew", paid_through: at, deposit_address: ADDR, price_sats: 42_000, period_days: 30, checked_at: at } });
  expect(address()).toBeNull();
  expect(text()).not.toContain("42,000");
  expect(text()).toContain("If you've already paid, don't pay again.");
  await act(async () => { [...host.querySelectorAll("button")].find((b) => /haven't paid/.test(b.textContent ?? ""))!.click(); });
  expect(address()).toBe(ADDR);
  expect(text()).toContain("Send exactly 42,000 sats");
  expect(text()).toContain("don't pay again");
  expect(toDataURL.mock.calls.map((c) => c[0])).toEqual([expect.stringContaining("amount=0.00042")]);
});

it.each([
  ["still checking for payments", { answered: true }, "Don't pay until it's done."],
  ["a payment on its way", { offline: { state: "waiting", sent: true, amount_sats: 50_000, sent_at: at } }, "don't pay again"],
  ["a payment that may be", { offline: { state: "waiting", sent: false, amount_sats: null, sent_at: at } }, "don't pay again"],
  ["paid up", { offline: { state: "paid_up", paid_through: at, checked_at: at } }, "nothing to pay now"],
  ["not known", { offline: { state: "ask", checked_at: at } }, "don't pay again"],
])("%s: says so, and offers no way to pay", async (_, body, said) => {
  await shows(body);
  expect(text()).toContain(said);
  expect(address()).toBeNull();
  expect([...host.querySelectorAll("button")].filter((b) => /haven't paid|Renew/.test(b.textContent ?? ""))).toEqual([]);
});
