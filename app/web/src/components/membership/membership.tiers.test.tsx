// guards: money, trust, consent-text
// member-first-run-ui slice 4 — the Membership panel's auto-pay switch.
//
// R8: turning the switch off calls setAutoPay(false) — the member's opt-out:
// the node stops paying from its bitcoin — and re-reads the settings once, so
// the panel shows what the server now holds. And the S4 refusal line states
// the refused price as "$X (N sats)", not sats alone.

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
  setAutoPay: vi.fn(),
  getExchangeRate: vi.fn(),
  getPayFromNodeQuote: vi.fn(),
  getPayFromNodePending: vi.fn(),
  getCoinbaseOnrampUrl: vi.fn(),
}));
vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});

import SubscriptionPanel from "../SubscriptionPanel";
import { MEMBERSHIP_COPY as C } from "./membershipDescriptor";

const NOW = 1_790_000_000_000;
const DAY = 86_400_000;
const ADDR = "bc1qpinnedsubscriptionaddr000000000000zz";
const PUBKEY = "02" + "c".repeat(64);
const PRICE = 42_000;
const USD = 60_000; // → $25.20

const VERIFIED = { treasury_signature: "verified", treasury_signature_reason: null, treasury_pay_refusal: null };

const routingLapsed = () => ({
  applicable: true,
  member_pubkey: PUBKEY,
  current_tier: "routing_lapsed",
  paid_through: NOW - 35 * DAY,
  price_sats: PRICE,
  period_days: 30,
  deposit_address: ADDR,
  last_payment_at: NOW - 65 * DAY,
  last_payment_txid: "f".repeat(64),
  grace: { fresh_until: 0, worker_until: NOW - 5 * DAY, routing_until: NOW - 5 * DAY, close_at: NOW + 25 * DAY },
  ...VERIFIED,
});
const autoPay = (o: Record<string, unknown> = {}) => ({
  enabled: true, enabled_at: Math.floor((NOW - 3 * DAY) / 1000), last_acknowledged_price: PRICE, last_acknowledged_price_at: null,
  current_price: PRICE, price_change_pending: false, status_verification: "verified",
  status_verification_reason: null, price_refusal: null, active_alerts: [],
  badge: { active_count: 0, highest_severity: null },
  ...o,
});

let host: HTMLDivElement;
let root: Root;
let nowSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  nowSpy = vi.spyOn(Date, "now").mockReturnValue(NOW);
  stub.getNode.mockResolvedValue({ pubkey: PUBKEY });
  stub.getAutoPayConfig.mockResolvedValue(autoPay());
  stub.getAutoPayHistory.mockResolvedValue([]);
  stub.getExchangeRate.mockResolvedValue({ usd: USD, source: "coinbase", fetched_at: NOW - 60_000, age_ms: 60_000, state: "fresh" });
  stub.getPayFromNodePending.mockResolvedValue({ pending: null });
  stub.getPayFromNodeQuote.mockResolvedValue({ amount_sats: PRICE, deposit_address: ADDR, estimated_fee_sats: 1_234 });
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
async function panel(s: unknown) {
  stub.getSubscriptionStatus.mockResolvedValue(s);
  await act(async () => { root.render(React.createElement(MemoryRouter, null, React.createElement(SubscriptionPanel))); });
  await flush();
}
const norm = (t: string | null | undefined) => (t ?? "").replace(/\s+/g, " ");

describe("slice 4, R8 fixes", () => {
  it("the switch turns auto-pay off and reads the settings again, once", async () => {
    stub.setAutoPay.mockResolvedValue({});
    await panel(routingLapsed());
    stub.getAutoPayConfig.mockResolvedValue(autoPay({ enabled: false, enabled_at: null }));
    const toggle = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    await act(async () => { toggle.click(); });
    await flush();
    expect(stub.setAutoPay).toHaveBeenCalledWith(false);
    expect(stub.getAutoPayConfig).toHaveBeenCalledTimes(2);
    expect(norm(host.textContent)).toContain(C.switchOff);
  });

  it("the S4 auto-pay text is \"$X (N sats)\", not sats alone", async () => {
    stub.getAutoPayConfig.mockResolvedValue(autoPay({
      enabled: false, status_verification: "verified",
      price_refusal: { code: "price_above_cap", detail: "", price_sats: 90_000 },
    }));
    await panel(routingLapsed());
    const line = host.querySelector('.membership-switch [data-trust-state="S4_price_above_cap"]');
    expect(line, "setup: the S4 line renders").not.toBeNull();
    expect(norm(line!.textContent)).toContain("The subscription price, $54.00 (90,000 sats), is above the limit");
  });
});
