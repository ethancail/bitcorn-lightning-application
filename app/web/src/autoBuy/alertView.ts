// Auto-Buy alert view helpers (Phase 2) — pure presentation logic.
//
// Per the Gate-1 "A1" decision: the UI's decision logic is extracted into pure,
// deterministic functions tested as plain `*.test.ts` (matching the repo's
// existing pure-logic test convention — no React Testing Library, no new test
// infra). The components in components/autoBuy/ call these and render; these
// functions never touch the DOM or the network.

import type { AutoBuyAlert } from "../api/client";
import { exchangeName } from "./exchangeCopy";
import { membershipInactiveBody, membershipTitle } from "./modelView";

export type BadgeSeverity = "warning" | "critical" | null;

export interface AlertSummary {
  /** Short heading rendered in .alert-type. */
  title: string;
  /** Body sentence rendered in .alert-msg. */
  message: string;
  /** Severity glyph matching Dashboard.tsx (✕ critical / ⚠ warning). */
  icon: "✕" | "⚠";
}

export interface HistoryFilters {
  status?: "active" | "resolved" | "dismissed" | "all";
  severity?: "warning" | "critical" | "all";
  type?: string | "all";
}

// ── helpers ─────────────────────────────────────────────────────────────

function ctxNum(ctx: Record<string, unknown> | null, key: string): number | null {
  const v = ctx?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function ctxStr(ctx: Record<string, unknown> | null, key: string): string | null {
  const v = ctx?.[key];
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** Compact USD — "$25" / "$1,250.50", null-safe. */
function fmtUsd(n: number | null): string {
  if (n == null) return "the intended amount";
  return `$${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
}

/**
 * USD to two decimals — "$5.60" / "$1,250.00", null-safe. Every amount in the
 * Kraken alert texts (Ethan's ruling C2, P6 capture review); the Coinbase
 * texts keep fmtUsd's compact form.
 */
function fmtUsd2(n: number | null): string {
  if (n == null) return "the intended amount";
  return `$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** "Dec 21", local. One helper, so a missed buy reads the same in its own block and in the history. */
export function fmtLocalDate(sec: number): string {
  return new Date(sec * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** "Dec 21, 2026", local. */
function fmtDay(sec: number): string {
  return new Date(sec * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

/** A buy that neither key can tell of (`buy_not_known`): it may be in the account the old one was for. */
export function buyNotKnownLine(exchange: string, usd: number | null, sentAtSec: number | null): string {
  return (
    `${exchange} didn't confirm the ${usd != null ? `${fmtUsd2(usd)} ` : ""}buy${sentAtSec != null ? ` on ${fmtDay(sentAtSec)}` : ""}, ` +
    "and the key you connected since can't find it."
  );
}

/** The end of a notice only the member can end. */
const STAYS = " This notice stays until you dismiss it.";

/** Coinbase's own ids for a refused withdrawal (coinbaseProvider.ts), in words. */
const COINBASE_REFUSALS: Record<string, string> = {
  two_factor_required: "the amount is over your two-factor limit there",
  personal_details_required: "Coinbase wants your personal details first",
  identity_verification_required: "Coinbase wants to verify your identity first",
  jumio_verification_required: "Coinbase wants to verify your identity first",
  jumio_face_match_verification_required: "Coinbase wants to verify your identity first",
  unverified_email: "your email address isn't confirmed there",
};

// ── deriveBadge ───────────────────────────────────────────────────────────

/**
 * Reduce a set of active alerts to the nav-badge state (spec §4a): the count
 * and the highest severity present (critical > warning). Returns severity null
 * when the set is empty. Input is expected to be the active-alert list, but
 * defensively ignores any non-active rows.
 */
export function deriveBadge(alerts: AutoBuyAlert[]): { count: number; severity: BadgeSeverity } {
  const activeOnly = alerts.filter((a) => a.status === "active");
  if (activeOnly.length === 0) return { count: 0, severity: null };
  const severity: BadgeSeverity = activeOnly.some((a) => a.severity === "critical")
    ? "critical"
    : "warning";
  return { count: activeOnly.length, severity };
}

// ── orderActiveAlerts ───────────────────────────────────────────────────────

/**
 * Banner ordering (spec §4b / OQ5): critical before warning, then most-recent
 * `updated_at` first. Pure and stable — does not mutate the input.
 */
export function orderActiveAlerts(alerts: AutoBuyAlert[]): AutoBuyAlert[] {
  const rank = (s: string) => (s === "critical" ? 0 : 1);
  return [...alerts].sort((a, b) => {
    const bySeverity = rank(a.severity) - rank(b.severity);
    if (bySeverity !== 0) return bySeverity;
    return (b.updated_at ?? 0) - (a.updated_at ?? 0);
  });
}

// ── foldNotices ─────────────────────────────────────────────────────────────

/** Of these, each failure is a notice of its own, and only the member ends it: they can pile up. */
const PILING: Record<string, { one: string; many: string }> = {
  AUTOBUY_SWEEP_FAILED: { one: "withdrawal", many: "withdrawals" },
  AUTOBUY_BUY_NOT_KNOWN: { one: "buy", many: "buys" },
  AUTOBUY_OLD_ACCOUNT_BTC: { one: "old account", many: "old accounts" },
};

/**
 * What the page shows of `ordered` (orderActiveAlerts' order): the newest of each piling
 * type in full, and behind it how many older ones wait, with their bitcoin in all.
 * `older` is null on an alert that hides nothing.
 */
export function foldNotices(ordered: AutoBuyAlert[]): Array<{ alert: AutoBuyAlert; older: { alerts: AutoBuyAlert[]; label: string } | null }> {
  const shown: Array<{ alert: AutoBuyAlert; older: { alerts: AutoBuyAlert[]; label: string } | null }> = [];
  for (const alert of ordered) {
    const words = PILING[alert.type];
    const first = words && shown.find((s) => s.alert.type === alert.type);
    if (!first) {
      shown.push({ alert, older: null });
      continue;
    }
    const alerts = [...(first.older?.alerts ?? []), alert];
    const btc = alerts.reduce((sum, a) => sum + (ctxNum(a.context ?? null, "btc_amount") ?? 0), 0);
    const amount = btc > 0 ? ` (${Number(btc.toFixed(8))} BTC)` : "";
    first.older = { alerts, label: `${alerts.length} more ${alerts.length === 1 ? words.one : words.many} to check${amount}` };
  }
  return shown;
}

// ── summarizeAlert ──────────────────────────────────────────────────────────

/**
 * Map a stored alert to its human-readable banner/history copy (spec §4b,
 * OQ1). The machine `type` strings are fixed; this is where they become words.
 * Tolerant of NULL / partial context (Phase 1 §9 null-guard convention).
 */
export function summarizeAlert(alert: AutoBuyAlert): AlertSummary {
  const icon: "✕" | "⚠" = alert.severity === "critical" ? "✕" : "⚠";
  const ctx = alert.context ?? null;

  // The exchange the alert was raised on (P6, D-P6-1): the API records
  // provider "kraken" on a Kraken alert; an alert without one is Coinbase's.
  const ex = exchangeName(ctxStr(ctx, "provider"));
  const kraken = ex === "Kraken";
  const btc = ctxNum(ctx, "btc_amount");
  const amtBtc = btc != null ? `${btc} BTC` : "the BTC";

  switch (alert.type) {
    case "AUTOBUY_INSUFFICIENT_FUNDS": {
      const need = (kraken ? fmtUsd2 : fmtUsd)(ctxNum(ctx, "intended_buy_usd"));
      const checked = ctxStr(ctx, "currencies_checked") ?? "your selected currency";
      // powerlaw-dca R39, R50: since partial buys, this alert means not even a
      // partial at the exchange's minimum was affordable. `minimum_usd` is a
      // number (the minimum weighed), null (it could not be read, R50), or
      // absent (an alert raised before partial buys: the original wording).
      // ⚠ R25: DRAFT copy for Ethan's review.
      if (ctx && "minimum_usd" in ctx) {
        const min = ctxNum(ctx, "minimum_usd");
        return {
          title: "Auto-Buy skipped — insufficient funds",
          message:
            (min != null
              ? `There wasn't enough to buy even ${ex}'s ${fmtUsd2(min)} minimum (checked ${checked}), so the ${fmtUsd2(ctxNum(ctx, "intended_buy_usd"))} buy was skipped. `
              : `There wasn't enough for the ${fmtUsd2(ctxNum(ctx, "intended_buy_usd"))} buy (checked ${checked}), and ${ex}'s minimum couldn't be read, so no smaller buy was placed. `) +
            `Add funds or adjust your currency preference.` +
            (kraken ? " USDC isn't used for Kraken buys." : ""),
          icon,
        };
      }
      return {
        title: "Auto-Buy skipped — insufficient funds",
        message:
          `No selected currency covered the ${need} buy (checked ${checked}). ` +
          `Add funds or adjust your currency preference.` +
          (kraken ? " USDC isn't used for Kraken buys." : ""),
        icon,
      };
    }
    case "AUTOBUY_AUTH_FAILURE":
      if (ctxStr(ctx, "paused_reason") === "credentials_corrupted") {
        return {
          title: `Auto-Buy paused: your ${ex} key can't be read`,
          message: `Your node can't read the ${ex} key it saved. Connect your key again on the Auto-Buy page, then turn Auto-Buy back on.`,
          icon,
        };
      }
      if (kraken) {
        return {
          title: "Auto-Buy paused: Kraken key refused",
          message: "Kraken refused the API key. Check that the key still exists with the five permissions, then connect it again.",
          icon,
        };
      }
      return {
        title: "Auto-Buy paused — Coinbase credentials rejected",
        message:
          "Coinbase rejected the API key (401/403). Re-supply your key on the " +
          "Auto-Buy page to resume buying.",
        icon,
      };
    case "AUTOBUY_RATE_LIMITED": {
      if (kraken) {
        const err = ctxStr(ctx, "error") ?? "an error";
        return {
          title: "Kraken busy or rate-limited",
          message: `Kraken returned "${err}". This is usually brief; Auto-Buy tries again on its next run.`,
          icon,
        };
      }
      const status = ctxNum(ctx, "http_status");
      return {
        title: "Coinbase rate-limited or unavailable",
        message:
          `A Coinbase call returned ${status ?? "429/5xx"}. Usually transient — ` +
          `the scheduler retries on the next tick.`,
        icon,
      };
    }
    case "AUTOBUY_ORDER_FAILED": {
      if (ctxStr(ctx, "error_code") === "outcome_unknown") {
        const usd = ctxNum(ctx, "intended_buy_usd");
        return {
          title: "Buy outcome unknown",
          message:
            `${ex} didn't confirm whether the ${usd != null ? `${fmtUsd2(usd)} ` : ""}buy went through. ` +
            `Auto-Buy won't buy twice: it checks on its next run. Three unknowns in a row pause Auto-Buy.`,
          icon,
        };
      }
      const err = ctxStr(ctx, "error_message") ?? ctxStr(ctx, "error_code") ?? "an unexpected error";
      return {
        title: "Auto-Buy order rejected",
        message:
          `${ex} rejected the buy order: ${err}. Repeated rejections ` +
          `(×${alert.consecutive_count}) suggest a persistent problem.`,
        icon,
      };
    }
    case "AUTOBUY_SWEEP_FAILED": {
      // Each has its own date: the day it was sent. Older notices only have their own.
      const on = ` on ${fmtDay(ctxNum(ctx, "sent_at") ?? alert.created_at)}`;
      if (ctx?.old_account === true) {
        return {
          title: "Check your old account for a withdrawal",
          message:
            `The key you connected since can't see the withdrawal of ${amtBtc}${on}, so Auto-Buy can't follow it and won't send it again. ` +
            `Look in the ${ex} account your old key was for. If it's listed there, it's on its way or has arrived. ` +
            `If not, the bitcoin is still in that account; send it to your node's address yourself.` + STAYS,
          icon,
        };
      }
      const err = ctxStr(ctx, "error_code") ?? ctxStr(ctx, "error_message") ?? "unknown error";
      if (kraken && ctxStr(ctx, "error_code") === "withdraw_outcome_unknown") {
        // D-P6-3: the BTC may already be on its way, so never "withdraw it yourself" first.
        return {
          title: "Withdrawal outcome unknown",
          message:
            `Kraken didn't confirm whether ${amtBtc} was sent to your node${on}, and Auto-Buy won't send it again. ` +
            `Check Withdrawals in Kraken. If it's listed, it's on its way. ` +
            `If not, the BTC is still on Kraken; withdraw it yourself to your node's saved address.` + STAYS,
          icon,
        };
      }
      if (kraken && ctxStr(ctx, "error_code") === "not_enough_bitcoin") {
        // Part of it isn't there: not "safe on Kraken".
        return {
          title: "Withdrawal given up: not enough bitcoin on Kraken",
          message:
            `Kraken didn't send ${amtBtc} to your node${on}: your account has less than that. ` +
            `Auto-Buy won't try again for this bitcoin. If some of it is still on Kraken, withdraw it yourself to your node's saved address.` + STAYS,
          icon,
        };
      }
      if (kraken) {
        // G6: the BTC did not leave Kraken; say so, and how to move it by hand.
        return {
          title: "Withdrawal failed: your BTC is safe on Kraken",
          message:
            `${btc != null ? amtBtc : "The BTC"} was bought but Kraken didn't send it to your node${on} (${err}). ` +
            `For example, Kraken may be holding the funds for review. ` +
            `To move it yourself, in Kraken go to Withdraw → Bitcoin, pick your node's saved address, and withdraw ${amtBtc}. ` +
            `Auto-Buy won't retry this withdrawal.` + STAYS,
          icon,
        };
      }
      const amt = btc != null ? `${btc} BTC` : "BTC";
      if (ctxStr(ctx, "error_code") === "withdraw_outcome_unknown") {
        // The BTC may already be on its way, so never "it wasn't sent".
        return {
          title: "Withdrawal outcome unknown",
          message:
            `Coinbase didn't confirm whether ${amt} was sent to your node${on}, and Auto-Buy won't send it again. ` +
            `Check your Bitcoin transactions in Coinbase. If it's listed, it's on its way. ` +
            `If not, the bitcoin is still at Coinbase; send it to your node's address yourself.` + STAYS,
          icon,
        };
      }
      if (ctxStr(ctx, "error_code") === "not_enough_bitcoin") {
        // Never asked of Coinbase, and part of it isn't there: not "still at Coinbase".
        return {
          title: "Withdrawal given up: not enough bitcoin at Coinbase",
          message:
            `Auto-Buy didn't send ${amt} to your node: on two withdrawal days your Coinbase account had less than that available. ` +
            `It won't try again for this bitcoin. If some of it is still at Coinbase, send it to your node's address yourself.` + STAYS,
          icon,
        };
      }
      return {
        title: "Withdrawal failed: your bitcoin is still at Coinbase",
        message:
          `Coinbase didn't send ${amt} to your node${on} (${COINBASE_REFUSALS[err] ?? err}), and Auto-Buy won't try this withdrawal again. ` +
          `In Coinbase, send it to your node's address yourself.` + STAYS,
        icon,
      };
    }
    case "AUTOBUY_BUY_BELOW_MINIMUM": {
      const usd = ctxNum(ctx, "intended_buy_usd");
      const min = ctxNum(ctx, "minimum_usd");
      return {
        title: `Buy skipped: below ${ex}'s minimum`,
        message:
          `Auto-Buy skipped a ${fmtUsd2(usd)} buy because ${min != null ? `${ex}'s minimum is about ${fmtUsd2(min)}` : `it is below ${ex}'s minimum`}. ` +
          // powerlaw-dca: the tiers are fixed, so the base is the only lever.
          // ⚠ R25: DRAFT copy for Ethan's review.
          `Buys are never rounded up. To buy at this tier, raise your base buy.`,
        icon,
      };
    }
    case "AUTOBUY_WITHDRAWAL_AWAITING_APPROVAL":
      return {
        title: "Withdrawal waiting for approval",
        message:
          `${ex} is holding a withdrawal of ${amtBtc} to your node until someone on your ${ex} account approves it. ` +
          `Approve it in ${ex} and Auto-Buy will pick up the result. If it's rejected, the BTC stays on ${ex}.`,
        icon,
      };
    case "AUTOBUY_LOW_FUNDS": {
      const usd = ctxNum(ctx, "usd_available");
      const next = ctxNum(ctx, "next_buy_usd");
      const n = ctxNum(ctx, "buys_covered");
      // Screenshot gate 2026-12-16 (S6): "covers 1 of your next buys" read
      // awkwardly. The alert is raised below 2 buys (LOW_FUNDS_BUYS), so 0 and
      // 1 are the real counts; the other two branches keep a sentence if the
      // context is missing or ever larger.
      const per = n === 0 || n === 1 ? "" : "each ";
      // Kraken buys with USD; on Coinbase the member's currency preference decides (`currency`).
      const both = ctxStr(ctx, "currency") === "USD,USDC";
      const only = ctxStr(ctx, "currency") === "USDC" ? "USDC" : "USD";
      const usdc = fmtUsd2(ctxNum(ctx, "usdc_available"));
      const have = both ? `${fmtUsd2(usd)} USD and ${usdc} USDC` : only === "USDC" ? `${usdc} USDC` : `${fmtUsd2(usd)} USD`;
      const cover = both ? "cover" : "covers";
      const covers =
        n === 0 ? (both ? "don't cover your next buy" : "doesn't cover your next buy")
        : n === 1 ? `${cover} only your next buy`
        : n == null ? `${cover} fewer than 2 buys`
        : `${cover} ${n} buys`;
      return {
        title: `Low funds on ${ex}`,
        message:
          // ⚠ R25: "today's tier" is DRAFT copy (powerlaw-dca).
          `${have} ${covers} (${fmtUsd2(next)} ${per}at today's tier). ` +
          // Ethan, 2026-12-14: add-USD wording only; the recurring-ACH advice is dropped.
          (kraken ? `Add USD to your Kraken account to keep Auto-Buy buying. USDC isn't used for Kraken buys.`
            : both ? `Add USD or USDC to your ${ex} account to keep Auto-Buy buying. Each buy uses only one of the two.`
            : `Add ${only} to your ${ex} account to keep Auto-Buy buying. Your Auto-Buy buys with ${only} only.`),
        icon,
      };
    }
    // ── powerlaw-dca. ⚠ R25: all three are DRAFT copy for Ethan's review. ──
    case "AUTOBUY_NOT_ENTITLED":
      // Capture review item 6: the page notice's own title and body.
      return {
        title: membershipTitle(ctxStr(ctx, "reason")),
        message: membershipInactiveBody(ctxStr(ctx, "reason")) ?? "This node's membership is inactive, so a scheduled buy was skipped.",
        icon,
      };
    case "AUTOBUY_MEMBERSHIP_UNCONFIRMED":
      return {
        title: "Buy waiting: membership not confirmed",
        message:
          `A scheduled buy is due, but this node ${ctxStr(ctx, "reason") === "no_token" ? "hasn't received its membership yet" : "couldn't renew its membership"}. ` +
          `The buy waits, and is made once that has worked.`,
        icon,
      };
    case "AUTOBUY_PRICE_UNAVAILABLE": {
      const limitMs = ctxNum(ctx, "limit_ms");
      const limit = limitMs != null ? `${Math.round(limitMs / 60_000)} minutes` : "few minutes";
      const err = ctxStr(ctx, "error");
      return {
        title: "Buy waiting: no Bitcoin price",
        message:
          `A scheduled buy is due, but no Bitcoin price has been fetched in the last ${limit}` +
          `${err ? ` (last error: ${err})` : ""}. ` +
          `The buy waits and is tried again until a price arrives.`,
        icon,
      };
    }
    case "AUTOBUY_CAP_HIT": {
      const usd = fmtUsd2(ctxNum(ctx, "intended_buy_usd"));
      const m = ctxNum(ctx, "multiplier");
      const at = m != null ? ` at ${m}×` : "";
      const which = ctxStr(ctx, "cap") === "single"
        ? "it is over the single-buy limit"
        : "it would go over a 7-day or 30-day spending limit";
      return {
        title: "Buy skipped: over a spending limit",
        message:
          `A ${usd} buy${at} was skipped because ${which}. ` +
          `A buy over a limit is skipped, not reduced. To stay under the limits, lower your base buy.`,
        icon,
      };
    }
    case "AUTOBUY_PARTIAL_BUY": {
      // powerlaw-dca R45: "bought $X of $Y; $Z short", Z = Y − X, all to the
      // cent. The API sends ordered, intended and short; nothing is recomputed.
      // ⚠ R25: DRAFT copy (title and the sentence after the money text).
      const available = ctxNum(ctx, "available_usd");
      const currency = ctxStr(ctx, "currency") ?? "";
      return {
        title: "Partial buy: funds were short",
        message:
          `Auto-Buy bought ${fmtUsd2(ctxNum(ctx, "ordered_usd"))} of ${fmtUsd2(ctxNum(ctx, "intended_buy_usd"))}; ${fmtUsd2(ctxNum(ctx, "short_usd"))} short. ` +
          (available != null ? `Your ${ex} ${currency ? `${currency} ` : ""}balance was ${fmtUsd2(available)}. ` : "") +
          `Add funds to buy the full amount next time.`,
        icon,
      };
    }
    case "AUTOBUY_BUY_NOT_KNOWN": {
      const usd = ctxNum(ctx, "ordered_usd");
      const sent = ctxNum(ctx, "sent_at");
      return {
        title: "Check your old account for a buy",
        message:
          `${buyNotKnownLine(ex, usd, sent)} ` +
          `Auto-Buy won't place it again. Look in the ${ex} account your old key was for. ` +
          `If the buy is there, its bitcoin is still in that account; send it to your node's address yourself. ` +
          `If it isn't, nothing was bought.`,
        icon,
      };
    }
    case "AUTOBUY_OLD_ACCOUNT_BTC": {
      const first = ctxNum(ctx, "first_bought_at");
      const last = ctxNum(ctx, "last_bought_at");
      const when = first == null || last == null ? ""
        : fmtDay(first) === fmtDay(last) ? ` on ${fmtDay(first)}`
        : ` between ${fmtDay(first)} and ${fmtDay(last)}`;
      return {
        title: "Bitcoin left in your old account",
        message:
          `${btc != null ? amtBtc : "Bitcoin"} that Auto-Buy bought${when} is in the ${ex} account your old key was for. ` +
          `The key you connected since opens another account, so Auto-Buy can't withdraw it. ` +
          `Send it from the old account to your node's address yourself.` + STAYS,
        icon,
      };
    }
    case "AUTOBUY_NO_BTC_ACCOUNT":
      return {
        title: `No bitcoin account found at ${ex}`,
        message:
          `${ex} shows your key no bitcoin account other than a vault, so ${amtBtc} wasn't sent to your node. It is still at ${ex}. ` +
          `Check in ${ex} that your key is for the portfolio that holds your bitcoin. ` +
          `Auto-Buy tries again on each withdrawal day.`,
        icon,
      };
    case "AUTOBUY_NOT_ENOUGH_BTC": {
      const available = ctxNum(ctx, "btc_available");
      return {
        title: `Withdrawal waits: not enough bitcoin at ${ex}`,
        message:
          `${amtBtc} that Auto-Buy bought is due to go to your node, but your ${ex} account has ${available != null ? `only ${available.toFixed(8).replace(/\.?0+$/, "")} BTC` : "less than that"} available. ` +
          `Nothing was sent. Auto-Buy tries once more on the next withdrawal day. ` +
          `If you moved the bitcoin yourself, you don't need to do anything.`,
        icon,
      };
    }
    case "AUTOBUY_WITHDRAWAL_UNCHECKED": {
      const sent = ctxNum(ctx, "sent_at");
      const since = ctxNum(ctx, "since");
      return {
        title: `A withdrawal can't be checked at ${ex}`,
        message:
          `${since != null ? `Since ${fmtDay(since)}` : "For a day"}, your node hasn't been able to ask ${ex} about the withdrawal of ${amtBtc}${sent != null ? ` from ${fmtDay(sent)}` : ""}. ` +
          `It keeps trying, and never sends it twice. ` +
          `To see where it is, look at your Bitcoin transactions in ${ex}. ` +
          `If you removed your key, connect it again on the Auto-Buy page.`,
        icon,
      };
    }
    case "AUTOBUY_WITHDRAWAL_ON_HOLD":
      return {
        title: `Withdrawal waits: your bitcoin is still on hold at ${ex}`,
        message:
          `${amtBtc} that Auto-Buy bought is due to go to your node, but ${ex} doesn't release it yet. ` +
          `Usually the bank deposit it was bought with is still on hold there. ` +
          `Nothing was sent, and the bitcoin is still on ${ex}. ` +
          `Auto-Buy tries again on the next withdrawal day; you don't need to do anything. ` +
          `If this lasts longer than two weeks, ask ${ex} what holds it.`,
        icon,
      };
    case "AUTOBUY_WALLET_CHANGED":
      return {
        title: "Auto-Buy stopped: your node's wallet doesn't have the withdrawal address any more",
        message:
          `That happens when your node gets a new wallet, or when its wallet is restored from its recovery words. ` +
          `Nothing more is sent to that address. ` +
          `To start again, set up the address now shown on the DCA Strategy tab and turn Auto-Buy back on. ` +
          `If it's a different one, also remove the old address at ${ex}. ` +
          `Bitcoin sent to the old address earlier belongs to the wallet that made it: restoring that wallet from its recovery words finds it.`,
        icon,
      };
    case "AUTOBUY_WITHDRAWALS_UNAVAILABLE":
      // The sweep found no BTC withdrawal method on the account (Ethan,
      // 2026-12-09: pause). Consent text: nothing was sent; the BTC stays put.
      return {
        title: `${ex} can't withdraw bitcoin right now`,
        message:
          `${ex} shows no bitcoin withdrawal method for your account, so Auto-Buy didn't send anything and has paused. ` +
          `${btc != null ? `Your ${btc} BTC is` : "Your bitcoin is"} still on ${ex}. ` +
          `In ${ex}, open Withdraw → Bitcoin and finish what it asks, then press Verify and turn Auto-Buy back on.`,
        icon,
      };
    default:
      return {
        title: alert.type,
        message: "An Auto-Buy alert was raised.",
        icon,
      };
  }
}

// ── filterHistory ───────────────────────────────────────────────────────────

/**
 * Client-side history filtering (spec §4c). Each filter defaults to "all"
 * (undefined ⇒ no constraint). Pure; does not mutate the input.
 */
export function filterHistory(alerts: AutoBuyAlert[], filters: HistoryFilters): AutoBuyAlert[] {
  const { status, severity, type } = filters;
  return alerts.filter((a) => {
    if (status && status !== "all" && a.status !== status) return false;
    if (severity && severity !== "all" && a.severity !== severity) return false;
    if (type && type !== "all" && a.type !== type) return false;
    return true;
  });
}
