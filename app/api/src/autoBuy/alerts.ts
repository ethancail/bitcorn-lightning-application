// Auto-Buy failure alerts (Phase 2) — pure decision logic.
//
// Implements specs/2026-06-05-currency-adaptive-autobuy-phase-2.md §6.
// Mirrors the Phase 1 contract (currency.ts): deterministic, no I/O. The
// scheduler observes a failure/success at the point where it is already
// classified, builds a normalised signal, asks these functions what to do,
// and performs the DB write itself (see alertStore.ts). Keeping this pure is
// what makes it unit-testable in isolation (§7) without a DB or Coinbase.

/** The five canonical alert types (spec §2), plus two the Kraken path raises
 *  (kraken-autobuy P4c). The AUTOBUY_ prefix keeps these distinct from the
 *  computed TreasuryAlert types. */
export type AlertType =
  | "AUTOBUY_INSUFFICIENT_FUNDS"
  | "AUTOBUY_AUTH_FAILURE"
  | "AUTOBUY_RATE_LIMITED"
  | "AUTOBUY_ORDER_FAILED"
  | "AUTOBUY_SWEEP_FAILED"
  /** A buy below the exchange's minimum was skipped, never rounded up (STOP 2). */
  | "AUTOBUY_BUY_BELOW_MINIMUM"
  /** A withdrawal the exchange parked for approval (Kraken's approval_request_id; G1: a warning). */
  | "AUTOBUY_WITHDRAWAL_AWAITING_APPROVAL"
  /** The balance covers fewer than 2 next buys at the current multiplier (P5, E3/G3; D-P5-2: a warning). */
  | "AUTOBUY_LOW_FUNDS"
  /** A due buy skipped: the node holds no full-scope entitlement token (powerlaw-dca R2, R18). */
  | "AUTOBUY_NOT_ENTITLED"
  /** A due buy held pending: no spot price fetched within 15 minutes (powerlaw-dca R6, R11). One per outage (R20). */
  | "AUTOBUY_PRICE_UNAVAILABLE"
  /** A due buy skipped by the single-buy or a rolling cap (powerlaw-dca R4). */
  | "AUTOBUY_CAP_HIT"
  /** A due buy placed for less than base × tier because the funds were short (powerlaw-dca R32, R38, R45). */
  | "AUTOBUY_PARTIAL_BUY"
  /** The sweep found no BTC withdrawal method on the account (Kraken): nothing sent, Auto-Buy paused. */
  | "AUTOBUY_WITHDRAWALS_UNAVAILABLE"
  /** An unknown buy closed because the key changed and the new one can't find it. No success
   *  clears it: only the member, who has to look at the old account, can. */
  | "AUTOBUY_BUY_NOT_KNOWN"
  /** Bought under an earlier key, in an account the key connected since doesn't open: never
   *  withdrawn by Auto-Buy. Only the member can move it, and end the notice. */
  | "AUTOBUY_OLD_ACCOUNT_BTC"
  /** A withdrawal is due, and Coinbase lists no bitcoin account to send it from. */
  | "AUTOBUY_NO_BTC_ACCOUNT"
  /** A withdrawal is due, and the Coinbase account has less bitcoin than Auto-Buy bought:
   *  nothing is sent, and the buys wait for the next withdrawal day. */
  | "AUTOBUY_NOT_ENOUGH_BTC"
  /** A due buy waits: the membership token is missing or out of date. One per outage. */
  | "AUTOBUY_MEMBERSHIP_UNCONFIRMED"
  /** The node has another Lightning wallet than the one its withdrawal address came from:
   *  nothing is sent there any more, and Auto-Buy has stopped. */
  | "AUTOBUY_WALLET_CHANGED"
  /** Coinbase has said nothing about a withdrawal for a day. */
  | "AUTOBUY_WITHDRAWAL_UNCHECKED"
  /** Kraken won't release the bitcoin yet: its buys wait for the next withdrawal day. */
  | "AUTOBUY_WITHDRAWAL_ON_HOLD";

/** Phase 2 emits warning or critical only — never info, even though the
 *  shared AlertSeverity vocabulary allows it (spec §1). */
export type AlertSeverity = "warning" | "critical";

/** Classification of a failed Coinbase interaction. */
export type CoinbaseErrorClass = "auth" | "rate_limit" | "other";

