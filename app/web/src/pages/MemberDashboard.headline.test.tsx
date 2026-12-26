// guards: money, consent-text
// PR 6 on the member dashboard, H2: the headline numbers are the member's own
// money, per DECLARED role. Farmer: the local balance, then room to receive;
// merchant: available to send, then the total; unknown: the balance, then room
// to receive. The room figures are P1's server figures (R27(1)), not the raw
// channel sides. No channel reads "—", never 0; an empty side is a real 0.
// J7 (P6-1): a missing lifetime-received field reads "—", never 0.
//
// Harness: createRoot + act, vi.mock of the API client; the chart is a marker.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import { MemoryRouter } from "react-router-dom";

const NOW = Date.now();

const stub = vi.hoisted(() => ({
  getMemberStats: vi.fn(),
  getPendingChannels: vi.fn(),
  getMemberLiquidityStatus: vi.fn(),
  getExchangeRate: vi.fn(),
  getNodeBalances: vi.fn(),
  getSubscriptionStatus: vi.fn(),
  getAutoPayConfig: vi.fn(),
  getTreasuryInfo: vi.fn(),
  getBitcornName: vi.fn(),
}));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});
vi.mock("../components/BitcoinPriceGraph", () => ({
  default: () => React.createElement("div", { className: "panel price-tile", "data-testid": "price-chart" }),
}));

import MemberDashboard from "./MemberDashboard";

const never = () => new Promise<never>(() => {});

const CHANNEL = {
  channel_id: "1",
  local_sats: 640_000,
  remote_sats: 360_000,
  capacity_sats: 1_000_000,
  is_active: true,
  // P1's figures (each side less a 10,000 reserve), which the farmer's room to
  // receive and the merchant's available to send show since drive-mode P2.
  room_to_send_sats: 630_000,
  room_to_receive_sats: 350_000,
  freshness: { updated_at_ms: NOW, age_seconds: 0, staleness: "fresh" },
};

const memberStats = (o: { channel?: typeof CHANNEL | null; active?: boolean; lifetime?: number | undefined } = {}) => {
  const channel = o.channel === null ? null : { ...(o.channel ?? CHANNEL), is_active: o.active ?? true };
  return {
    hub_pubkey: null,
    membership_status: "active_member",
    node_role: "member",
    is_peered_to_hub: true,
    keysend_enabled: false,
    lnd_live_read_ok: true,
    cert_expiry: null,
    treasury_channel: channel,
    forwarded_fees: { total_sats: 0, last_24h_sats: 0, last_30d_sats: 0 },
    ...("lifetime" in o ? (o.lifetime === undefined ? {} : { lifetime_received_sats: o.lifetime }) : { lifetime_received_sats: 2_468_000 }),
  };
};

const LOOP = { loopDaemonRunning: false, loopOutAvailable: false, loopInAvailable: false, loopOutTerms: null, loopInTerms: null };

/** What /api/liquidity/status returns: the declared role, with a
 *  classification only while the channel is active (SH9). */
const advisor = (channelRole: "merchant" | "farmer" | "unknown", active = true) => ({
  channelRole,
  classification: active && channelRole !== "unknown"
    ? { channelRole, state: "healthy", localPct: 64, remotePct: 36 }
    : null,
  recommendation: null,
  loopAvailability: LOOP,
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  stub.getMemberStats.mockResolvedValue(memberStats());
  stub.getPendingChannels.mockResolvedValue([]);
  stub.getExchangeRate.mockResolvedValue({ usd: 60_000 });
  stub.getNodeBalances.mockResolvedValue({ onchain_sats: 100_000, lightning_sats: 640_000, total_sats: 740_000 });
  stub.getSubscriptionStatus.mockImplementation(never);
  stub.getAutoPayConfig.mockImplementation(never);
  stub.getTreasuryInfo.mockResolvedValue(null);
  stub.getBitcornName.mockResolvedValue({ bitcorn_name: "Green Acres", bitcorn_name_set_at: 1 });
  stub.getMemberLiquidityStatus.mockResolvedValue(advisor("farmer"));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

async function renderDashboard() {
  await act(async () => {
    root.render(React.createElement(MemoryRouter, null, React.createElement(MemberDashboard)));
  });
  for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
}

const nums = () => [...host.querySelectorAll(".headline .hl-num")].map((e) => e.textContent);
const firstLabel = () => host.querySelector(".headline .hl-label")!.textContent;

describe("H2: the member's headline numbers, per declared role", () => {
  it("farmer: in your connection (the local balance), then room to receive (P1's figure)", async () => {
    await renderDashboard();
    expect(nums()).toEqual(["640,000", "350,000"]);
  });

  it("merchant: available to send (P1's figure), then the total", async () => {
    stub.getMemberLiquidityStatus.mockResolvedValue(advisor("merchant"));
    await renderDashboard();
    expect(nums()).toEqual(["630,000", "740,000"]);
    expect(firstLabel()).toBe("Available to send");
  });

  // Backlog e7a8ad2f80: nothing can be sent, so no amount is called available.
  it("merchant with the connection down: what is in it, not an amount available to send", async () => {
    stub.getMemberLiquidityStatus.mockResolvedValue(advisor("merchant", false));
    stub.getMemberStats.mockResolvedValue(memberStats({ active: false }));
    await renderDashboard();
    expect(nums()[0]).toBe("640,000");
    expect(firstLabel()).toBe("In your connection");
  });

  it("unknown role (P6-7): your balance, then room to receive (P1's figure, R33 finding 6)", async () => {
    stub.getMemberLiquidityStatus.mockResolvedValue(advisor("unknown"));
    await renderDashboard();
    expect(nums()).toEqual(["640,000", "350,000"]);
  });

  it("no channel (P6-7): \"—\", never 0", async () => {
    stub.getMemberStats.mockResolvedValue(memberStats({ channel: null }));
    await renderDashboard();
    expect(nums()[0]).toBe("—");
    expect(nums()).not.toContain("0");
  });

  it("an empty channel side is a real 0, shown as 0", async () => {
    stub.getMemberStats.mockResolvedValue(memberStats({
      channel: { ...CHANNEL, local_sats: 0, remote_sats: 1_000_000, room_to_send_sats: 0, room_to_receive_sats: 990_000 },
    }));
    await renderDashboard();
    expect(nums()).toEqual(["0", "990,000"]);
  });
});

describe("J7 (P6-1): the farmer's lifetime received", () => {
  const lifetime = () => host.querySelector('[data-testid="lifetime-received"]');

  it("a missing field reads \"—\", never 0", async () => {
    stub.getMemberStats.mockResolvedValue(memberStats({ lifetime: undefined }));
    await renderDashboard();
    expect(lifetime()!.textContent).toBe("—sats");
  });
});
