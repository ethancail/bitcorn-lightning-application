// guards: money
// Catches: a buy called failed that waits for the exchange's hold, a failed or an
// unknown one called bought, and a day of arrival that nothing keeps.
import { describe, expect, it } from "vitest";
import type { AutoBuyRun, AutoBuyStatus } from "../api/client";
import { lastBuyOf } from "./lastBuy";

const NOW = new Date(2026, 11, 30, 15, 0).getTime(); // a Wednesday
const at = (days: number) => new Date(2026, 11, 30 + days, 9).getTime() / 1000;
const HOLD = { coinbase: 72 * 3600, kraken: 7 * 86400 };

let id = 0;
const run = (days: number, status: string, more: Partial<AutoBuyRun> = {}): AutoBuyRun => {
  const provider = more.provider ?? "coinbase";
  const filled_at = more.filled_usd != null ? at(days) : null;
  return {
    id: ++id, scheduled_for: at(days), status, provider, intended_buy_usd: 100, error_code: null, error_message: null,
    filled_at, hold_ends_at: filled_at && filled_at + HOLD[provider], ...more,
  } as AutoBuyRun;
};
/** `runs` as the node made them, oldest first; the route sends the newest row first. */
const last = (runs: AutoBuyRun[], config: object = {}, more: object = {}) =>
  lastBuyOf({
    config: { enabled: true, provider: "coinbase", sweep_day_of_week: 1, withdraw_address_whitelisted_at: 1, paused_reason: null, ...config },
    credentials: { key_name: "k" }, kraken_credentials: { connected_at: 1 }, recent: [...runs].reverse(), in_flight: [], ...more,
  } as unknown as AutoBuyStatus, NOW);

describe("lastBuyOf", () => {
  it("bought and in the exchange's hold: the amount and the day of arrival, by each exchange's own hold", () => {
    expect(last([run(-2, "awaiting_withdraw_hold", { filled_usd: 100 })]))
      .toEqual({ kind: "bought", line: "Last buy Monday, Dec 28: $100.00. It reaches your node about Jan 4." });
    expect(last([run(-1, "buy_filled", { filled_usd: 62.5, provider: "kraken" })], { provider: "kraken" }))
      .toEqual({ kind: "bought", line: "Last buy Tuesday, Dec 29: $62.50. It reaches your node about Jan 11." });
  });

  it("didn't go through: failed, too little money, missed; on both exchanges", () => {
    for (const provider of ["coinbase", "kraken"] as const) {
      for (const status of ["failed_buy", "skipped_insufficient_funds", "skipped_missed_interval"]) {
        expect(last([run(-9, "withdraw_confirmed", { filled_usd: 50 }), run(-2, status, { provider })]))
          .toMatchObject({ kind: "notBought", line: "The last buy, on Monday, didn't go through." });
      }
    }
  });

  it("an outcome that isn't known reads neither as failed nor as bought", () => {
    const unknown = [
      last([run(-2, "buy_outcome_unknown")]),
      last([run(-2, "buy_not_known")]),
      last([run(-2, "failed_buy", { error_code: "unparseable_fill_amount" })]), // filled, by an amount that can't be read
      last([run(-2, "failed_buy", { error_message: "timeout_after_15000ms" })]), // as versions up to 1.18.55 wrote it
    ];
    for (const u of unknown) {
      expect(u).toMatchObject({ kind: "unknown" });
      expect(u!.line).toMatch(/^Coinbase didn't confirm|outcome is unknown/);
      expect(u!.line).not.toMatch(/go through\.$|Last buy/);
    }
    expect(last([run(-2, "buy_placed")])).toEqual({ kind: "placed", line: "Order placed for $100.00." });
  });

  it("the last buy is the latest one, not the newest row: weeks missed while the node was off are written after the buy", () => {
    const missed = [run(-23, "skipped_missed_interval"), run(-16, "skipped_missed_interval"), run(-9, "skipped_missed_interval")];
    const now = run(-2, "awaiting_withdraw_hold", { filled_usd: 100, id: 1 });
    expect(last([now, ...missed])).toMatchObject({ kind: "bought" });
    // So many that the buy is no longer among the 20 rows the route sends; it is still in flight, without its amount spent.
    const { filled_usd: _, ...inFlight } = now;
    expect(last(missed, {}, { in_flight: [inFlight] })).toEqual({ kind: "placed", line: "Order placed for $100.00." });
    // The same order found by two processes: the second row is no buy of its own.
    expect(last([now, run(-2, "failed_buy", { error_code: "order_already_recorded" })])).toMatchObject({ kind: "bought" });
  });

  it("a hold that ends during the withdrawal day misses it when earlier buys go out that morning: one withdrawal a day", () => {
    // Friday's buy comes free on Monday at the hour it was made; Thursday's before that day began.
    const friday = run(-5, "awaiting_withdraw_hold", { filled_usd: 100 });
    const from = new Date(2026, 11, 26, 9).getTime();
    const status = (runs: AutoBuyRun[]) => ({
      config: { enabled: true, provider: "coinbase", sweep_day_of_week: 1, withdraw_address_whitelisted_at: 1, paused_reason: null },
      credentials: {}, recent: runs, in_flight: [],
    }) as unknown as AutoBuyStatus;
    expect(lastBuyOf(status([friday]), from)!.line).toContain("about Dec 28");
    expect(lastBuyOf(status([friday, run(-6, "awaiting_withdraw_hold", { filled_usd: 100 })]), from)!.line).toContain("about Jan 4");
  });

  it("no day is promised while nothing can be withdrawn", () => {
    const held = [run(-2, "awaiting_withdraw_hold", { filled_usd: 100 })];
    for (const line of [
      last(held, { withdraw_address_whitelisted_at: null })!.line,
      last(held, { withdrawals_wait: true })!.line,
      last(held, { paused_reason: "credentials_invalid" })!.line,
      last(held, {}, { credentials: null })!.line,
      last([run(-9, "failed_withdraw", { filled_usd: 100 })])!.line,
    ]) {
      expect(line).toContain(": $100.00.");
      expect(line).not.toMatch(/about/);
    }
  });

  it("no buy yet: nothing is said", () => {
    expect(last([])).toBeNull();
    expect(last([run(-2, "skipped_zero_multiplier")])).toBeNull();
  });
});