/** Severity is owned here as the single source of truth (spec §2). The
 *  scheduler does not pass severity in — it is derived from the type so the
 *  two can never drift. */
export const SEVERITY_BY_TYPE: Record<AlertType, AlertSeverity> = {
  AUTOBUY_INSUFFICIENT_FUNDS: "warning",
  AUTOBUY_AUTH_FAILURE: "critical",
  AUTOBUY_RATE_LIMITED: "warning",
  AUTOBUY_ORDER_FAILED: "warning",
  AUTOBUY_SWEEP_FAILED: "critical",
  AUTOBUY_BUY_BELOW_MINIMUM: "warning",
  AUTOBUY_WITHDRAWAL_AWAITING_APPROVAL: "warning",
  AUTOBUY_LOW_FUNDS: "warning",
  AUTOBUY_NOT_ENTITLED: "warning",
  AUTOBUY_PRICE_UNAVAILABLE: "warning",
  AUTOBUY_CAP_HIT: "warning",
  AUTOBUY_PARTIAL_BUY: "warning",
  AUTOBUY_WITHDRAWALS_UNAVAILABLE: "critical",
  AUTOBUY_BUY_NOT_KNOWN: "warning",
  AUTOBUY_OLD_ACCOUNT_BTC: "critical",
  AUTOBUY_NO_BTC_ACCOUNT: "warning",
  AUTOBUY_NOT_ENOUGH_BTC: "warning",
  AUTOBUY_MEMBERSHIP_UNCONFIRMED: "warning",
  AUTOBUY_WALLET_CHANGED: "critical",
  AUTOBUY_WITHDRAWAL_UNCHECKED: "warning",
  AUTOBUY_WITHDRAWAL_ON_HOLD: "warning",
};

/**
 * Types where every raise is its own notice, never folded into an open one (Ethan,
 * 2026-12-28): each is about bitcoin or a buy that only the member can look after, with
 * its own amount and date. No success ends one either; the member dismisses it.
 */
export const ONE_EACH_TYPES: ReadonlySet<AlertType> = new Set<AlertType>([
  "AUTOBUY_SWEEP_FAILED", "AUTOBUY_BUY_NOT_KNOWN", "AUTOBUY_OLD_ACCOUNT_BTC",
]);

/**
 * Types raised at most once per episode (powerlaw-dca R11, R20). An episode
 * runs from the first raise until a success resolves it (`resolved_at`). A
 * dismissal hides the alert but does not end the episode, so a later tick of
 * the same outage raises nothing new; the resolving success stamps
 * `resolved_at` on the dismissed row too, and the next outage opens a fresh
 * alert. Every other type keeps the create-after-dismissal rule (§3).
 */
export const EPISODE_TYPES: ReadonlySet<AlertType> = new Set<AlertType>([
  "AUTOBUY_PRICE_UNAVAILABLE", "AUTOBUY_MEMBERSHIP_UNCONFIRMED", "AUTOBUY_NO_BTC_ACCOUNT",
  "AUTOBUY_NOT_ENOUGH_BTC", "AUTOBUY_WITHDRAWAL_UNCHECKED", "AUTOBUY_WITHDRAWAL_ON_HOLD",
  // A withdrawal under way asks every 15 minutes, also while paused (2026-12-28).
  "AUTOBUY_AUTH_FAILURE",
  // Evaluated every 15 minutes: a dismissed one came back at the next.
  "AUTOBUY_LOW_FUNDS",
]);

/** The minimal shape of an existing active alert the decision functions need.
 *  The store reads full rows; only these fields drive the create-or-dedup and
 *  auto-clear decisions. */
export interface ActiveAlertRow {
  id: number;
  type: string;
  status: string;
  consecutive_count: number;
}

/** A normalised failure observation built by the scheduler. `severity` is NOT
 *  carried here — it is derived from `type` via SEVERITY_BY_TYPE. */
export interface FailureSignal {
  type: AlertType;
  latestRunId?: number | null;
  context: Record<string, unknown>;
}

/** What the scheduler should do in response to a failure signal. */
export type AlertIntent =
  | {
      action: "create";
      type: AlertType;
      severity: AlertSeverity;
      latestRunId: number | null;
      context: Record<string, unknown>;
    }
  | {
      action: "increment";
      alertId: number;
      latestRunId: number | null;
      context: Record<string, unknown>;
    }
  | { action: "noop" };

/** An active alert the scheduler should resolve in response to a success. */
export interface AlertResolution {
  alertId: number;
}

