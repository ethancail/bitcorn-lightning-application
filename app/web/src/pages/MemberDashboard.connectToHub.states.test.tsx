// guards: money, trust
// ConnectToHub at MemberDashboard's no-channel call site: what the member can
// submit and where the channel opens.
//
//   7a/7b — below the minimum capacity, or with an empty amount, the Connect
//           button is disabled (money: no open below the floor).
//   10/10b/10c — the open request's partner_socket is the address the
//           channel opens to (trust): with no typed address and no hub socket,
//           none is sent; a typed address is sent trimmed; with no typed
//           address and the hub's socket known, the hub's socket is sent.
//           These were pinned only by a snapshot's call log until the W4
//           test cull; they are explicit now.
//   11d/11e — the success card says whether a funding transaction exists
//           (money): with a txid, "Funding Transaction"; with none,
//           "Connection submitted" and no "Funding Transaction".
//
// The fee rate each option sends, the confirm gating and "nothing was sent"
// are pinned in components/firstRun/ConnectToHub.feePins.test.tsx and
// components/actionConfirm/confirmMachine.test.ts; the dialog's address row in
// components/actionConfirm/memberLayout.test.tsx.
//
// Harness: createRoot + act, vi.mock of the API client.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import { MemoryRouter, Routes, Route } from "react-router-dom";

const stub = vi.hoisted(() => ({
  getMemberStats: vi.fn(),
  getPendingChannels: vi.fn(),
  getMemberLiquidityStatus: vi.fn(),
  getExchangeRate: vi.fn(),
  getNodeBalances: vi.fn(),
  getSubscriptionStatus: vi.fn(),
  getTreasuryInfo: vi.fn(),
  getBitcornName: vi.fn(),
  getSwapLimits: vi.fn(),
  getMemberCosts: vi.fn(),
  openMemberChannel: vi.fn(),
  getFeeEstimates: vi.fn(),
}));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});
// Recharts + a live Coinbase fetch; irrelevant to ConnectToHub.
vi.mock("../components/BitcoinPriceGraph", () => ({ default: () => React.createElement("div") }));

import MemberDashboard from "./MemberDashboard";
import { feeEstimatesStub } from "../components/fees/feeEstimates.testutil";

const FEES = feeEstimatesStub({ economy: 1, normal: 5, priority: 15 });

const never = () => new Promise<never>(() => {});

const CHANNEL_LESS = {
  hub_pubkey: null,
  membership_status: "active",
  node_role: "member",
  is_peered_to_hub: false,
  keysend_enabled: false,
  lnd_live_read_ok: true,
  cert_expiry: null,
  treasury_channel: null,
  forwarded_fees: { total_sats: 0, last_24h_sats: 0, last_30d_sats: 0 },
};

const TREASURY_PUBKEY_FIXTURE = "03" + "c".repeat(64);
const HUB_SOCKET = "198.51.100.7:9735";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  // Past the first days; before that the page waits a moment for the membership.
  localStorage.setItem("bitcorn_getting_started", "over");
  stub.getMemberStats.mockResolvedValue(CHANNEL_LESS);
  stub.getPendingChannels.mockResolvedValue([]);
  stub.getMemberLiquidityStatus.mockResolvedValue(null);
  stub.getExchangeRate.mockResolvedValue({ usd: 60_000 });
  stub.getNodeBalances.mockResolvedValue({ onchain_sats: 0, lightning_sats: 0, total_sats: 0 });
  stub.getSubscriptionStatus.mockImplementation(never);
  stub.getTreasuryInfo.mockResolvedValue(null);
  stub.getBitcornName.mockResolvedValue({ bitcorn_name: "Green Acres", bitcorn_name_set_at: 1_790_000_000 });
  stub.getSwapLimits.mockImplementation(never);
  stub.getMemberCosts.mockImplementation(never);
  stub.openMemberChannel.mockImplementation(never);
  stub.getFeeEstimates.mockResolvedValue(FEES);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  for (const c of [...document.body.children]) c.remove();
});

