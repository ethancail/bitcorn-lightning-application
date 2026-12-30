// What became of the last buy, for My Dashboard's Auto-Buy box. Money is spent by
// itself here, so the box says it: bought and when it arrives, not bought, or not
// known. The statuses and codes are the scheduler's (app/api/src/autoBuy/scheduler.ts).

import type { AutoBuyAlert, AutoBuyRun, AutoBuyStatus } from "../api/client";
import { fmtUsd } from "../components/actionConfirm/confirmAction";
import { exchangeName } from "./exchangeCopy";
import { heldBuyLine, notConfirmedLine, runOutcome } from "./executeNow";
import { missingKeyFor } from "./modelView";
import { buyNotKnownLine } from "./alertView";
import { withdrawalDay } from "./sweepDay";

export type LastBuy = {
  /** `placed`: the order is in, its fill not read yet. `stuck`: bought, but it won't come to the node by itself. */
  kind: "bought" | "placed" | "stuck" | "notBought" | "unknown";
  line: string;
};

/** The Auto-Buy page, opened where the reason for the last buy stands. */
export const LAST_BUY_PATH = "/auto-buy?show=last-buy";

/** Rows that are no buy of their own: one not begun, one that another row holds, and a price at which the plan buys nothing. */
const noBuy = (r: AutoBuyRun): boolean =>
  r.status === "scheduled" || r.status === "skipped_zero_multiplier" || r.error_code === "order_already_recorded";

/** The latest buy. By its time, not its row: weeks that a node missed while it was off are written after the buy it makes on its return.
 *  With many of those the buy itself is no longer in `recent`, the 20 newest rows, but still in `in_flight`. */
export function lastRun(status: AutoBuyStatus): AutoBuyRun | null {
  const listed = new Set(status.recent.map((r) => r.id));
  const runs = [...status.recent, ...status.in_flight.filter((r) => !listed.has(r.id))];
  // Nothing new is bought while a buy is looked up, so that one is the last.
  const held = runs.find((r) => r.status === "buy_outcome_unknown");
  if (held) return held;
  return runs.filter((r) => !noBuy(r)).reduce<AutoBuyRun | null>(
    (last, r) => (!last || r.scheduled_for > last.scheduled_for || (r.scheduled_for === last.scheduled_for && r.id > last.id) ? r : last),
    null,
  );
}

/** Where on the Auto-Buy page the reason for `run` stands, best words first: its notice, the block of missed buys, its row. */
export function reasonSelectors(run: AutoBuyRun, alerts: AutoBuyAlert[]): string[] {
  const alert = alerts.find((a) =>
    a.status === "active" &&
    (a.latest_run_id === run.id || (run.status === "buy_outcome_unknown" && a.context?.error_code === "outcome_unknown")));
  return [
    ...(alert ? [`[data-alert="${alert.id}"]`] : []),
    ...(run.status === "skipped_missed_interval" ? ["[data-missed-buys]"] : []),
    `[data-run="${run.id}"]`,
  ];
}

const IN_ACCOUNT = ["buy_filled", "awaiting_withdraw_hold", "sweep_assigned"];
const BOUGHT = [...IN_ACCOUNT, "withdraw_placed", "withdraw_confirmed", "failed_withdraw"];

/** Failed by its row, though it may have bought: filled by an amount nobody could read, or an answer
 *  that was lost, which versions up to 1.18.55 wrote down as a failure (coinbaseClient's own words). */
const maybeBought = (r: AutoBuyRun): boolean =>
  r.error_code === "unparseable_fill_amount" || (r.error_code == null && /^(timeout_after_|fetch failed)/.test(r.error_message ?? ""));

export function lastBuyOf(status: AutoBuyStatus, nowMs: number): LastBuy | null {
  const run = lastRun(status);
  if (!run) return null;
  const exchange = exchangeName(run.provider);

  if (BOUGHT.includes(run.status) && run.filled_usd != null) {
    const line = `Last buy ${weekdayAndDate(run.scheduled_for)}: ${fmtUsd(run.filled_usd)}.`;
    if (run.status === "failed_withdraw") return { kind: "stuck", line: `${line} It may not have reached your node.` };
    if (!IN_ACCOUNT.includes(run.status)) return { kind: "bought", line };
    if (!withdrawalsOpen(status)) {
      return { kind: "bought", line: `${line} Withdrawals are paused, so this BTC goes to your node once they resume.` };
    }
    const day = arrival(run, status, nowMs);
    return { kind: "bought", line: day ? `${line} It reaches your node about ${day}.` : line };
  }

  switch (run.status) {
    case "buy_outcome_unknown":
      return { kind: "unknown", line: heldBuyLine(exchange) };
    case "buy_not_known":
      return { kind: "unknown", line: buyNotKnownLine(exchange, run.intended_buy_usd, run.scheduled_for) };
    case "failed_buy":
      if (maybeBought(run)) return { kind: "unknown", line: notConfirmedLine(exchange) };
      return { kind: "notBought", line: didntGoThrough(run, nowMs) };
    case "skipped_insufficient_funds":
    case "skipped_missed_interval":
      return { kind: "notBought", line: didntGoThrough(run, nowMs) };
  }
  // Left out on purpose, with its own reason: over a limit, under the minimum, no membership.
  if (run.status.startsWith("skipped_")) return { kind: "notBought", line: runOutcome(run, exchange).message.replace("Nothing was bought", `On ${dayOf(run, nowMs)} nothing was bought`) };
  if (run.status === "buy_placed" || BOUGHT.includes(run.status)) return { kind: "placed", line: runOutcome(run, exchange).message };
  return null; // a status this version has no words for claims nothing
}

/** Does the node withdraw at all right now? As the purchase list asks it, and with a key that works. */
function withdrawalsOpen(status: AutoBuyStatus): boolean {
  const cfg = status.config;
  return (
    cfg != null && cfg.withdraw_address_whitelisted_at != null && !cfg.withdrawals_wait && !missingKeyFor(status) &&
    cfg.paused_reason !== "credentials_invalid" && cfg.paused_reason !== "credentials_corrupted"
  );
}

/** The withdrawal day after the hold, as the purchase list names it (UTC). Null when the node doesn't say when the hold ends. */
function arrival(run: AutoBuyRun, status: AutoBuyStatus, nowMs: number): string | null {
  if (run.hold_ends_at == null) return null;
  return withdrawalDay(run, [...status.recent, ...status.in_flight], status.config!.sweep_day_of_week, Math.floor(nowMs / 1000))
    .toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

/** "Monday, Dec 28" */
const weekdayAndDate = (sec: number): string =>
  new Date(sec * 1000).toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" });

const didntGoThrough = (run: AutoBuyRun, nowMs: number): string => `The last buy, on ${dayOf(run, nowMs)}, didn't go through.`;

/** The day by its name within a week, by its date before that. */
function dayOf(run: AutoBuyRun, nowMs: number): string {
  const at = new Date(run.scheduled_for * 1000);
  const days = Math.round((new Date(nowMs).setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / 86_400_000);
  return at.toLocaleDateString("en-US", days < 7 ? { weekday: "long" } : { month: "short", day: "numeric" });
}