/** Success events that auto-clear matching active alerts (spec §3). */
export type SuccessKind =
  | "buy"
  | "api_ok"
  | "sweep"
  | "approval_decided"
  | "funds_ok"
  /** A due tick found a usable spot price (powerlaw-dca R11). */
  | "price_ok"
  /** A due tick found a full-scope entitlement token (powerlaw-dca R2). */
  | "entitled"
  /**
   * A scheduled buy placed for the whole base × tier (powerlaw-dca R38). A
   * partial is a "buy" for the clears R48 names, but only a full buy ends the
   * partial-buy alert, so it has its own kind.
   */
  | "full_buy"
  /** An unknown buy closed: "it checks on its next run" is no longer so. */
  | "unknown_closed"
  /** A due tick read a token that says what the membership is, paid up or lapsed. */
  | "membership_known"
  /** A withdrawal found the bitcoin account. */
  | "btc_account_found"
  /** No withdrawal waits for bitcoin any more: it is there, or was given up, or nothing is due. */
  | "btc_wait_over"
  /** No withdrawal waits for Kraken to release it: it went out, was given up, or nothing is due. */
  | "hold_over"
  /** No withdrawal has gone without an answer for a day any more. */
  | "withdrawal_checked"
  /** The member turned Auto-Buy on again. */
  | "enabled";

// ───────────────────────────────────────────────────────────────────────
// classifyCoinbaseError
// ───────────────────────────────────────────────────────────────────────

/**
 * Single source of truth for mapping a failed Coinbase interaction to a
 * scenario class (spec §6). Used to route placement/poll failures whose only
 * signal is a free-text error_message + HTTP status:
 *   - 401 / 403            → auth        (credentials rejected)
 *   - 429 and any 5xx      → rate_limit  (throttle / outage, transient)
 *   - everything else      → other       (incl. status 0 timeout/abort/network,
 *                                          400, 404, non-JSON, empty text)
 *
 * Note (spec §6, OQ10): the listAccounts non-auth branch raises RATE_LIMITED
 * directly without this classifier — it is already known to be non-auth there.
 * This classifier only runs on the placement/poll paths.
 */
export function classifyCoinbaseError(httpStatus: number, _errorText: string): CoinbaseErrorClass {
  if (httpStatus === 401 || httpStatus === 403) return "auth";
  if (httpStatus === 429) return "rate_limit";
  if (httpStatus >= 500 && httpStatus <= 599) return "rate_limit";
  return "other";
}

// ───────────────────────────────────────────────────────────────────────
// decideAlertForFailure
// ───────────────────────────────────────────────────────────────────────

/**
 * Apply the shared create-or-dedup rule (spec §2):
 *   - if an `active` alert of the same `type` exists → increment it
 *     (never for ONE_EACH_TYPES: each of those is its own notice);
 *   - otherwise → create a new active row.
 * A `dismissed` or `resolved` alert of the same type does NOT suppress a new
 * create — a recurrence after dismissal opens a fresh active row (§3) —
 * except for EPISODE_TYPES: a dismissed row of that type whose episode is
 * still open (passed in `activeAlerts` with status 'dismissed', i.e. not yet
 * resolved) makes the raise a noop (powerlaw-dca R20).
 *
 * Returns `noop` when `signal` is null — the scheduler passes null for the
 * excluded outcomes (skipped_zero_multiplier / success states), which must
 * raise nothing (§2, §7). A cap-hit skip raises AUTOBUY_CAP_HIT since
 * powerlaw-dca (R4).
 */
export function decideAlertForFailure(
  signal: FailureSignal | null,
  activeAlerts: ActiveAlertRow[],
): AlertIntent {
  if (!signal) return { action: "noop" };

  const existing = ONE_EACH_TYPES.has(signal.type)
    ? undefined
    : activeAlerts.find((a) => a.type === signal.type && a.status === "active");
  const latestRunId = signal.latestRunId ?? null;

  if (!existing && EPISODE_TYPES.has(signal.type)) {
    const openDismissed = activeAlerts.some((a) => a.type === signal.type && a.status === "dismissed");
    if (openDismissed) return { action: "noop" };
  }

  if (existing) {
    return {
      action: "increment",
      alertId: existing.id,
      latestRunId,
      context: signal.context,
    };
  }

  return {
    action: "create",
    type: signal.type,
    severity: SEVERITY_BY_TYPE[signal.type],
    latestRunId,
    context: signal.context,
  };
}

