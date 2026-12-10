// guards: consent-text
// Membership-gating, the member's copy about their connection and its money
// (spec §2 M2; L2; T3). Tier 3 issues no close
// (app/api/src/subscription/tier3Scheduler.ts returns would_close and calls
// nothing), so neither lapsed tier may claim or imply one; the "still open,
// balance unchanged" sentences render only while Tier 3 can't close; and the
// banner's restore ask is dollars first, the sats beside them.
//
// ⚠ THE STRINGS ARE HARDCODED HERE, not imported from the descriptor: a test
// that imports the constant it checks cannot notice the constant changing.
//
// Harness: SubscriptionPanel.p2.test.tsx's (createRoot + act, no RTL).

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
}));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});

import SubscriptionPanel from "./SubscriptionPanel";
import { bannerFor } from "./subscriptionBanner";

const DAY = 86_400_000;
const NOW = 1_790_000_000_000;

let host: HTMLDivElement;
let root: Root;
let nowSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  nowSpy = vi.spyOn(Date, "now").mockReturnValue(NOW);
  stub.getNode.mockResolvedValue({ pubkey: "02" + "c".repeat(64) });
  stub.getAutoPayConfig.mockResolvedValue({
    enabled: false, enabled_at: null, last_acknowledged_price: null, last_acknowledged_price_at: null,
    current_price: 50_000, price_change_pending: false, active_alerts: [],
    badge: { active_count: 0, highest_severity: null },
  });
  stub.getAutoPayHistory.mockResolvedValue({ alerts: [] });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  nowSpy.mockRestore();
});

async function settle() {
  for (let i = 0; i < 8; i++) await act(async () => { await Promise.resolve(); });
}

const routingLapsed = () => {
  const paidThrough = NOW - 35 * DAY;
  return {
    applicable: true,
    member_pubkey: "02" + "c".repeat(64),
    current_tier: "routing_lapsed",
    paid_through: paidThrough,
    price_sats: 50_000,
    period_days: 30,
    deposit_address: "bc1q" + "d".repeat(38),
    last_payment_at: paidThrough - 30 * DAY,
    last_payment_txid: "f".repeat(64),
    open_channel_allowed: false,
    grace: { fresh_until: 0, worker_until: paidThrough + 30 * DAY, routing_until: paidThrough + 30 * DAY, close_at: paidThrough + 60 * DAY },
    // The labels this node's status proxy always sets: verified and payable. A
    // status without them is not verified, and the panel then asks for no
    // payment (G3 extension; payBlockedHides.test.tsx).
    treasury_signature: "verified", treasury_signature_reason: null, treasury_pay_refusal: null,
  };
};

// ─── L2 — no close claim ──────────────────────────────────────────────────

const CLOSE_CLAIM = /clos(e|ed|es|ing)|halt|scheduler|queued|cooperativ/i;

describe("L2 — neither lapsed tier claims a channel close", () => {
  async function panelText(status: unknown) {
    stub.getSubscriptionStatus.mockResolvedValue(status);
    await act(async () => {
      root.render(React.createElement(MemoryRouter, null, React.createElement(SubscriptionPanel)));
    });
    await settle();
    const text = host.textContent ?? "";
    await act(async () => { root.render(React.createElement("div")); });
    return text;
  }
  const closeDue = () => ({ ...routingLapsed(), current_tier: "close_due", paid_through: NOW - 65 * DAY });
  const banner = (s: unknown) => {
    const d = bannerFor(s as any, NOW);
    if (!d.render) throw new Error("no banner");
    return d;
  };

  it("routing_lapsed: the panel and the banner make no close/halt/scheduler/queued claim", async () => {
    const text = await panelText(routingLapsed());
    expect(text).toContain("Your membership is overdue"); // it rendered the tier
    expect(text).not.toMatch(CLOSE_CLAIM);
    const d = banner(routingLapsed());
    expect(`${d.headline} ${d.body} ${d.actionLabel}`).not.toMatch(CLOSE_CLAIM);
  });

  it("close_due: the panel and the banner make no close/halt/scheduler/queued claim", async () => {
    const text = await panelText(closeDue());
    expect(text).toContain("Your membership is overdue");
    expect(text).not.toMatch(CLOSE_CLAIM);
    const d = banner(closeDue());
    expect(`${d.headline} ${d.body} ${d.actionLabel}`).not.toMatch(CLOSE_CLAIM);
  });
});

