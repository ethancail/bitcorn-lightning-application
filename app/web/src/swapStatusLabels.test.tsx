// guards: consent-text
// A quoted swap has not started — the member starts it with Confirm — so the
// tracking panel says so: "Quote received. The top-up/withdrawal hasn't started
// yet." quote_created reaches both histories (swapService writes it on every
// quote, Loop In and Loop Out alike, until the swap poller expires it), so Top
// Up (RefillChannel) and Cash Out (WithdrawBitcoin) are both checked.
//
// app-test-cull W1 (2026-12-09): the history and technical-row status labels
// ("Quoted", "Complete", humanized unknown statuses), the raw-status absence
// checks and the statusBadge source scan were cut.
//
// Harness: the member pages, api stubbed.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import { MemoryRouter } from "react-router-dom";

vi.hoisted(() => {
  localStorage.setItem("bitcorn_theme", "dark");
});

const NOW = Date.now();
const never = () => new Promise<never>(() => {});

const stub = vi.hoisted(() => ({
  getMemberLiquidityStatus: vi.fn(),
  getMemberStats: vi.fn(),
  getExchangeRate: vi.fn(),
  getNodeBalances: vi.fn(),
  getNodeAddress: vi.fn(),
  getSwapHistory: vi.fn(),
  getSwap: vi.fn(),
}));

vi.mock("./api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});

import RefillChannel from "./pages/RefillChannel";
import WithdrawBitcoin from "./pages/WithdrawBitcoin";

const pk = (c: string) => "02" + c.repeat(64);

const swap = (id: string, swapType: "loop_in" | "loop_out", status: string) => ({
  id, created_at: NOW - 3_600_000, updated_at: NOW, node_pubkey: pk("a"), role: "member", swap_type: swapType,
  direction: swapType === "loop_in" ? "chain_to_lightning" : "lightning_to_chain", status, amount_sat: 250_000,
  max_fee_sat: null, quoted_fee_sat: 1_200, actual_fee_sat: null, destination_address: null, channel_id: "1",
  quote_expires_at: null, failure_reason: null, notes: null,
});

let host: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  stub.getMemberLiquidityStatus.mockResolvedValue(null);
  stub.getExchangeRate.mockResolvedValue({ usd: 60_000 });
  stub.getNodeBalances.mockResolvedValue({ onchain_sats: 2_000_000, lightning_sats: 0, total_sats: 2_000_000 });
  stub.getNodeAddress.mockImplementation(never);
  stub.getSwap.mockImplementation(never);
  stub.getMemberStats.mockResolvedValue({
    hub_pubkey: null, membership_status: "active", node_role: "member", is_peered_to_hub: true,
    keysend_enabled: false, lnd_live_read_ok: true, cert_expiry: null,
    treasury_channel: {
      channel_id: "1", local_sats: 500_000, remote_sats: 500_000, capacity_sats: 1_000_000,
      is_active: true, freshness: { updated_at_ms: NOW, age_seconds: 0, staleness: "fresh" },
    },
    forwarded_fees: { total_sats: 0, last_24h_sats: 0, last_30d_sats: 0 },
  });
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  host = null;
  root = null;
});

async function mount(C: React.ComponentType) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(React.createElement(MemoryRouter, null, React.createElement(C))); });
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return host;
}

// The tracking panel: an in-flight swap in the history opens it on mount, and
// quote_created counts as in flight (only completed/failed/expired end it).
function trackingPanel(el: HTMLElement) {
  const panel = [...el.querySelectorAll(".panel")].find((p) =>
    /Status$/.test(p.querySelector(".panel-title")?.textContent ?? ""));
  expect(panel, "the tracking panel renders").toBeDefined();
  return panel!;
}

for (const [page, C, swapType, sentence] of [
  ["Top Up (RefillChannel)", RefillChannel, "loop_in", "Quote received. The top-up hasn't started yet."],
  ["Cash Out (WithdrawBitcoin)", WithdrawBitcoin, "loop_out", "Quote received. The withdrawal hasn't started yet."],
] as const) {
  describe(`${page}: a quoted swap says it hasn't started`, () => {
    it("quote_created: the tracking panel says the swap hasn't started yet", async () => {
      stub.getSwapHistory.mockResolvedValue({ swaps: [swap("q", swapType, "quote_created")] });
      const panel = trackingPanel(await mount(C));
      expect(panel.textContent).toContain(sentence);
    });
  });
}
