// guards: money
// drive-mode R45, ruling 1 (Q1): while a sent membership payment awaits
// confirmation, the dashboard banner shows an info strip with NO pay button,
// so it never asks for a second payment of money already sent. When the
// strip shows or hides is pendingPayment.test.ts's (pendingPaymentView, the
// rule the banner calls).
//
// ⚠ PRE-CHANGE RUN: red at 297429d — nothing read the marker.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import { MemoryRouter } from "react-router-dom";

vi.mock("qrcode", () => ({
  default: { toDataURL: vi.fn().mockResolvedValue("data:image/png;base64,AA==") },
}));

const stub = vi.hoisted(() => ({
  getNode: vi.fn(),
  getSubscriptionStatus: vi.fn(),
  getAutoPayConfig: vi.fn(),
  getAutoPayHistory: vi.fn(),
  getExchangeRate: vi.fn(),
  getPayFromNodeQuote: vi.fn(),
  getPayFromNodePending: vi.fn(),
}));
vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});

import MemberSubscriptionBanner from "./MemberSubscriptionBanner";

const NOW = 1_790_000_000_000;
const DAY = 86_400_000;
const ADDR = "bc1qpinnedsubscriptionaddr000000000000zz";
const PRICE = 42_000;
const TXID = "ab".repeat(32);
const PT = NOW - 35 * DAY; // paid_through of the lapsed fixtures

const VERIFIED = { treasury_signature: "verified", treasury_signature_reason: null, treasury_pay_refusal: null };

type Tier = "prepay" | "current" | "worker_lapsed" | "routing_lapsed" | "close_due";
const status = (tier: Tier, labels: Record<string, unknown> = VERIFIED, o: Record<string, unknown> = {}) => ({
  applicable: true,
  member_pubkey: "02" + "c".repeat(64),
  current_tier: tier,
  paid_through: PT,
  price_sats: PRICE,
  period_days: 30,
  deposit_address: ADDR,
  last_payment_at: null,
  last_payment_txid: null,
  grace: { fresh_until: 0, worker_until: NOW - 5 * DAY, routing_until: NOW - 5 * DAY, close_at: NOW + 25 * DAY },
  ...labels,
  ...o,
});
const PRE_PAUSE = (labels: Record<string, unknown> = VERIFIED) =>
  status("current", labels, { paid_through: NOW - DAY, grace: { fresh_until: 0, worker_until: NOW + 29 * DAY, routing_until: NOW + 29 * DAY, close_at: NOW + 59 * DAY } });
const marker = (o: Record<string, unknown> = {}) => ({
  pending: {
    amount_sats: PRICE,
    txid: TXID,
    sent_at: Math.floor(NOW / 1000) - 12 * 60, // 12 minutes ago
    origin: "manual",
    paid_through_at_write: PT,
    count: 1,
    ...o,
  },
});

const SENT_HEAD = "Payment sent, waiting for confirmation";
const SENT_BODY = "Your node sent 42,000 sats 12 minutes ago. It counts after its first confirmation, usually within an hour.";

let host: HTMLDivElement;
let root: Root;
let nowSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  nowSpy = vi.spyOn(Date, "now").mockReturnValue(NOW);
  stub.getNode.mockResolvedValue({ pubkey: "02" + "c".repeat(64) });
  stub.getAutoPayConfig.mockResolvedValue({
    enabled: false, enabled_at: null, last_acknowledged_price: null, last_acknowledged_price_at: null,
    current_price: PRICE, price_change_pending: false, status_verification: "verified",
    status_verification_reason: null, price_refusal: null, active_alerts: [],
    badge: { active_count: 0, highest_severity: null },
  });
  stub.getAutoPayHistory.mockResolvedValue([]);
  stub.getExchangeRate.mockResolvedValue({ usd: 60_000, source: "coinbase", fetched_at: NOW - 60_000, age_ms: 60_000, state: "fresh" });
  stub.getPayFromNodePending.mockResolvedValue(marker());
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  nowSpy.mockRestore();
});

async function flush() {
  for (let i = 0; i < 10; i++) await act(async () => { await Promise.resolve(); });
}
async function render(el: React.ReactElement) {
  await act(async () => { root.unmount(); });
  root = createRoot(host);
  await act(async () => { root.render(React.createElement(MemoryRouter, null, el)); });
  await flush();
}
const banner = (s: any) => render(React.createElement(MemberSubscriptionBanner, { status: s, usdRate: 60_000 }));
const text = () => (host.textContent ?? "").replace(/\s+/g, " ");
const tierBannerAction = () => host.querySelector(".member-sub-banner .member-sub-banner-action") as HTMLButtonElement | null;

describe("R45 waiting state — the dashboard banner", () => {
  const TIERS: Array<[string, () => any]> = [
    ["routing_lapsed", () => status("routing_lapsed")],
    ["close_due", () => status("close_due")],
    ["prepay", () => status("prepay")],
    ["current (pre-pause)", () => PRE_PAUSE()],
  ];

  it.each(TIERS)("%s: the waiting strip, and NO pay button", async (_n, s) => {
    stub.getPayFromNodePending.mockResolvedValue(marker({ paid_through_at_write: s().paid_through }));
    await banner(s());
    const strip = host.querySelector(".member-sub-banner") as HTMLElement;
    expect(strip).not.toBeNull();
    expect(strip.querySelector(".member-sub-banner-headline")?.textContent).toBe(SENT_HEAD);
    expect(strip.textContent?.replace(/\s+/g, " ")).toContain(SENT_BODY);
    expect(tierBannerAction(), "the strip offers no payment").toBeNull();
    expect(strip.querySelector("button")).toBeNull();
    expect(text()).not.toMatch(/Renew \$|Pay \$/);
  });
});
