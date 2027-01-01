// guards: money
// catches: dollars typed into one of the treasury's sats boxes becoming that many sats: a swap,
// a channel, or a limit saved ("$300" was 300 sats, "300000.50" was 30,000,050); or 62.5% saved as 625, or a fee of 0.05% as 5 ppm;
// or "5.5" in a box that takes whole numbers saved as 55.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import { feeEstimatesStub } from "./components/fees/feeEstimates.testutil";
import App from "./App";

vi.hoisted(() => { localStorage.setItem("bitcorn_theme", "dark"); });

const never = () => new Promise<never>(() => {});
const MERCHANT = "02" + "b".repeat(64);
const POLICY = {
  min_onchain_reserve_sats: 100_000, max_deploy_ratio_ppm: 800_000, max_peer_capacity_sats: 5_000_000, max_pending_opens: 2,
  peer_cooldown_minutes: 60, max_expansions_per_day: 3, max_daily_deploy_sats: 10_000_000, max_daily_loss_sats: 5_000,
};

const stub = vi.hoisted(() => ({
  getNode: vi.fn(),
  getContacts: vi.fn(),
  getPendingChannels: vi.fn(),
  getExchangeRate: vi.fn(),
  getFeeEstimates: vi.fn(),
  getFeePolicy: vi.fn(),
  getCapitalPolicy: vi.fn(),
  getAutoBuyAlertBadge: vi.fn(),
  setFeePolicy: vi.fn(),
  setCapitalPolicy: vi.fn(),
  adminSwapList: vi.fn(),
  adminLoopOutQuote: vi.fn(),
  treasuryOpenChannel: vi.fn(),
}));
vi.mock("./api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});
vi.mock("./stablecoin/RailScope", () => ({ RailScope: ({ children }: { children: React.ReactNode }) => children }));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.setItem("bitcorn_setup_done", "1");
  stub.getNode.mockResolvedValue({ node_role: "treasury", alias: "t", pubkey: "02" + "a".repeat(64), synced_to_chain: true });
  stub.getContacts.mockResolvedValue([{ id: 1, pubkey: MERCHANT, name: "Merchant1", tags: [] }]);
  stub.getPendingChannels.mockResolvedValue([]);
  stub.getExchangeRate.mockResolvedValue({ usd: 100_000, state: "fresh", fetched_at: Date.now() });
  stub.getFeeEstimates.mockResolvedValue(feeEstimatesStub({ economy: 2, normal: 4, priority: 9 }));
  stub.getFeePolicy.mockResolvedValue({ base_fee_msat: 0, fee_rate_ppm: 500 });
  stub.getCapitalPolicy.mockResolvedValue(POLICY);
  stub.getAutoBuyAlertBadge.mockResolvedValue({ active_count: 0, highest_severity: null });
  stub.adminSwapList.mockResolvedValue({ swaps: [] });
  for (const send of [stub.setFeePolicy, stub.setCapitalPolicy, stub.adminLoopOutQuote, stub.treasuryOpenChannel]) send.mockImplementation(never);
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => [] })));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
async function open(path: string) {
  window.history.pushState({}, "", path);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(React.createElement(App)));
  await flush();
}
const box = (label: string) => document.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
async function type(label: string, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box(label), value);
    box(label).dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const button = (text: RegExp) => [...document.querySelectorAll("button")].find((b) => b.textContent!.trim().match(text))!;
async function press(text: RegExp) {
  await act(async () => button(text).click());
  await flush();
}

it("the swap: no quote is asked for dollars; for sats it is", async () => {
  await open("/swaps");
  await type("Amount", "$300,000");
  await press(/^Get Quote/);
  expect(stub.adminLoopOutQuote).not.toHaveBeenCalled();
  expect(box("Amount").value).toBe("$300,000");
  await type("Amount", "300,000");
  await press(/^Get Quote/);
  expect(stub.adminLoopOutQuote).toHaveBeenCalledWith({ amount_sat: 300_000 });
});

it("the treasury's channel: dollars don't reach the confirmation; sats do", async () => {
  const label = "Channel Capacity (sats)";
  const confirmation = () => document.querySelector("#action-confirm-challenge");
  await open("/channels");
  await press(/^New Channel/);
  await press(/^Merchant1/);
  await type(label, "300000.50");
  await press(/sat channel/);
  expect(confirmation()).toBeNull();
  expect(box(label).value).toBe("300000.50");
  await type(label, "300000");
  await press(/sat channel/);
  expect(confirmation()).not.toBeNull();
});

