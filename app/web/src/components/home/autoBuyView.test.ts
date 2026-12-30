// guards: logic, money
// catches: "On" and a next buy said while nothing can be bought, a wrong amount, or a wrong day
import { describe, expect, it } from "vitest";
import type { AutoBuyModel, AutoBuyStatus } from "../../api/client";
import { autoBuyView, dayWord } from "./autoBuyView";

const NOW = new Date(2026, 11, 30, 15, 0).getTime(); // a Wednesday
const at = (days: number, hour = 9) => new Date(2026, 11, 30 + days, hour).getTime();

const status = (config: object, more: object = {}) =>
  ({
    config: { enabled: true, base_unit_usd: 50, frequency: "weekly", provider: "coinbase", paused_reason: null, next_run_at: at(5) / 1000, ...config },
    credentials: { key_name: "k", connected_at: 1, last_verified_at: 1 }, kraken_credentials: null,
    entitlement: { entitled: true, scope: "full", expires_at: NOW + 1 }, ...more,
  }) as unknown as AutoBuyStatus;
const model = (multiplier: number, next_buy_usd: number) =>
  ({ tiers: [], today: { spot: { usable: true }, ratio: 1, multiplier, next_buy_usd } }) as unknown as AutoBuyModel;
const kind = (s: AutoBuyStatus) => autoBuyView(s, null, NOW).kind;

describe("autoBuyView", () => {
  it("on: the plan and the day; the amount when it isn't the plan's", () => {
    expect(autoBuyView(status({}), model(1, 50), NOW)).toEqual({ kind: "on", plan: "$50 a week", line: "Next buy Monday, through Coinbase" });
    expect(autoBuyView(status({}), model(3, 150), NOW)).toMatchObject({ line: "Next buy Monday: $150.00, through Coinbase" });
  });
  it("switched on is not On without a membership or a key", () => {
    expect(kind(status({}, { entitlement: { entitled: false, reason: "payment_scope", scope: "payment", expires_at: null } }))).toBe("paused");
    expect(kind(status({}, { entitlement: { entitled: false, reason: "expired", scope: null, expires_at: null } }))).toBe("waiting");
    expect(kind(status({}, { credentials: null }))).toBe("paused");
  });
  it("switched off by the member, stopped by a fault, or never set up", () => {
    expect(kind(status({ enabled: false, paused_reason: "user_paused" }))).toBe("off");
    expect(kind(status({ enabled: false, paused_reason: "credentials_invalid" }))).toBe("paused");
    expect(kind(status({ enabled: false, paused_reason: "no_credentials" }, { credentials: null }))).toBe("none");
  });
  it("no buy is promised at a price that buys nothing", () => {
    expect(autoBuyView(status({}), model(0, 0), NOW)).not.toMatchObject({ line: expect.stringContaining("Monday") });
  });
});

it("dayWord goes by the calendar's days, not by 24 hours", () => {
  expect([at(0, 23), at(-1), at(1, 1), at(6), at(7)].map((t) => dayWord(t, NOW))).toEqual(["today", "today", "tomorrow", "Tuesday", "Jan 6"]);
});