async function flush() {
  for (let i = 0; i < 4; i++) {
    await act(async () => { await Promise.resolve(); });
  }
}

async function renderDashboard(): Promise<void> {
  await act(async () => {
    root.render(
      React.createElement(
        MemoryRouter,
        // The way there from another page. On the page itself the form opens when somebody asks for it (R-140).
        { initialEntries: ["/dashboard?focus=connection"] },
        React.createElement(
          Routes,
          null,
          React.createElement(Route, { path: "/dashboard", element: React.createElement(MemberDashboard) }),
        ),
      ),
    );
  });
  await flush();
}

const btn = (text: string): HTMLButtonElement | undefined =>
  [...document.body.querySelectorAll("button")].find((b) => b.textContent?.trim() === text) as HTMLButtonElement | undefined;

async function click(el: Element): Promise<void> {
  await act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await flush();
}

async function type(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush();
}

const sizeBox = () => host.querySelector("input[aria-label='Connection size in sats']") as HTMLInputElement;
const addressBox = () => host.querySelector(".connect-address input") as HTMLInputElement;
const challenge = () => document.body.querySelector("#action-confirm-challenge") as HTMLInputElement;

/** Open the modal and satisfy its typed challenge for `sats`. */
async function openAndConfirm(sats: string): Promise<void> {
  await click(btn("Connect to BitCorn →")!);
  await type(challenge(), sats);
  await click(btn("Connect")!);
}

/** The one open-channel request body sent. */
function sentBody(): Record<string, unknown> {
  expect(stub.openMemberChannel).toHaveBeenCalledTimes(1);
  return stub.openMemberChannel.mock.calls[0][0];
}

describe("ConnectToHub, the no-channel call site", () => {
  it("state 7a — below the minimum: the button is disabled", async () => {
    await renderDashboard();
    await type(sizeBox(), "50000");
    expect(btn("Connect to BitCorn →")!.disabled).toBe(true);
  });

  it("state 7b — an empty capacity: the box stays EMPTY and the button is disabled", async () => {
    await renderDashboard();
    await type(sizeBox(), "");
    expect(sizeBox().value).toBe("");
    expect(btn("Connect to BitCorn →")!.disabled).toBe(true);
  });

  it("state 10 — no typed address and no hub socket: no partner_socket is sent", async () => {
    await renderDashboard();
    await openAndConfirm("1000000");
    expect(sentBody().partner_socket).toBeUndefined();
  });

  it("state 10b — a typed address is sent, trimmed, as partner_socket", async () => {
    await renderDashboard();
    await type(addressBox(), " 203.0.113.5:9735 ");
    await openAndConfirm("1000000");
    expect(sentBody().partner_socket).toBe("203.0.113.5:9735");
  });

  it("state 10c — auto-connecting: the hub's socket is sent as partner_socket", async () => {
    stub.getTreasuryInfo.mockResolvedValue({ pubkey: TREASURY_PUBKEY_FIXTURE, socket: HUB_SOCKET });
    await renderDashboard();
    await openAndConfirm("1000000");
    expect(sentBody().partner_socket).toBe(HUB_SOCKET);
  });

  it("state 11d — success with a funding txid: \"Funding Transaction\"", async () => {
    stub.openMemberChannel.mockResolvedValue({ funding_txid: "ab".repeat(32) });
    await renderDashboard();
    await openAndConfirm("1000000");
    expect(document.body.textContent).toContain("Funding Transaction");
  });

  it("state 11e — success with no funding txid: \"Connection submitted\", and no \"Funding Transaction\"", async () => {
    stub.openMemberChannel.mockResolvedValue({});
    await renderDashboard();
    await openAndConfirm("1000000");
    expect(document.body.textContent).toContain("Connection submitted");
    expect(document.body.textContent).not.toContain("Funding Transaction");
  });
});