it("the limits: nothing is saved while dollars stand in one, also when another was changed", async () => {
  await open("/settings");
  await press(/^Min On-Chain Reserve/);
  await type("Max Pending Opens", "4");
  await type("Max Daily Loss", "$50");
  await press(/^Save Changes/);
  expect(stub.setCapitalPolicy).not.toHaveBeenCalled();
  expect(box("Max Daily Loss").value).toBe("$50");
  await type("Max Daily Loss", "50,000");
  await press(/^Save Changes/);
  expect(stub.setCapitalPolicy).toHaveBeenCalledWith({ ...POLICY, max_pending_opens: 4, max_daily_loss_sats: 50_000 });
});

it("the limits: Cancel takes the dollars away, and the limit is what it was", async () => {
  await open("/settings");
  await press(/^Min On-Chain Reserve/);
  await type("Max Daily Loss", "$50");
  await press(/^Cancel/);
  await press(/^Max Daily Loss/);
  expect(box("Max Daily Loss").value).toBe("5,000");
  await type("Max Pending Opens", "4");
  await press(/^Save Changes/);
  expect(stub.setCapitalPolicy).toHaveBeenCalledWith({ ...POLICY, max_pending_opens: 4 });
});

it("the share in percent: 62.5 is saved as 62.5, and what can't be read holds back every other change", async () => {
  await open("/settings");
  await press(/^Max Deploy Ratio/);
  await type("Max Pending Opens", "4");
  for (const wrong of ["62,5", "625", ""]) {
    await type("Max Deploy Ratio", wrong);
    await press(/^Save Changes/);
  }
  expect(stub.setCapitalPolicy).not.toHaveBeenCalled();
  await type("Max Deploy Ratio", "62.5");
  await press(/^Save Changes/);
  expect(stub.setCapitalPolicy).toHaveBeenCalledWith({ ...POLICY, max_pending_opens: 4, max_deploy_ratio_ppm: 625_000 });
});

it("the fee in percent: 0.06 is saved as 0.06%, and what can't be read holds back the fixed amount too", async () => {
  await open("/settings");
  await press(/^Fee Rate/);
  await type("Base Fee", "7");
  for (const wrong of ["0,06", "101", ""]) {
    await type("Fee Rate", wrong);
    await press(/^Save Changes/);
    expect(stub.setFeePolicy).not.toHaveBeenCalled();
  }
  await type("Fee Rate", "0.06");
  await press(/^Save Changes/);
  expect(stub.setFeePolicy).toHaveBeenCalledWith(7, 600);
});

it("the whole numbers: 5.5 is never saved as 55 and holds back every other change; 1,500 is 1500, and an emptied box is 0", async () => {
  await open("/settings");
  await press(/^Max Pending Opens/);
  await type("Max Daily Loss", "50,000");
  for (const label of ["Max Pending Opens", "Peer Cooldown", "Max Opens Per Day"]) {
    for (const wrong of ["5.5", "5,5", "-5"]) {
      await type(label, wrong);
      expect(box(label).value).toBe(wrong);
      await press(/^Save Changes/);
    }
    await type(label, "12");
  }
  expect(stub.setCapitalPolicy).not.toHaveBeenCalled();
  await type("Peer Cooldown", "1,500");
  await type("Max Opens Per Day", "");
  await press(/^Save Changes/);
  expect(stub.setCapitalPolicy).toHaveBeenCalledWith({
    ...POLICY, max_daily_loss_sats: 50_000, max_pending_opens: 12, peer_cooldown_minutes: 1_500, max_expansions_per_day: 0,
  });
});

it("the fee's fixed amount: 5.5 is never saved as 55 and holds back the rate too; Cancel takes it away", async () => {
  await open("/settings");
  await press(/^Base Fee/);
  await type("Fee Rate", "0.06");
  await type("Base Fee", "5.5");
  await press(/^Save Changes/);
  expect(stub.setFeePolicy).not.toHaveBeenCalled();
  await press(/^Cancel/);
  await press(/^Fee Rate/);
  await type("Fee Rate", "0.06");
  await press(/^Save Changes/);
  expect(stub.setFeePolicy).toHaveBeenCalledWith(0, 600);
});
