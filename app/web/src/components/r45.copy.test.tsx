// guards: consent-text
// drive-mode R45 copy, Q4 (ruling 4), on the Settings subscription panel and
// the dashboard banner, rendered: when a payment counts. "Payment is detected
// within ~15 seconds" was false: the treasury credits at the first
// confirmation (detector.ts:111). Every reachable tier now says "Your payment
// counts after its first confirmation on the Bitcoin network, usually within
// an hour." Slice 4 (R8): the panel's worker_lapsed is reachable and included;
// the dashboard banner keeps REACHABLE (no worker_lapsed, R49).
//
// ⚠ PRE-CHANGE RUN: red at 297429d.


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

import SubscriptionPanel from "./SubscriptionPanel";
import MemberSubscriptionBanner from "./MemberSubscriptionBanner";

const NOW = 1_790_000_000_000;
const DAY = 86_400_000;
const ADDR = "bc1qpinnedsubscriptionaddr000000000000zz";
const PRICE = 42_000;
const USD = 60_000; // → $25.20

const VERIFIED = { treasury_signature: "verified", treasury_signature_reason: null, treasury_pay_refusal: null };
const UNSIGNED = { treasury_signature: "unsigned", treasury_signature_reason: null, treasury_pay_refusal: null };
const CHANGED = {
  treasury_signature: "verified",
  treasury_signature_reason: null,
  treasury_pay_refusal: { code: "deposit_address_changed", detail: "", pinned_address: ADDR, stated_address: "bc1qother000000000000" },
};
const LABELS: Record<string, Record<string, unknown>> = { verified: VERIFIED, unsigned: UNSIGNED, "S6 address changed": CHANGED };

type Tier = "prepay" | "current" | "worker_lapsed" | "routing_lapsed" | "close_due";
const status = (tier: Tier, labels: Record<string, unknown> = VERIFIED, o: { paid_through?: number; worker_until?: number } = {}) => ({
  applicable: true,
  member_pubkey: "02" + "c".repeat(64),
  current_tier: tier,
  paid_through: o.paid_through ?? NOW - 35 * DAY,
  price_sats: PRICE,
  period_days: 30,
  deposit_address: ADDR,
  last_payment_at: NOW - 65 * DAY,
  last_payment_txid: "f".repeat(64),
  grace: { fresh_until: 0, worker_until: o.worker_until ?? NOW - 5 * DAY, routing_until: NOW - 5 * DAY, close_at: NOW + 25 * DAY },
  ...labels,
});

/** Every member-reachable applicable render (ruling 7: no worker_lapsed). */
const REACHABLE: Array<{ name: string; s: (l: Record<string, unknown>) => any }> = [
  { name: "current (paid up)", s: (l) => status("current", l, { paid_through: NOW + 10 * DAY, worker_until: NOW + 40 * DAY }) },
  { name: "current (pre-pause, from P)", s: (l) => status("current", l, { paid_through: NOW - DAY, worker_until: NOW + 29 * DAY }) },
  { name: "prepay", s: (l) => status("prepay", l) },
  { name: "routing_lapsed", s: (l) => status("routing_lapsed", l) },
  { name: "close_due", s: (l) => status("close_due", l) },
];
/** The panel's reachable renders: worker_lapsed too (slice 4, R8). */
const PANEL_REACHABLE: typeof REACHABLE = [
  ...REACHABLE,
  { name: "worker_lapsed", s: (l) => status("worker_lapsed", l) },
];

const autoPay = (o: Record<string, unknown> = {}) => ({
  enabled: false, enabled_at: null, last_acknowledged_price: null, last_acknowledged_price_at: null,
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
  stub.getNode.mockResolvedValue({ pubkey: "02" + "c".repeat(64) });
  stub.getAutoPayConfig.mockResolvedValue(autoPay());
  stub.getAutoPayHistory.mockResolvedValue([]);
  stub.getExchangeRate.mockResolvedValue({ usd: USD, source: "coinbase", fetched_at: NOW - 60_000, age_ms: 60_000, state: "fresh" });
  stub.getPayFromNodePending.mockResolvedValue({ pending: null });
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
async function panel(s?: any) {
  if (s !== undefined) stub.getSubscriptionStatus.mockResolvedValue(s);
  await render(React.createElement(SubscriptionPanel));
}
const text = () => (host.textContent ?? "").replace(/\s+/g, " ");

const RENEW_ROW =
  "If you renew — recovery is fully in-app. Your payment counts after its first confirmation on the Bitcoin network, " +
  "usually within an hour. Then all paused services come back online, and your paid-through date advances by 30 days.";

describe("R45 copy", () => {
  describe("Q4 — when a payment counts", () => {
    it.each(["routing_lapsed", "close_due"] as const)("%s: the If-you-renew row says first confirmation, usually within an hour", async (tier) => {
      await panel(status(tier));
      expect(text()).toContain(RENEW_ROW);
    });

    it("no reachable tier claims ~15 seconds, verified or blocked (the panel's worker_lapsed included, R8)", async () => {
      for (const r of PANEL_REACHABLE) {
        for (const [name, labels] of Object.entries(LABELS)) {
          stub.getAutoPayConfig.mockResolvedValue(autoPay({ enabled: true, enabled_at: 1 }));
          await panel(r.s(labels));
          expect(text(), `${r.name}, ${name}: panel`).not.toMatch(/15 seconds|15–30 seconds/);
        }
      }
      for (const r of REACHABLE) {
        for (const [name, labels] of Object.entries(LABELS)) {
          await render(React.createElement(MemberSubscriptionBanner, { status: r.s(labels), usdRate: USD }));
          expect(text(), `${r.name}, ${name}: banner`).not.toMatch(/15 seconds/);
        }
      }
    });
  });
});
