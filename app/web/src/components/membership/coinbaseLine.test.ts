// guards: money, consent-text
// catches: a member told that their node renews by itself when it won't, so they buy bitcoin and wait
// while the services stay paused; and one told to press a button that isn't there.

import { expect, it } from "vitest";
import type { AutoPayConfig } from "../../api/client";
import { coinbaseLine, renewsByItself } from "./coinbaseLine";
import { MEMBERSHIP_COPY as COPY } from "./membershipDescriptor";

const ON = { enabled: true, last_acknowledged_price: 50_000, price_refusal: null, active_alerts: [] } as unknown as AutoPayConfig;
const alert = (type: string) => ({ ...ON, active_alerts: [{ type }] }) as unknown as AutoPayConfig;

it("the node renews by itself when it is on and only bitcoin is missing", () => {
  expect(renewsByItself(ON, 50_000)).toBe(true);
  expect(renewsByItself(alert("AUTOPAY_INSUFFICIENT_FUNDS"), 50_000)).toBe(true);
});
it.each<[string, AutoPayConfig | null, number?]>([
  ["not read", null],
  ["off", { ...ON, enabled: false }],
  ["the price rose above what was accepted", ON, 50_001],
  ["no price was ever accepted", { ...ON, last_acknowledged_price: null }],
  ["an earlier payment isn't credited", alert("AUTOPAY_SETTLEMENT_OVERDUE")],
])("it doesn't: %s", (_, cfg, price = 50_000) => expect(renewsByItself(cfg, price)).toBe(false));

it("each sentence stands only where its button, its address and its promise are", () => {
  const at = { shape: "prepay", addressShown: true, waiting: false, renewsByItself: false } as const;
  expect(coinbaseLine(at)).toBe(COPY.buyThenPay);
  expect(COPY.buyThenPay).toContain(`"${COPY.payButton}"`);
  expect(coinbaseLine({ ...at, shape: "overdue", renewsByItself: true })).toBe(COPY.buyThenRenews);
  for (const shape of ["overdue", "due"] as const) expect(coinbaseLine({ ...at, shape })).toBe(COPY.buyThenRenew);
  expect(COPY.buyThenRenew).toContain(`"${COPY.renewButton}"`);
  for (const not of [{ shape: "paidUp", renewsByItself: true }, { waiting: true }, { addressShown: false }] as const) {
    expect(coinbaseLine({ ...at, ...not })).toBeNull();
  }
});
