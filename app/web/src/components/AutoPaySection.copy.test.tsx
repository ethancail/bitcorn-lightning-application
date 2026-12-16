// guards: consent-text, money
// The auto-pay history's labels for the pay-from-node and treasury-price-trust
// guard types, pinned as literals: each says what auto-pay did with the
// member's money (G3 ruling R6, 2026-11-06). The history renders
// autoPayLabel(alert.type), so these are the words a member reads there, never
// the raw type name.
//
// R8 (moved here from AutoPaySection.history.test.tsx by Ethan's W2 ruling
// (10), 2026-12-10): a failed history read says so; it is not "No auto-pay
// events yet." The history is in the Membership panel's "About automatic
// renewal" row (AutoRenewAbout), fed by the panel's one auto-pay read
// (useAutoRenew). It renders, so this file is .tsx (jsdom).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";

const stub = vi.hoisted(() => ({ getAutoPayConfig: vi.fn(), getAutoPayHistory: vi.fn() }));
vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, api: { ...(actual as any).api, ...stub } };
});

import { AutoRenewAbout, autoPayLabel, useAutoRenew } from "./AutoPaySection";

describe("autoPayLabel, pay-from-node guard types", () => {
  it("settlement overdue: the history says the payment is held", () => {
    expect(autoPayLabel("AUTOPAY_SETTLEMENT_OVERDUE")).toBe("Held: earlier payment not credited");
  });

  it("price not acknowledged: unchanged", () => {
    expect(autoPayLabel("AUTOPAY_PRICE_NOT_ACKNOWLEDGED")).toBe("Price not accepted");
  });

  // Merged from AutoPaySection.history.test.tsx (app-test-cull W2).
  it("status unverified: auto-pay paused, the price not confirmed as BitCorn's", () => {
    expect(autoPayLabel("AUTOPAY_STATUS_UNVERIFIED")).toBe("Auto-pay paused: couldn't confirm the price came from BitCorn");
  });

  it("pay target refused: auto-pay paused, the payment held", () => {
    expect(autoPayLabel("AUTOPAY_PAY_TARGET_REFUSED")).toBe("Auto-pay paused: payment held for safety");
  });
});

function About() {
  const auto = useAutoRenew();
  return React.createElement(AutoRenewAbout, { auto, pausesOn: 1_790_000_000_000, payBlocked: false, rate: null });
}

describe("R8 — a failed history read is an error, not an empty history", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    stub.getAutoPayConfig.mockResolvedValue({
      enabled: true, enabled_at: null, last_acknowledged_price: null, last_acknowledged_price_at: null,
      current_price: null, price_change_pending: false, status_verification: "unsigned",
      status_verification_reason: null, price_refusal: null, active_alerts: [],
      badge: { active_count: 2, highest_severity: "warning" },
    });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
  });

  async function flush() {
    for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
  }
  async function openHistory() {
    await act(async () => { root.render(React.createElement(About)); });
    await flush();
    const toggle = [...host.querySelectorAll("button")].find((b) => b.textContent?.startsWith("View auto-pay history"));
    expect(toggle, "setup: the history toggle is missing").toBeDefined();
    await act(async () => { toggle!.click(); });
    await flush();
    return host.textContent ?? "";
  }

  it("failed: the error shows, and 'No auto-pay events yet.' does not", async () => {
    stub.getAutoPayHistory.mockRejectedValue(new Error("Failed to fetch"));
    const text = await openHistory();
    expect(text).toContain("Couldn't load the auto-pay history.");
    expect(text).not.toContain("No auto-pay events yet.");
  });

  it("control: an empty history that loaded says 'No auto-pay events yet.'", async () => {
    stub.getAutoPayHistory.mockResolvedValue([]);
    const text = await openHistory();
    expect(text).toContain("No auto-pay events yet.");
    expect(text).not.toContain("Couldn't load the auto-pay history.");
  });
});
