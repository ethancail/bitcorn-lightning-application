// What My Dashboard's Auto-Buy box says, from the node's own answers. "On" only
// while a buy can really happen: switched on, with a key, and a membership.

import type { AutoBuyConfig, AutoBuyModel, AutoBuyStatus } from "../../api/client";
import { exchangeName } from "../../autoBuy/exchangeCopy";
import { fmtUsd } from "../actionConfirm/confirmAction";
import { isMembershipInactive, missingKeyFor, nextBuyLine, waitsForMembership } from "../../autoBuy/modelView";

export type AutoBuyView =
  /** Never set up, or without a key. */
  | { kind: "none" }
  | { kind: "on" | "waiting" | "paused" | "off"; plan: string; line: string };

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

  const plan = `$${cfg.base_unit_usd.toLocaleString("en-US")} ${EVERY[cfg.frequency]}`;
  if (!cfg.enabled) {
    return cfg.paused_reason && cfg.paused_reason !== "user_paused"
      ? { kind: "paused", plan, line: "Nothing is bought while it's paused." }
      : { kind: "off", plan, line: "Nothing is bought while it's off." };
  }
  if (isMembershipInactive(status.entitlement) || missing) {
    return { kind: waitsForMembership(status.entitlement) ? "waiting" : "paused", plan, line: nextBuyLine(null, status.entitlement, missing)! };
  }
  if (model?.today.multiplier === 0) return { kind: "on", plan, line: nextBuyLine(model)! };

  // The next buy isn't always the plan's amount: how much depends on the price.
  const usd = model?.today.next_buy_usd ?? null;
  const amount = usd !== null && usd !== cfg.base_unit_usd ? `: ${fmtUsd(usd)}` : "";
  const through = `through ${exchangeName(cfg.provider)}`;
  return {
    kind: "on",
    plan,
    line: cfg.next_run_at ? `Next buy ${dayWord(cfg.next_run_at * 1000, nowMs)}${amount}, ${through}` : `Buys ${through}`,
  };
}
