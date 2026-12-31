// guards: money, logic
// catches: the setup page saving what doesn't stand on it or was never read, saying "saved" of what wasn't, or
// coming back to a treasury that runs; and a live channel missing while another to the same member closes.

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
  setFeePolicy: vi.fn(),
  setCapitalPolicy: vi.fn(),
}));
vi.mock("./api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});
vi.mock("./pages/Dashboard", () => ({ default: () => null }));
vi.mock("./stablecoin/RailScope", () => ({ RailScope: ({ children }: { children: React.ReactNode }) => children }));

const FEE = { base_fee_msat: 1_000, fee_rate_ppm: 1_000, last_applied_at: 1 };
const CAPITAL = {
  min_onchain_reserve_sats: 300_000, max_deploy_ratio_ppm: 625_000, max_daily_loss_sats: 0,
  max_peer_capacity_sats: 300_000, max_daily_deploy_sats: 400_000,
};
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
const FEE_BOX = "Your fee in percent";
const SIZE_BOX = "The biggest channel in sats";
const box = (label: string) => document.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement | null;
async function type(label: string, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box(label), value);
    box(label)!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const outcome = () => document.querySelector("[data-outcome]")?.getAttribute("data-outcome") ?? null;
/** The node keeps what it is sent, as the API does. */
function newTreasury() {
  stub.getFeePolicy.mockResolvedValue(NEW_FEE);
  stub.setFeePolicy.mockImplementation(async (base_fee_msat: number, fee_rate_ppm: number) => {
    stub.getFeePolicy.mockResolvedValue({ base_fee_msat, fee_rate_ppm, last_applied_at: 1 });
    return { policy: {}, not_applied: [] };
  });
  stub.setCapitalPolicy.mockImplementation(async (patch: object) => {
    const saved = { ...(await stub.getCapitalPolicy()), ...patch };
    stub.getCapitalPolicy.mockResolvedValue(saved);
    return saved;
  });
}

it("a new treasury gets the page by itself; what stands on it is saved and nothing else, and it is gone", async () => {
  localStorage.setItem("bitcorn_setup_done", "1"); // left in this browser by a treasury that was here before
  newTreasury();
  await open("/");
  await type(FEE_BOX, "0.06");
  await type(SIZE_BOX, "5,000,000");
  await press(/^Save/);
  expect(stub.setFeePolicy.mock.calls).toEqual([[0, 600]]);
  expect(stub.setCapitalPolicy.mock.calls).toEqual([[{ max_peer_capacity_sats: 5_000_000, max_daily_deploy_sats: 5_000_000 }]]);
  expect(window.location.pathname).toBe("/dashboard");
  expect(box(FEE_BOX)).toBeNull();
});

it("nothing is saved for a fee or a size that can't be read or is out of range", async () => {
  newTreasury();
  await open("/");
  for (const [label, wrong, right] of [[FEE_BOX, "0,05", "0.05"], [FEE_BOX, "5", "0.05"], [FEE_BOX, "0", "0.05"], [SIZE_BOX, "$300", "300,000"], [SIZE_BOX, "99,999", "300,000"], [SIZE_BOX, "16,777,216", "300,000"]]) {
    await type(label, wrong);
    await press(/^Save/);
    await type(label, right);
  }
  expect(stub.setFeePolicy).not.toHaveBeenCalled();
  expect(stub.setCapitalPolicy).not.toHaveBeenCalled();
  await press(/^Save/);
  expect(stub.setFeePolicy.mock.calls).toEqual([[0, 500]]);
  expect(stub.setCapitalPolicy).not.toHaveBeenCalled(); // 300,000 is what the limits let through already
});

it("limits refused: nothing at all is saved, and the page says so", async () => {
  newTreasury();
  stub.setCapitalPolicy.mockRejectedValue(new Error("refused"));
  await open("/");
  await type(SIZE_BOX, "5000000");
  await press(/^Save/);
  expect(stub.setFeePolicy).not.toHaveBeenCalled();
  expect(outcome()).toBe("nothing");
});

it("the page says which half was saved, by what the node has and not by the answer that failed", async () => {
  newTreasury();
  stub.setFeePolicy.mockRejectedValue(new Error("down"));
  await open("/");
  await type(SIZE_BOX, "5000000");
  await press(/^Save/);
  expect(outcome()).toBe("limits only");
  // Saved, though the answer was an error: no channel took the fee yet.
  stub.setFeePolicy.mockImplementation(async (base_fee_msat: number, fee_rate_ppm: number) => {
    stub.getFeePolicy.mockResolvedValue({ base_fee_msat, fee_rate_ppm, last_applied_at: null });
    throw new Error("no channel took it");
  });
  await press(/^Save/);
  expect(stub.setCapitalPolicy).toHaveBeenCalledTimes(1);
  expect(window.location.pathname).toBe("/dashboard");
});

it("the fee is saved and the limits aren't: the page says that", async () => {
  newTreasury();
  await open("/");
  await type(SIZE_BOX, "5000000");
  stub.setCapitalPolicy.mockImplementation(async () => {
    stub.getFeePolicy.mockResolvedValue({ ...NEW_FEE, fee_rate_ppm: 500 }); // saved meanwhile in another window
    throw new Error("refused");
  });
  await press(/^Save/);
  expect(outcome()).toBe("fee only");
});

it("not read after a failed save: the page doesn't claim to know", async () => {
  newTreasury();
  await open("/");
  stub.setFeePolicy.mockRejectedValue(new Error("down"));
  stub.getFeePolicy.mockRejectedValue(new Error("down"));
  await press(/^Save/);
  expect(outcome()).toBe("unknown");
});

it("limits that couldn't be read: nothing can be saved until they are", async () => {
  newTreasury();
  stub.getCapitalPolicy.mockRejectedValue(new Error("down"));
  await open("/");
  expect(button(/^Save/)).toBeUndefined();
  stub.getCapitalPolicy.mockResolvedValue(CAPITAL);
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  await flush();
  await press(/^Save/);
  expect(stub.setFeePolicy.mock.calls).toEqual([[0, 500]]);
});

it.each([
  ["runs", () => stub.getFeePolicy.mockResolvedValue(FEE)],
  ["runs with a fee of 0", () => stub.getFeePolicy.mockResolvedValue({ ...NEW_FEE, last_applied_at: 1 })],
  ["didn't answer once", () => stub.getFeePolicy.mockRejectedValue(new Error("down"))],
])("a treasury that %s doesn't get the page, not at its old address either", async (_what, answer) => {
  answer();
  await open("/setup");
  expect(box(FEE_BOX)).toBeNull();
  expect(window.location.pathname).toBe("/dashboard");
});

it("Settings can be opened first; nothing is saved by that, and the next visit asks again", async () => {
  newTreasury();
  await open("/");
  await press(/^Open Settings/);
  expect(window.location.pathname).toBe("/settings");
  expect(stub.setFeePolicy).not.toHaveBeenCalled();
  await act(async () => root.unmount());
  host.remove();
  await open("/settings");
  expect(box(FEE_BOX)).not.toBeNull();
});

it("a live channel stays in the list while another to the same member closes", async () => {
  const peer = "02" + "b".repeat(64);
  stub.getContacts.mockResolvedValue([{ id: 1, pubkey: peer, name: "Smith Farm", tags: ["farmer"] }]);
  stub.getChannels.mockResolvedValue([{ channel_id: "9", peer_pubkey: peer, capacity_sat: 5_000_000, local_balance_sat: 4_000_000, remote_balance_sat: 1_000_000, active: 1, is_initiator: 1 }]);
  stub.getPendingChannels.mockResolvedValue([{ peer_pubkey: peer, capacity_sat: 1_000_000, status: "closing" }]);
  await open("/channels");
  expect([...document.querySelectorAll(".data-table .td-primary")].map((c) => c.textContent)).toEqual(["Smith Farm"]);
});
