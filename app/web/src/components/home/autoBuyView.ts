// What My Dashboard's Auto-Buy box says, from the node's own answers. "On" only
// while a buy can really happen: switched on, with a key, and a membership.

import type { AutoBuyConfig, AutoBuyModel, AutoBuyStatus } from "../../api/client";
import { exchangeName } from "../../autoBuy/exchangeCopy";
import { fmtUsd } from "../actionConfirm/confirmAction";
import { lastBuyOf } from "../../autoBuy/lastBuy";
import { isMembershipInactive, largestMultiplier, missingKeyFor, nextBuyLine, waitsForMembership } from "../../autoBuy/modelView";

export type AutoBuyView =
  /** Never set up, or without a key. */
  | { kind: "none" }
  | {
      kind: "on" | "waiting" | "paused" | "off";
      plan: string;
      /** The plan buys for more than its amount when the price is low. */
      moreWhenCheap: boolean;
      /** What became of the last buy; null before the first. */
      last: string | null;
      /** What comes next; null while a buy is looked up, before which nothing is bought. */
      line: string | null;
      /** On, and nothing wrong with the last buy: the green dot. */
      good: boolean;
      /** Where "See why" leads: the last buy, or the page's own notice of why Auto-Buy stands still. null: nothing to see. */
      why: "lastBuy" | "state" | null;
    };

const EVERY: Record<AutoBuyConfig["frequency"], string> = {
  daily: "a day",
  weekly: "a week",
  biweekly: "every two weeks",
  monthly: "a month",
};

const dayStart = (ms: number): number => new Date(ms).setHours(0, 0, 0, 0);

/** "today", "tomorrow", "Monday" within a week, then "Jan 12". An hour that has passed is due now: today. */
export function dayWord(atMs: number, nowMs: number): string {
  const days = Math.round((dayStart(atMs) - dayStart(nowMs)) / 86_400_000);
  if (days <= 0) return "today";
  if (days === 1) return "tomorrow";
  const at = new Date(atMs);
  return days < 7 ? at.toLocaleDateString("en-US", { weekday: "long" }) : at.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export function autoBuyView(status: AutoBuyStatus, model: AutoBuyModel | null, nowMs: number): AutoBuyView {
  const cfg = status.config;
  const missing = missingKeyFor(status);
  if (!cfg || (!cfg.enabled && missing)) return { kind: "none" };

  const last = lastBuyOf(status, nowMs);
  const lastIsWell = last === null || last.kind === "bought" || last.kind === "placed";
  const view = (kind: "on" | "waiting" | "paused" | "off", line: string | null): AutoBuyView => {
    // Stopped after too many failed buys: the last one tells why, the notice only that.
    const stopped = (kind === "paused" || kind === "waiting") && !(cfg.paused_reason === "consecutive_failures" && !lastIsWell);
    return {
      kind,
      plan: `$${cfg.base_unit_usd.toLocaleString("en-US")} ${EVERY[cfg.frequency]}`,
      moreWhenCheap: (largestMultiplier(model?.tiers ?? []) ?? 1) > 1,
      last: last?.line ?? null,
      line,
      good: kind === "on" && lastIsWell,
      why: stopped ? "state" : lastIsWell ? null : "lastBuy",
    };
  };

  if (!cfg.enabled) {
    return cfg.paused_reason && cfg.paused_reason !== "user_paused"
      ? view("paused", "Nothing is bought while it's paused.")
      : view("off", "Nothing is bought while it's off.");
  }
  if (isMembershipInactive(status.entitlement) || missing) {
    return view(waitsForMembership(status.entitlement) ? "waiting" : "paused", nextBuyLine(null, status.entitlement, missing)!);
  }
  if (cfg.buy_outcome_unknown) return view("on", null);
  if (model?.today.multiplier === 0) return view("on", nextBuyLine(model)!);

  // The next buy isn't always the plan's amount: how much depends on the price.
  const usd = model?.today.next_buy_usd ?? null;
  const amount = usd !== null && usd !== cfg.base_unit_usd ? `: ${fmtUsd(usd)}` : "";
  const through = `through ${exchangeName(cfg.provider)}`;
  return view("on", cfg.next_run_at ? `Next buy ${dayWord(cfg.next_run_at * 1000, nowMs)}${amount}, ${through}` : `Buys ${through}`);
}