// ───────────────────────────────────────────────────────────────────────
// updateAlertOnSuccess
// ───────────────────────────────────────────────────────────────────────

/** Which active alert types each success event clears (spec §3 auto-clear
 *  table). Kept separate per type so a `buy` does not clear auth/rate-limit
 *  (those clear on the prior `api_ok` from the same tick's listAccounts). */
const RESOLVES_BY_SUCCESS: Record<SuccessKind, AlertType[]> = {
  buy: ["AUTOBUY_INSUFFICIENT_FUNDS", "AUTOBUY_ORDER_FAILED", "AUTOBUY_BUY_BELOW_MINIMUM", "AUTOBUY_CAP_HIT"],
  api_ok: ["AUTOBUY_AUTH_FAILURE", "AUTOBUY_RATE_LIMITED"],
  // Not AUTOBUY_SWEEP_FAILED: another withdrawal going well doesn't move that bitcoin.
  sweep: ["AUTOBUY_WITHDRAWAL_AWAITING_APPROVAL", "AUTOBUY_WITHDRAWALS_UNAVAILABLE"],
  // A parked withdrawal resolved either way (granted → confirmed, or refused →
  // failed): the "awaiting approval" alert no longer describes anything.
  approval_decided: ["AUTOBUY_WITHDRAWAL_AWAITING_APPROVAL"],
  // A fresh snapshot covering 2+ next buys (P5, D-P5-3). A successful buy is
  // not evidence of that, so "buy" does not clear it.
  funds_ok: ["AUTOBUY_LOW_FUNDS"],
  // powerlaw-dca: the gate that raised each alert passing again.
  price_ok: ["AUTOBUY_PRICE_UNAVAILABLE"],
  entitled: ["AUTOBUY_NOT_ENTITLED"],
  // R38: AUTOBUY_PARTIAL_BUY is NOT in `buy` above. A partial calls the `buy`
  // clear (R48), and the fill poll calls it again, so listing it there would
  // resolve a partial's own alert the moment it was raised.
  full_buy: ["AUTOBUY_PARTIAL_BUY"],
  unknown_closed: ["AUTOBUY_ORDER_FAILED"],
  membership_known: ["AUTOBUY_MEMBERSHIP_UNCONFIRMED"],
  btc_account_found: ["AUTOBUY_NO_BTC_ACCOUNT"],
  btc_wait_over: ["AUTOBUY_NOT_ENOUGH_BTC"],
  hold_over: ["AUTOBUY_WITHDRAWAL_ON_HOLD"],
  withdrawal_checked: ["AUTOBUY_WITHDRAWAL_UNCHECKED"],
  // Not "paused: key refused" any more; if the key is still refused, it is told afresh.
  enabled: ["AUTOBUY_WALLET_CHANGED", "AUTOBUY_AUTH_FAILURE"],
};

/**
 * Given a success event and the current active alerts, return the alert ids to
 * resolve (spec §3). Idempotent at the call site: resolving an absent/already-
 * resolved alert is a no-op (this returns only ids of currently-active rows
 * whose type matches the success).
 */
export function updateAlertOnSuccess(
  successKind: SuccessKind,
  activeAlerts: ActiveAlertRow[],
): AlertResolution[] {
  const types = RESOLVES_BY_SUCCESS[successKind] ?? [];
  if (types.length === 0) return [];
  const typeSet = new Set<string>(types);
  return activeAlerts
    .filter((a) => a.status === "active" && typeSet.has(a.type))
    .map((a) => ({ alertId: a.id }));
}

// ───────────────────────────────────────────────────────────────────────
// mergeContext
// ───────────────────────────────────────────────────────────────────────

/**
 * Shallow-merge a new context over an existing context_json string (used on
 * the increment path so the active row always reflects the latest occurrence,
 * spec §1/§2). Null-safe: a missing/invalid existing JSON is treated as {}.
 */
export function mergeContext(
  existingJson: string | null | undefined,
  newContext: Record<string, unknown>,
): Record<string, unknown> {
  let base: Record<string, unknown> = {};
  if (existingJson) {
    try {
      const parsed = JSON.parse(existingJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        base = parsed as Record<string, unknown>;
      }
    } catch {
      // invalid JSON → treat as empty base
    }
  }
  return { ...base, ...newContext };
}
