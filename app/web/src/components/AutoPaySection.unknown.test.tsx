// guards: trust
// What a member is shown about their auto-renew setting, a money setting
// (settings-layout-shift round 2, the dark re-shoot's S7 auto-pay finding):
// while the setting's read is out, the switch must not say "Off", or a member
// with auto-renew on is told it is off. It has no position until the read
// lands, then shows what the server holds. And while a higher price waits for the
// member's yes, nothing here says that the node pays it.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import { AutoRenewAbout, AutoRenewSwitch, type AutoRenew } from "./AutoPaySection";
import { MEMBERSHIP_COPY as C } from "./membership/membershipDescriptor";

const auto = (cfg: AutoRenew["cfg"]): AutoRenew => ({
  cfg, loadFailed: false, save: { kind: "idle" }, toggle: async () => {},
});
const loadedOn = {
  enabled: true, enabled_at: 1_790_000_000, last_acknowledged_price: 42_000, last_acknowledged_price_at: null,
  current_price: 42_000, price_change_pending: false, status_verification: "verified",
  status_verification_reason: null, price_refusal: null, active_alerts: [],
  badge: { active_count: 0, highest_severity: null },
} as unknown as AutoRenew["cfg"];

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

async function render(a: AutoRenew) {
  await act(async () => {
    root.render(React.createElement(AutoRenewSwitch, { auto: a, payBlocked: false, pauseAhead: true, rate: undefined }));
  });
  const row = host.querySelector(".membership-switch-row")!;
  return { box: row.querySelector('input[type="checkbox"]') as HTMLInputElement, words: row.textContent ?? "" };
}

describe("the auto-renew switch before its setting is known", () => {
  it("refuses: while the read is out it is neither Off nor On, and has no position", async () => {
    const { box, words } = await render(auto(null));
    expect(words).not.toContain(C.off);
    expect(words).not.toContain(C.on);
    expect(box.indeterminate).toBe(true);
    expect(box.disabled).toBe(true);
  });

  it("permits: once read, it shows the setting the server holds", async () => {
    const { box, words } = await render(auto(loadedOn));
    expect(words).toContain(C.on);
    expect(box.checked).toBe(true);
    expect(box.indeterminate).toBe(false);
  });
});

describe("a price the member hasn't accepted", () => {
  it.each([[true, /waits until you accept 60,000 sats/], [false, /node pays 60,000 sats/]])("waiting: %s", async (waits, says) => {
    const a = auto({ ...loadedOn!, current_price: 60_000, price_change_pending: waits });
    const section = React.createElement(React.Fragment, null,
      React.createElement(AutoRenewSwitch, { auto: a, payBlocked: false, pauseAhead: false, rate: undefined }),
      React.createElement(AutoRenewAbout, { auto: a, payBlocked: false, pausesOn: Date.now() + 86_400_000, rate: undefined }));
    await act(async () => { root.render(section); });
    expect(host.textContent).toMatch(says);
    expect(/Pays from your node|node pays|will pay/.test(host.textContent!)).toBe(!waits);
  });
});
