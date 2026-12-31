// guards: money, logic
// catches: the setup wizard changing a setting nobody touched, confirming values it never read, or opening
// by itself after a failed read; and a live channel missing while another to the same member closes.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import App from "./App";

vi.hoisted(() => { localStorage.setItem("bitcorn_theme", "dark"); });

const never = () => new Promise<never>(() => {});
const stub = vi.hoisted(() => ({
  getNode: vi.fn(),
  getContacts: vi.fn(),
  getChannels: vi.fn(),
  getPendingChannels: vi.fn(),
  getExchangeRate: vi.fn(),
  getFeePolicy: vi.fn(),
  getCapitalPolicy: vi.fn(),
  getAutoBuyAlertBadge: vi.fn(),
  getTreasuryMetrics: vi.fn(),
  setFeePolicy: vi.fn(),
  setCapitalPolicy: vi.fn(),
}));
vi.mock("./api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});
vi.mock("./stablecoin/RailScope", () => ({ RailScope: ({ children }: { children: React.ReactNode }) => children }));

const FEE = { base_fee_msat: 1_000, fee_rate_ppm: 1_000, last_applied_at: 1 };
const CAPITAL = { min_onchain_reserve_sats: 300_000, max_deploy_ratio_ppm: 625_000, max_daily_loss_sats: 0 };
/** What a new node's database starts with (migrations 011 and 013). */
const NEW_FEE = { base_fee_msat: 0, fee_rate_ppm: 0, last_applied_at: null };

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.removeItem("bitcorn_setup_done");
  stub.getNode.mockResolvedValue({ node_role: "treasury", alias: "t", pubkey: "02" + "a".repeat(64), synced_to_chain: 1 });
  stub.getContacts.mockResolvedValue([]);
  stub.getChannels.mockResolvedValue([]);
  stub.getPendingChannels.mockResolvedValue([]);
  stub.getExchangeRate.mockResolvedValue({ usd: 100_000, state: "fresh", fetched_at: Date.now() });
  stub.getFeePolicy.mockResolvedValue(FEE);
  stub.getCapitalPolicy.mockResolvedValue(CAPITAL);
  stub.getAutoBuyAlertBadge.mockResolvedValue({ active_count: 0, highest_severity: null });
  stub.getTreasuryMetrics.mockResolvedValue({});
  stub.setFeePolicy.mockResolvedValue({ policy: FEE, not_applied: [] });
  stub.setCapitalPolicy.mockImplementation(never);
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => [] })));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0); }); };
async function open(path: string) {
  vi.useFakeTimers();
  window.history.pushState({}, "", path);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(React.createElement(App)));
  await flush();
}
const button = (text: RegExp) => [...document.querySelectorAll("button")].find((b) => b.textContent!.trim().match(text));
async function press(text: RegExp) {
  await act(async () => button(text)!.click());
  await flush();
}
const toReview = async () => { for (let i = 0; i < 3; i++) await press(/^Next/); };
/** Each amount on the review page, as it stands there. */
const review = () => [...document.querySelectorAll(".policy-card-value")].slice(1).map((v) => v.textContent);

it("the wizard, run again with nothing touched, shows and saves just what was saved", async () => {
  await open("/setup");
  await toReview();
  expect(review()).toEqual(["1,000msat", "1,000ppm", "300,000sats", "62.5%", "0sats"]);
  await press(/^Confirm/);
  expect(stub.setFeePolicy).toHaveBeenCalledWith(1_000, 1_000);
  expect(stub.setCapitalPolicy).toHaveBeenCalledWith(CAPITAL);
});

it("a saved rate of 0 stays 0", async () => {
  stub.getFeePolicy.mockResolvedValue({ ...FEE, fee_rate_ppm: 0 });
  await open("/setup");
  await toReview();
  await press(/^Confirm/);
  expect(stub.setFeePolicy).toHaveBeenCalledWith(1_000, 0);
});

it.each(["getFeePolicy", "getCapitalPolicy"] as const)("%s failed: nothing can be confirmed until it was read", async (read) => {
  const answer = await stub[read]();
  stub[read].mockRejectedValue(new Error("down"));
  localStorage.setItem("bitcorn_setup_done", "1");
  await open("/setup");
  await toReview();
  expect(button(/^Confirm/)).toBeUndefined();
  stub[read].mockResolvedValue(answer);
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  await toReview();
  await press(/^Confirm/);
  expect(stub.setCapitalPolicy).toHaveBeenCalledWith(CAPITAL);
});

it("a new treasury gets the wizard by itself, and can be set up", async () => {
  stub.getFeePolicy.mockResolvedValue(NEW_FEE);
  await open("/");
  expect(window.location.pathname).toBe("/setup");
  await toReview();
  await press(/^Confirm/);
  expect(stub.setFeePolicy.mock.calls[0][1]).toBeGreaterThan(0);
  expect(stub.setCapitalPolicy).toHaveBeenCalledWith(CAPITAL);
});

it.each(["getFeePolicy", "getTreasuryMetrics"] as const)("%s failed once: the wizard doesn't open by itself, and nothing is remembered as set up unread", async (read) => {
  stub[read].mockRejectedValue(new Error("down"));
  await open("/channels");
  expect(window.location.pathname).toBe("/channels");
  if (read === "getFeePolicy") expect(localStorage.getItem("bitcorn_setup_done")).toBeNull();
});

it("a live channel stays in the list while another to the same member closes", async () => {
  const peer = "02" + "b".repeat(64);
  stub.getContacts.mockResolvedValue([{ id: 1, pubkey: peer, name: "Smith Farm", tags: ["farmer"] }]);
  stub.getChannels.mockResolvedValue([{ channel_id: "9", peer_pubkey: peer, capacity_sat: 5_000_000, local_balance_sat: 4_000_000, remote_balance_sat: 1_000_000, active: 1, is_initiator: 1 }]);
  stub.getPendingChannels.mockResolvedValue([{ peer_pubkey: peer, capacity_sat: 1_000_000, status: "closing" }]);
  await open("/channels");
  expect([...document.querySelectorAll(".data-table .td-primary")].map((c) => c.textContent)).toEqual(["Smith Farm"]);
});
