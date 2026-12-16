// guards: money
// R35: Top Up's gauge reads room to send, as Payments' does (R34 item 5), so
// the two pages show the same "N% available to send" for one channel, and Top
// Up's after-figure is the projection of the amount being added.
//
// app-test-cull W1 (2026-12-09): the SH8/SH8a/R2 "local" wording scans and
// rendered-wording checks were cut. The projections they also read stay
// covered: Payments.capacity.test.tsx (After send), Payments.requestGauge
// (After receive), WithdrawBitcoin.gauge (Cash Out's share), and
// MemberDashboard.figures (the unknown-role split).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import { MemoryRouter } from "react-router-dom";

const NOW = Date.now();
const never = () => new Promise<never>(() => {});

const stub = vi.hoisted(() => ({
  getBitcornName: vi.fn(),
  getMemberLiquidityStatus: vi.fn(),
  getSubscriptionStatus: vi.fn(),
  getPendingChannels: vi.fn(),
  getMemberStats: vi.fn(),
  getExchangeRate: vi.fn(),
  getNodeBalances: vi.fn(),
  getTreasuryInfo: vi.fn(),
  getSwapHistory: vi.fn(),
  getSwapLimits: vi.fn(),
  getNetworkPayments: vi.fn(),
  syncSettlements: vi.fn(),
  decodeInvoice: vi.fn(),
  getContacts: vi.fn(),
}));

vi.mock("./api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});
vi.mock("./components/BitcoinPriceGraph", () => ({ default: () => null }));

import RefillChannel from "./pages/RefillChannel";
import Payments from "./pages/Payments";

const stats = (localSats: number) => ({
  hub_pubkey: null, membership_status: "active", node_role: "member", is_peered_to_hub: true,
  keysend_enabled: false, lnd_live_read_ok: true, cert_expiry: null,
  treasury_channel: {
    channel_id: "1", local_sats: localSats, remote_sats: 1_000_000 - localSats, capacity_sats: 1_000_000,
    // Room equal to the balances (no reserves), so a gauge on either figure
    // reads the same here; this file checks wording. Payments' and Top Up's
    // gauges read room to send (R34 item 5, R35; the R35 test below and
    // Payments.capacity.test.tsx tell them apart).
    room_to_send_sats: localSats, room_to_receive_sats: 1_000_000 - localSats,
    is_active: true, freshness: { updated_at_ms: NOW, age_seconds: 0, staleness: "fresh" },
  },
  forwarded_fees: { total_sats: 0, last_24h_sats: 0, last_30d_sats: 0 },
});
const LOOP = { loopDaemonRunning: false, loopOutAvailable: false, loopInAvailable: false, loopOutTerms: null, loopInTerms: null };
const status = (role: "merchant" | "farmer" | "unknown") => ({
  channelRole: role, classification: null, recommendation: null, loopAvailability: LOOP,
});

let host: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  stub.getBitcornName.mockResolvedValue({ bitcorn_name: "Green Acres", bitcorn_name_set_at: 1 });
  stub.getSubscriptionStatus.mockImplementation(never);
  stub.getPendingChannels.mockResolvedValue([]);
  stub.getExchangeRate.mockResolvedValue({ usd: 60_000 });
  stub.getNodeBalances.mockResolvedValue({ onchain_sats: 2_000_000, lightning_sats: 0, total_sats: 2_000_000 });
  stub.getTreasuryInfo.mockResolvedValue(null);
  stub.getSwapHistory.mockResolvedValue({ swaps: [] });
  // GET /api/swaps/limits at the env defaults, as the server returns them
  // since drive-mode P1 item 6 (the pages read their swap limits from it).
  stub.getSwapLimits.mockResolvedValue({ loop_available: true, loop_out: { min_sats: 250_000, max_sats: 2_000_000, daily_max_sats: 5_000_000, daily_remaining_sats: 5_000_000, available_now_sats: 600_000 }, loop_in: { min_sats: 100_000, max_sats: 3_000_000, daily_max_sats: 5_000_000, daily_remaining_sats: 5_000_000 } });
  stub.getNetworkPayments.mockResolvedValue([]);
  stub.syncSettlements.mockResolvedValue({});
  stub.getContacts.mockResolvedValue([]);
  stub.decodeInvoice.mockResolvedValue({ tokens: 100_000, destination: "02" + "b".repeat(64), description: "", expires_at: null });
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  host = null;
  root = null;
});

async function mount(C: React.ComponentType<any>, props: Record<string, unknown> = {}) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(React.createElement(MemoryRouter, null, React.createElement(C, props))); });
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return host;
}

async function settle(ms = 0) {
  await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
  for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

// R35: Top Up's gauge reads room to send, as Payments' does (R34 item 5), so
// the two pages say the same "N% available to send" for one channel. The
// fixture tells the figures apart: local 600,000 (60%), room to send 570,000
// (57%) of 1,000,000.
describe("R35: Top Up and Payments show the same percentage for the same channel", () => {
  const ROOM_APART = () => {
    const s = stats(600_000);
    return { ...s, treasury_channel: { ...s.treasury_channel, room_to_send_sats: 570_000, room_to_receive_sats: 380_000 } };
  };
  const pct = (el: Element, re: RegExp) => (el.textContent ?? "").replace(/\s+/g, " ").match(re)?.slice(1) ?? null;

  async function unmount() {
    await act(async () => root!.unmount());
    host!.remove();
    root = null;
    host = null;
  }

  // Drive-mode P3, R40(7): Payments' "available to send" gauge is now on the
  // Pay tab only (the Request tab shows room to receive), so the parity is
  // checked there, and Top Up's after-figure is pinned on its own.
  it("the current figure matches Payments' Pay tab, 57%; Top Up's after-figure for 250,000 is 57% → 82%", async () => {
    stub.getMemberStats.mockResolvedValue(ROOM_APART());
    stub.getMemberLiquidityStatus.mockResolvedValue(status("merchant"));

    const topUp = await mount(RefillChannel);
    const topUpNow = pct(topUp, /(\d+)% available to send/);
    const topUpAfter = pct(topUp, /After top up: (\d+)% → (\d+)% available to send/);
    await unmount();

    const payments = await mount(Payments, { title: "Payments" });
    const tab = [...payments.querySelectorAll("button")].find((b) => b.textContent === "Send a Payment")!;
    await act(async () => { tab.click(); });
    await settle();
    const paymentsNow = pct(payments, /(\d+)% available to send/);

    expect(paymentsNow, "Payments' Pay tab renders its gauge").toEqual(["57"]);
    expect(topUpNow, "Top Up's gauge = Payments' gauge").toEqual(paymentsNow);
    expect(topUpAfter).toEqual(["57", "82"]);
  });
});
