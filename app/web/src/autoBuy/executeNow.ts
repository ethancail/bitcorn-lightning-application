// What Execute Now did, in words. The route answers ok whether a buy was placed
// or skipped, so the page reads the run that tick left in the status (d2b53ecc08).

import type { AutoBuyRun, AutoBuyStatus } from "../api/client";
import { fmtUsd } from "../components/actionConfirm/confirmAction";
import { exchangeName, type ExchangeName } from "./exchangeCopy";
import { runReasonText } from "./modelView";

/** "skipped" is amber: the request ran, and no buy came of it (or not surely). */
export interface ExecuteNowOutcome {
  kind: "success" | "skipped" | "error";
  message: string;
  /** No new run in the history. */
  nothingNew?: boolean;
}

/** Nothing at the node has run for this press. */
export const PRESS_NEVER_ARRIVED = "Nothing was bought: your press didn't reach your node. You can press Execute Now again.";

/** The amount a partial buy ordered, from its reason code, or null for a full buy. */
function partialOrderedUsd(run: AutoBuyRun): number | null {
  const m = /^partial_funds:ordered=(\d+(?:\.\d+)?)$/.exec(run.error_code ?? "");
  return m ? Number(m[1]) : null;
}

/**
 * What a press did whose answer never arrived, from the status read since. `shown` is
 * the scheduled buy it was for: still there, and nothing new in the history, means the
 * node never got the press.
 */
export function lostAnswerOutcome(before: AutoBuyStatus | null, after: AutoBuyStatus | null, shown: number | null): ExecuteNowOutcome {
  const outcome = executeNowOutcome(before, after);
  const neverArrived = outcome.nothingNew && after?.config?.next_run_at === shown && !after?.config?.paused_reason;
  return neverArrived
    ? { kind: "skipped", message: PRESS_NEVER_ARRIVED }
    : outcome;
}

/**
 * `before` and `after` are the status read on either side of the call. Only a
 * run that is new in `after` belongs to it: a node's last buy is still the
 * newest row when the tick bought nothing and wrote none.
 */
export function executeNowOutcome(before: AutoBuyStatus | null, after: AutoBuyStatus | null): ExecuteNowOutcome {
  if (!before || !after) {
    return { kind: "skipped", message: "Auto-Buy ran, but the result couldn't be read. Check history." };
  }
  const lastId = Math.max(0, ...before.recent.map((r) => r.id));
  const exchange = exchangeName(after.config?.provider);
  // A missed interval is recorded beside the run, not as its outcome.
  const run = after.recent.find((r) => r.id > lastId && r.status !== "skipped_missed_interval");

  if (!run) {
    return after.config?.paused_reason
      ? { kind: "skipped", message: "Nothing was bought: Auto-Buy is now paused. See the notice above.", nothingNew: true }
      : { kind: "skipped", message: "Nothing was bought yet. Auto-Buy tries again within 15 minutes.", nothingNew: true };
  }
  const outcome = runOutcome(run, exchange);
  return outcome.kind === "success" ? { ...outcome, message: `${outcome.message} Check history.` } : outcome;
}

/** The exchange never said what became of the order. */
export const notConfirmedLine = (exchange: ExchangeName): string => `${exchange} didn't confirm whether this buy went through.`;

/** The same while Auto-Buy looks the order up. */
export const heldBuyLine = (exchange: ExchangeName): string =>
  `Checking a buy whose outcome is unknown: Auto-Buy is looking it up on ${exchange} before it buys again.`;

/** What came of one run, in words. */
export function runOutcome(run: AutoBuyRun, exchange: ExchangeName): ExecuteNowOutcome {
  switch (run.status) {
    case "skipped_not_entitled":
      return { kind: "skipped", message: "Nothing was bought: membership inactive." };
    case "skipped_zero_multiplier":
      return { kind: "skipped", message: "Nothing was bought: at this price the tier is 0×." };
    case "skipped_cap_hit": {
      const { text, raw } = runReasonText(run.error_code);
      const why = raw ? text.charAt(0).toLowerCase() + text.slice(1) : "over a spending limit";
      return { kind: "skipped", message: `Nothing was bought: ${why}.` };
    }
    case "skipped_insufficient_funds":
      return { kind: "skipped", message: `Nothing was bought: your ${exchange} balance is too low.` };
    case "skipped_below_minimum":
      return { kind: "skipped", message: `Nothing was bought: the buy is below ${exchange}'s minimum.` };
    case "buy_outcome_unknown":
      return { kind: "skipped", message: `${notConfirmedLine(exchange)} Nothing will be bought twice: Auto-Buy checks on its next run.` };
    // Not "nothing was bought": an older version stored a buy whose answer was lost this way.
    case "failed_buy":
      return { kind: "error", message: "The buy failed. The history shows the reason." };
  }
  if (run.status.startsWith("skipped_")) return { kind: "skipped", message: "Nothing was bought. The history shows the reason." };
  const partial = partialOrderedUsd(run);
  if (partial !== null && run.intended_buy_usd != null) {
    return { kind: "success", message: `Order placed for ${fmtUsd(partial)} of ${fmtUsd(run.intended_buy_usd)}: your balance didn't cover the rest.` };
  }
  return { kind: "success", message: `Order placed${run.intended_buy_usd != null ? ` for ${fmtUsd(run.intended_buy_usd)}` : ""}.` };
}