describe("L2 drive-mode review — no 'funds are safe', amounts dollars first", () => {
  const RATE = 60_000; // 50,000 sats → $30.00
  const overdue = ["routing_lapsed", "close_due"] as const;
  async function panel(tier: string) {
    stub.getSubscriptionStatus.mockResolvedValue({ ...routingLapsed(), current_tier: tier });
    await act(async () => {
      root.render(React.createElement(MemoryRouter, null, React.createElement(SubscriptionPanel)));
    });
    await settle();
    return host.textContent ?? "";
  }

  it.each(overdue)("%s panel: the balance sentence, not 'funds are safe'", async (tier) => {
    const text = await panel(tier);
    expect(text).toContain("Your connection to BitCorn is still open and its balance is unchanged.");
    expect(text).not.toMatch(/funds are safe/i);
  });

  it.each(overdue)("%s banner with a rate: dollars first, the sats beside them", (tier) => {
    const d = bannerFor({ ...routingLapsed(), current_tier: tier } as any, NOW, RATE);
    if (!d.render) throw new Error("no banner");
    expect(d.body).toBe(
      "Hosted services are paused: Auto‑Buy, with its Valuation Chart, and Stablecoin settlements. Pay $30.00 (50,000 sats) to restore them.",
    );
    expect(d.actionLabel).toBe("Renew $30.00"); // R45 A1: the action follows the amount rules
  });
});

describe("L2 / T3 — the 'open' sentences render only while Tier 3 can't close", () => {
  const OPEN_CLAIM = /still open|stays open|remains open|balance is unchanged/i;
  const STAYS_OPEN_ROW = "If you don't renew — hosted services stay paused and your connection to BitCorn stays open.";
  const ALERT_OPEN = "Your connection to BitCorn is still open and its balance is unchanged.";
  const RIGHT_NOW = "Right now — your connection to BitCorn remains open and its balance is unchanged.";
  const tiers = ["worker_lapsed", "routing_lapsed", "close_due"] as const;
  type Enforcement = "dry_run" | "live" | undefined;

  async function panel(tier: (typeof tiers)[number], enforcement: Enforcement) {
    const s: Record<string, unknown> = { ...routingLapsed(), current_tier: tier };
    if (enforcement !== undefined) s.close_enforcement = enforcement;
    stub.getSubscriptionStatus.mockResolvedValue(s);
    await act(async () => {
      root.render(React.createElement(MemoryRouter, null, React.createElement(SubscriptionPanel)));
    });
    await settle();
    return host.textContent ?? "";
  }

  it.each(tiers)("%s with close_enforcement 'live': no open or balance sentence, and nothing in their place", async (tier) => {
    const text = await panel(tier, "live");
    expect(text).toContain("If you renew"); // the tier's timeline rendered
    expect(text).not.toMatch(OPEN_CLAIM);
    expect(text).not.toContain("If you don't renew");
    expect(text).not.toContain("Right now");
  });

  it.each(tiers.flatMap((t) => [[t, "dry_run"], [t, undefined]] as const))(
    "%s with close_enforcement %s: the open sentences render",
    async (tier, enforcement) => {
      const text = await panel(tier, enforcement);
      expect(text).toContain(STAYS_OPEN_ROW);
      // Slice 4 (R6): worker_lapsed has the overdue layout, so all three.
      expect(text).toContain(ALERT_OPEN);
      expect(text).toContain(RIGHT_NOW);
    },
  );

  // Slice 4: the open sentence is the lead's second paragraph; under "live"
  // the lead is the overdue sentence alone, and the restore ask ends its
  // paragraph with nothing after it.
  it("'live' leaves the lead at its first sentence and the restore ask with no trailing claim", async () => {
    await panel("close_due", "live");
    const leads = [...host.querySelectorAll(".membership-lead")].map((p) => p.textContent);
    expect(leads).toEqual(["Your membership is overdue, so some services are paused."]);
    const paused = host.querySelector('details[data-row="paused"] p')?.textContent ?? "";
    expect(paused.endsWith("Pay 50,000 sats to restore them.")).toBe(true);
  });
});
