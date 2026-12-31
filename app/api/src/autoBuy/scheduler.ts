import type Database from "better-sqlite3";
import { randomUUID } from "crypto";
import { createLndChainAddress, getLndChainAddresses, getLndInfo, ownsLndChainAddress } from "../lightning/lnd";
import { LND_ADDRESS_LIST_TIMEOUT_MS } from "../lightning/callDeadline";
import * as caps from "./caps";
// The scheduler reaches the exchange only through ./exchange (kraken-autobuy
// spec §2), never through a provider's client.
import * as exchange from "./exchange";
import type { ErrorClass, ExchangeFailure, ExchangeSession } from "./exchangeProvider";
import {
  selectCurrency,
  currenciesCheckedFor,
  type CurrencyPreference,
} from "./currency";
import type { AlertType, FailureSignal } from "./alerts";
import { raiseAlert as storeAlert, clearAlerts, episodeSince } from "./alertStore";
import { getBtcUsd } from "../price/btcUsdCache";
import { decide, usableSpotUsd, SPOT_MAX_AGE_MS, type Decision } from "./powerLaw";
import { entitlementOf, type Entitlement } from "./entitlement";
import { fundsCoverage, intendedBuyUsd, isLowFunds, writeKrakenSnapshot, type BalanceSnapshot } from "./balanceSnapshot";
import { decideFundedBuy, neededWithFeeRoom, orderableUsd, orderedUsdOf, shortUsd } from "./partialBuy";
import { holdSecondsFor } from "./hold";

const TICK_INTERVAL_MS = 15 * 60 * 1000;
const SWEEP_MIN_BTC = 0.0001;

// ───────────────────────────────────────────────────────────────────────
// Public entry point
// ───────────────────────────────────────────────────────────────────────

let tickHandle: ReturnType<typeof setInterval> | null = null;

export function startScheduler(db: Database.Database): void {
  if (tickHandle) return; // already running
  // Delay the first tick 30s so the API has time to finish startup, LND
  // connection is ready, etc.
  setTimeout(() => { runTickSafe(db); }, 30_000);
  tickHandle = setInterval(() => { runTickSafe(db); }, TICK_INTERVAL_MS);
  console.log("[autobuy-scheduler] started (15-min tick)");
}

export function stopScheduler(): void {
  if (tickHandle) {
    clearInterval(tickHandle);
    tickHandle = null;
  }
}

let tickInFlight = false;

async function runTickSafe(db: Database.Database): Promise<void> {
  try {
    await runTick(db);
  } catch (err) {
    console.error("[autobuy-scheduler] tick failed:", err instanceof Error ? err.stack : err);
  }
}

// Exposed for POST /api/autobuy/execute-now to trigger an out-of-band tick.
// In-process guard prevents overlapping ticks — two concurrent buys with
// distinct client_order_ids would both fill on Coinbase, doubling spend.
// Single-process guard only; multi-instance deployments would need a DB-level
// lock, but v1 runs the API as a single container so in-process is sufficient.
export async function runTick(db: Database.Database): Promise<void> {
  if (tickInFlight) {
    console.warn("[autobuy-scheduler] prior tick still running, skipping");
    return;
  }
  tickInFlight = true;
  balancesThisTick = null;
  try {
    const wallet = await checkWallet(db);
    await stepEnqueueAndPlaceBuy(db);
    await stepCheckAccount(db);
    await stepPollBuyPlaced(db);
    await stepAssignToSweep(db);
    if (wallet === "unanswered") {
      // Nothing is sent before LND has said whose wallet this is; the next tick asks again.
      console.warn("[autobuy-scheduler] LND can't say yet whose the withdrawal address is; withdrawals wait for it");
    } else {
      await stepFinishWithdrawal(db);
      await stepRunSweep(db);
    }
    await stepPollWithdraws(db);
    tellUncheckedWithdrawals(db);
    await stepBalanceSnapshotAndLowFunds(db);
  } finally {
    tickInFlight = false;
  }
}

// ───────────────────────────────────────────────────────────────────────
// Shared helpers
// ───────────────────────────────────────────────────────────────────────

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function openExchange(db: Database.Database): ExchangeSession | null {
  const opened = exchange.openSession(db);
  if (opened.kind === "ok") return opened.session;
  if (opened.kind === "corrupted") {
    // credentials_corrupted: paused, told, and null
    pauseWithReason(db, "credentials_corrupted");
    raiseAlert(db, {
      type: "AUTOBUY_AUTH_FAILURE",
      latestRunId: null,
      context: { paused_reason: "credentials_corrupted", http_status: null, source: "stored_key", error: "credentials_corrupted" },
    });
  }
  return null;
}

/**
 * Every scheduler alert goes through here (kraken-autobuy P6, D-P6-1). An alert
 * raised while Kraken is the active exchange records provider "kraken" in its
 * context, so the web words it as Kraken's even after a later switch. A
 * Coinbase alert's context is left exactly as it was, with no provider key:
 * in the web, an alert without one is Coinbase's (every alert raised before
 * this change was, and Coinbase's contexts are pinned by Suite B).
 */
function raiseAlert(db: Database.Database, signal: FailureSignal): void {
  if (exchange.activeProvider(db) !== "kraken") {
    storeAlert(db, signal);
    return;
  }
  storeAlert(db, { ...signal, context: { ...signal.context, provider: "kraken" } });
}

function pauseWithReason(db: Database.Database, reason: string): void {
  db.prepare(`UPDATE autobuy_config SET enabled = 0, paused_reason = ? WHERE id = 1`).run(reason);
}

/** openExchange gave no session: there is no key, or it couldn't be decrypted, which it has already said. */
function pauseWithoutKey(db: Database.Database): void {
  if (readConfig(db).paused_reason !== "credentials_corrupted") pauseWithReason(db, "no_credentials");
}

// Route a placement/poll failure to the right alert type by the class the
// exchange adapter gave it (spec §2/§6): auth (a 401/403 on Coinbase) routes to
// AUTH_FAILURE, rate_limit (a 429/5xx) to RATE_LIMITED, everything else to
// ORDER_FAILED. Additive only — does not change buy/pause semantics (the caller
// still writes the failed_buy row and records the failure).
function raiseOrderFailureAlert(
  db: Database.Database,
  httpStatus: number,
  cls: ErrorClass,
  errorText: string,
  runId: number,
  orderStatus: string | null,
): void {
  let type: AlertType;
  let context: Record<string, unknown>;
  if (cls === "auth") {
    type = "AUTOBUY_AUTH_FAILURE";
    context = { paused_reason: null, http_status: httpStatus, source: "order_placement", error: errorText };
  } else if (cls === "rate_limit") {
    type = "AUTOBUY_RATE_LIMITED";
    context = { http_status: httpStatus, retry_after: null, source: "order_placement", error: errorText };
  } else {
    type = "AUTOBUY_ORDER_FAILED";
    context = { latest_run_id: runId, error_code: null, error_message: errorText, order_status: orderStatus };
  }
  raiseAlert(db, { type, latestRunId: runId, context });
}

/**
 * No answer on a path where nothing is bought or sent (ruling S5, kraken-autobuy P4c).
 * A key that is refused is told on both exchanges (Coinbase since 2026-12-28, Ethan).
 * A passing fault is told where the policy says so (Kraken); on Coinbase only once a
 * withdrawal couldn't be checked for a day (tellUncheckedWithdrawals).
 */
function raiseNoAnswer(
  db: Database.Database,
  session: ExchangeSession,
  f: ExchangeFailure,
  source: string,
  latestRunId: number | null = null,
): void {
  if (f.errorClass === "auth" || exchange.policy(session).alertOnSilentPaths) {
    raiseSilentPathAlert(db, f.errorClass, f.httpStatus, f.detail, source, latestRunId);
  }
}

/**
 * The alert a failure's class names: auth pauses (credentials_invalid), as the buy path
 * does, when Auto-Buy is on; anything else is the transient RATE_LIMITED warning. See raiseNoAnswer.
 */
function raiseSilentPathAlert(
  db: Database.Database,
  cls: ErrorClass,
  httpStatus: number,
  detail: string,
  source: string,
  latestRunId: number | null = null,
): void {
  if (cls === "auth") {
    // A withdrawal is followed while paused, too: then the pause keeps what it names, or
    // saving a new key would take away "your node has a new wallet".
    if (readConfig(db).enabled) pauseWithReason(db, "credentials_invalid");
    raiseAlert(db, {
      type: "AUTOBUY_AUTH_FAILURE",
      latestRunId,
      context: { paused_reason: "credentials_invalid", http_status: httpStatus, source, error: detail },
    });
    return;
  }
  raiseAlert(db, {
    type: "AUTOBUY_RATE_LIMITED",
    latestRunId,
    context: { http_status: httpStatus, retry_after: null, source, error: detail },
  });
}

/**
 * STOP 2 (kraken-autobuy P4c): a buy below the exchange's minimum is SKIPPED
 * with its own status and a warning, and the next interval is scheduled. The
 * amount is never rounded up to the minimum, and it is not a failure.
 */
function skipBelowMinimum(
  db: Database.Database,
  cfg: { frequency: string; next_run_at: number | null; base_unit_usd: number },
  multiplier: number,
  d: RunDecision,
  intendedUsd: number,
  minimumUsd: number | null,
  source: "pre_check" | "exchange_refused",
  detail: string | null,
  /**
   * The amount the exchange was asked for, when it differs from base × tier:
   * a partial the exchange refused (powerlaw-dca R54). The ALERT names this
   * amount, so the member reads the buy that was actually refused; the ROW keeps
   * base × tier as its intended amount (R40).
   */
  orderedUsd: number = intendedUsd,
): void {
  const reason = minimumUsd !== null ? `minimum_usd=${minimumUsd}` : `exchange_refused:${detail ?? ""}`.slice(0, 200);
  const runId = insertSkippedRow(db, "skipped_below_minimum", reason, multiplier, d, intendedUsd);
  raiseAlert(db, {
    type: "AUTOBUY_BUY_BELOW_MINIMUM",
    latestRunId: runId,
    context: { intended_buy_usd: orderedUsd, minimum_usd: minimumUsd, source, error: detail },
  });
  console.log(`[autobuy-scheduler] skip: buy ${orderedUsd} below the exchange minimum ${minimumUsd ?? "(refused)"}`);
  scheduleNext(db, cfg);
}

function readConfig(db: Database.Database) {
  return db.prepare(`SELECT * FROM autobuy_config WHERE id = 1`).get() as {
    id: number;
    enabled: number;
    base_unit_usd: number;
    frequency: string;
    currency_preference: string;
    withdraw_address: string;
    /** Migration 101: the node whose wallet made withdraw_address; NULL until known. */
    withdraw_address_pubkey?: string | null;
    withdraw_address_whitelisted_at: number | null;
    /** Migration 112: 1 from an address refusal until the address is confirmed or Auto-Buy is turned on. */
    withdrawals_wait?: number;
    sweep_day_of_week: number;
    consecutive_failures: number;
    paused_reason: string | null;
    last_run_at: number | null;
    next_run_at: number | null;
    /** Migration 084. Read through exchange.activeProvider, which treats a missing column as Coinbase. */
    provider?: string;
  };
}

/**
 * The provider a new row belongs to: the node's active one (kraken-autobuy P4b).
 * Every insert into autobuy_runs and autobuy_sweeps writes it explicitly; the
 * column's DEFAULT exists only so pre-084 rows read 'coinbase'.
 */
function providerOf(db: Database.Database): "coinbase" | "kraken" {
  return exchange.activeProvider(db);
}

/**
 * The client order id for a buy (ruling D-P4-3): keyed to the INTERVAL SLOT, so
 * a retry after a crash or an unknown outcome re-derives the same id and the
 * Kraken adapter finds the order instead of placing another. A scheduled buy's
 * slot is next_run_at, which advances only after the buy is recorded; a
 * catch-up's is its oldest claimed missed slot, claimed only after the buy.
 * Kraken's free-text form: ASCII, at most 18 characters. Coinbase's adapter reads
 * the slot back from it.
 */
export function clientOrderIdFor(kind: "scheduled" | "catchup", slot: number): string {
  return `${kind === "scheduled" ? "bcab" : "bccu"}-${Math.floor(slot).toString(36)}`;
}

function frequencyToSeconds(frequency: string): number {
  switch (frequency) {
    case "daily": return 86400;
    case "weekly": return 7 * 86400;
    case "biweekly": return 14 * 86400;
    case "monthly": return 30 * 86400;
    default: return 7 * 86400;
  }
}

function computeIntendedBuy(baseUnit: number, multiplier: number): number {
  return intendedBuyUsd(baseUnit, multiplier); // the one rule, shared with the low-funds coverage (P5)
}

// ── The balance snapshot (kraken-autobuy P5; ruling S3) ────────────────────
//
// Every balance read the scheduler already makes goes through readBalances,
// which keeps them for the tick, and persists them when the provider keeps a
// snapshot (policy snapshotBalances: Kraken). The last step of a tick reads
// balances ONLY if nothing earlier in the tick did, so a tick costs at most one
// extra read (about 4 an hour at the 15-minute tick). After a buy is
// placed they are no longer current, so they are dropped and the last
// step reads again: the warning never counts money the buy just spent.

let balancesThisTick: BalanceSnapshot | null = null;

async function readBalances(
  db: Database.Database,
  session: ExchangeSession,
): Promise<Awaited<ReturnType<typeof exchange.getBalances>>> {
  const res = await exchange.getBalances(session);
  if (res.ok) {
    const { usd, usdc, btc } = res.balances;
    balancesThisTick = { usd_available: usd, usdc_available: usdc, btc_available: btc ?? 0, read_at: nowSec() };
    if (exchange.policy(session).snapshotBalances) writeKrakenSnapshot(db, res.balances, balancesThisTick.read_at);
  }
  return res;
}

// ───────────────────────────────────────────────────────────────────────
// Step 1: Enqueue scheduled + place buy
// ───────────────────────────────────────────────────────────────────────

async function stepEnqueueAndPlaceBuy(db: Database.Database): Promise<void> {
  // The member's catch-up is being weighed or sent: a buy now would be weighed against the
  // same room under the limits. A due one waits for the next tick.
  if (catchUpInFlight) return;
  const gate = caps.canSchedule(db);
  const limits = caps.checkLimits();
  if (!gate.ok) {
    // Not enabled, paused, or over the failure threshold; or, F47, a rejected limit,
    // which pauses with the setting's name as the reason. Nothing is bought. A held buy
    // may have filled, so it is still looked up each tick (resolveHeldBuy places nothing
    // now): the bitcoin it bought is recorded and swept, not stranded.
    if (!limits.ok && gate.reason === limits.reason) pauseWithReason(db, limits.reason);
    await reconcileHeldBuys(db);
    return;
  }

  // kraken-unknown-outcome F-B: a buy whose outcome is unknown is looked up
  // FIRST, before every gate below. A gate that skipped here would advance the
  // slot past an order that may have filled. While one is still unresolved,
  // nothing new is bought.
  if (await reconcileHeldBuys(db)) return;

  const cfg = readConfig(db);
  if (!cfg.withdraw_address_whitelisted_at) {
    pauseWithReason(db, "address_not_whitelisted");
    return;
  }

  const now = nowSec();
  if (cfg.next_run_at && now < cfg.next_run_at) return; // not due yet

  // If a scheduled row already exists (previous tick created one but didn't
  // transition it — e.g. because credentials were missing), let that one run.
  const pending = db.prepare(`SELECT id FROM autobuy_runs WHERE status = 'scheduled' LIMIT 1`).get() as
    | { id: number } | undefined;
  if (pending) return; // will be handled on the next step's existing path

  // powerlaw-dca R17: the entitlement and spot gates sit AFTER the due and
  // pending checks, so a tick with nothing due writes nothing.
  const nowMs = Date.now();

  // Entitlement (R2, R18). A token that is missing or out of date says nothing about
  // the membership (the node was off, or couldn't reach the treasury): the due buy
  // stays PENDING, as without a price below, and is made once the token is back
  // (Ethan, 2026-12-28). A lapsed member's token says so: a skip row, an alert, and
  // the slot advances.
  const ent = entitlementOf(db, nowMs);
  if (!ent.entitled && ent.reason !== "payment_scope") {
    raiseMembershipUnconfirmed(db, ent, cfg.next_run_at);
    console.warn(`[autobuy-scheduler] membership not confirmed (${ent.reason}); buy left pending`);
    return;
  }
  clearAlerts(db, "membership_known");
  if (!ent.entitled) {
    const runId = insertSkippedRow(db, STATUS_NOT_ENTITLED, ent.reason, null, null);
    raiseAlert(db, {
      type: "AUTOBUY_NOT_ENTITLED",
      latestRunId: runId,
      context: { reason: ent.reason, scope: ent.scope, expires_at: ent.expires_at },
    });
    console.log(`[autobuy-scheduler] skip: not entitled (${ent.reason})`);
    scheduleNext(db, cfg);
    return;
  }
  clearAlerts(db, "entitled");

  // Spot price (R6, R11): none fetched within 15 minutes -> the due buy stays
  // PENDING. No row, and the cursor is NOT advanced, so the next tick retries.
  // One alert per outage (R20, an episode type). If the outage outlasts the
  // next slot, the eventual scheduleNext records the passed-over slot as
  // skipped_missed_interval and this buy keeps the original slot (R19).
  const rate = getBtcUsd(nowMs);
  const spotUsd = usableSpotUsd(rate);
  if (spotUsd === null) {
    raiseAlert(db, {
      type: "AUTOBUY_PRICE_UNAVAILABLE",
      latestRunId: null,
      context: { price_age_ms: rate.age_ms, limit_ms: SPOT_MAX_AGE_MS, due_at: cfg.next_run_at, error: rate.last_error },
    });
    console.warn(`[autobuy-scheduler] no usable spot price (age_ms=${rate.age_ms}); buy left pending`);
    return;
  }
  clearAlerts(db, "price_ok");

  // Tier (spec §2): the fixed table, never autobuy_config.zone_multipliers.
  const d = decide(spotUsd, nowMs);
  const mult = d.multiplier;
  if (mult === 0) {
    insertSkippedRow(db, "skipped_zero_multiplier", `ratio=${d.ratio.toFixed(4)}`, 0, d);
    scheduleNext(db, cfg);
    return;
  }

  const intendedUsd = computeIntendedBuy(cfg.base_unit_usd, mult);

  // A cap-hit skip raises an alert (R4).
  const singleCap = caps.checkSingleBuyCap(intendedUsd);
  if (!singleCap.ok) {
    const runId = insertSkippedRow(db, "skipped_cap_hit", singleCap.reason, mult, d, intendedUsd);
    raiseCapHitAlert(db, runId, "single", singleCap.reason, intendedUsd, mult);
    scheduleNext(db, cfg);
    return;
  }

  const rollingCap = caps.checkRollingCaps(db, intendedUsd);
  if (!rollingCap.ok) {
    const runId = insertSkippedRow(db, "skipped_cap_hit", rollingCap.reason, mult, d, intendedUsd);
    raiseCapHitAlert(db, runId, "rolling", rollingCap.reason, intendedUsd, mult);
    scheduleNext(db, cfg);
    return;
  }

  // Need credentials to proceed — also do a balance check
  const keyReadAt = nowSec();
  const session = openExchange(db);
  if (!session) {
    pauseWithoutKey(db);
    return;
  }

  const balances = await readBalances(db, session);
  if (!balances.ok) {
    if (balances.errorClass === "auth") {
      pauseWithReason(db, "credentials_invalid");
      raiseAlert(db, {
        type: "AUTOBUY_AUTH_FAILURE",
        latestRunId: null,
        context: { paused_reason: "credentials_invalid", http_status: balances.httpStatus, source: "list_accounts", error: balances.detail },
      });
      return;
    }
    // Non-auth balance-read failure (429 / 5xx / network) — previously silent.
    // Scenario 3: raise a transient rate-limit/unavailable alert (spec §2).
    raiseAlert(db, {
      type: "AUTOBUY_RATE_LIMITED",
      latestRunId: null,
      context: { http_status: balances.httpStatus, retry_after: null, source: "list_accounts", error: balances.detail },
    });
    console.warn(`[autobuy-scheduler] account check failed: ${balances.httpStatus} ${balances.detail}`);
    return;
  }
  // Balance read ok — credentials demonstrably valid and the API reachable.
  // Clear any active auth / rate-limit alerts (spec §3 aggressive api_ok clear).
  clearAlerts(db, "api_ok");

  // STOP 2: base × tier below the exchange's minimum → skipped, never rounded up.
  // powerlaw-dca R47: this check on the FULL amount runs first and raises
  // BUY_BELOW_MINIMUM, as before the partial-buy rule existed. A minimum that
  // cannot be read is no reason to skip a full buy: the exchange still refuses a
  // too-small order, which lands below. (Coinbase's is read live with a $1.00
  // fallback, R36, so only Kraken's can be unreadable.) R6: Kraken's minimum uses
  // the decision price.
  const minimum = await exchange.buyMinimumUsd(session, spotUsd);
  if (minimum.ok && intendedUsd < minimum.minimumUsd) {
    skipBelowMinimum(db, cfg, mult, d, intendedUsd, minimum.minimumUsd, "pre_check", null);
    return;
  }

  // Both USD and USDC balances (an absent or unreadable one reads 0, in the
  // adapter). E9 (ruling D-P4-8): a provider that cannot buy with USDC buys USD,
  // whatever the preference says. decideFundedBuy (powerlaw-dca R32 follow-up)
  // then sizes the order: base × tier when the balances cover it plus the
  // provider's fee room (R35, R49), otherwise a partial of what one allowed
  // balance can buy (R37, R45), or nothing (R36, R39, R50).
  const usdBalance = balances.balances.usd;
  const usdcBalance = balances.balances.usdc;

  const pol = exchange.policy(session);
  const preference = (pol.usdcBuys ? cfg.currency_preference : "usd_only") as CurrencyPreference;
  const currenciesChecked = currenciesCheckedFor(preference);
  const funded = decideFundedBuy({
    intendedUsd,
    preference,
    usdBalance,
    usdcBalance,
    feeRoom: pol.buyFeeRoom,
    minimumUsd: minimum.ok ? minimum.minimumUsd : null,
  });
  if (funded.kind === "skip") {
    // Shortfall: nothing at or above the minimum is affordable — skip, place no
    // order (§7). R39: the minimum the partial was weighed against rides in the
    // alert; null when it could not be read (R50).
    const detail =
      preference === "usd_only"  ? `usd_balance=${usdBalance}`
    : preference === "usdc_only" ? `usdc_balance=${usdcBalance}`
    :                              `usd_balance=${usdBalance};usdc_balance=${usdcBalance}`;
    const scope =
      preference === "usd_only"  ? `(usd_only) usd=${usdBalance}`
    : preference === "usdc_only" ? `(usdc_only) usdc=${usdcBalance}`
    :                              `(both) usd=${usdBalance} usdc=${usdcBalance}`;
    const runId = insertSkippedRow(db, "skipped_insufficient_funds", detail, mult, d, intendedUsd, currenciesChecked);
    raiseAlert(db, {
      type: "AUTOBUY_INSUFFICIENT_FUNDS",
      latestRunId: runId,
      context: {
        currencies_checked: currenciesChecked,
        usd_balance: usdBalance,
        usdc_balance: usdcBalance,
        intended_buy_usd: intendedUsd,
        minimum_usd: funded.minimumUsd,
      },
    });
    console.log(`[autobuy-scheduler] skip: insufficient funds ${scope} need=${intendedUsd} orderable=${funded.orderableUsd} minimum=${funded.minimumUsd ?? "unreadable"}`);
    scheduleNext(db, cfg);
    return;
  }
  const currency = funded.currency;
  const orderUsd = funded.usd; // never more than base × tier (R45)

  // All checks pass — place the buy in the selected currency.
  // The held row is written before the order leaves (as a withdrawal is), so an
  // unknown outcome and a stop of the app are the same thing: the next tick looks
  // the order up first, before every check (reconcileHeldBuys). A first buy has no
  // slot yet, and gets one with it. The switch is read again in the same step, and once
  // more directly before the order leaves: the exchange's answers can take a while, and a
  // member who pressed Pause meanwhile buys nothing. The slot stays, as when Pause came
  // before the round.
  const slot = cfg.next_run_at || now;
  cfg.next_run_at = slot;
  const partial = funded.kind === "partial";
  const runId = db.transaction(() => {
    if (!caps.canSchedule(db).ok) return null;
    db.prepare(`UPDATE autobuy_config SET next_run_at = ? WHERE id = 1`).run(slot);
    return insertHeldRow(db, {
      slot, multiplier: mult, d, baseUnitUsd: cfg.base_unit_usd, intendedUsd,
      errorCode: partial ? partialReasonCode(orderUsd) : null,
      currenciesChecked, currency, keyReadAt,
    });
  }).immediate();
  if (runId === null) {
    console.log("[autobuy-scheduler] paused while the buy was being weighed; nothing bought");
    return;
  }
  const placed = await exchange.buy(session, orderUsd, currency, clientOrderIdFor("scheduled", slot), () => caps.canSchedule(db).ok);
  if (!placed.ok) {
    // Its outcome is known: the row it ends with is written below.
    if (placed.delivery !== "unknown") dropWrittenBuy(db, runId);
    if (placed.calledOff) {
      console.log("[autobuy-scheduler] paused before the order left; nothing bought");
      return;
    }
    if (placed.belowMinimum) {
      skipBelowMinimum(db, cfg, mult, d, intendedUsd, null, "exchange_refused", placed.detail, orderUsd);
      return;
    }
    if (placed.delivery === "unknown") {
      // The order may exist and the adapter's lookup did not find it.
      // HOLD THE SLOT: no failed_buy row and next_run_at NOT advanced.
      // The held row (F-A) keeps this decision, so the next tick's lookup
      // (reconcileHeldBuys) records the order as it was placed, or re-places
      // it under the same client order id if it never existed. Amendment A:
      // this still counts as a failure, so repeated unknowns pause at the threshold.
      raiseAlert(db, {
        type: "AUTOBUY_ORDER_FAILED",
        latestRunId: null,
        context: { latest_run_id: null, error_code: "outcome_unknown", error_message: placed.detail.slice(0, 500), order_status: null, intended_buy_usd: intendedUsd },
      });
      caps.recordFailure(db);
      console.warn(`[autobuy-scheduler] buy outcome unknown; slot held for reconciliation: ${placed.detail}`);
      return;
    }
    const failedId = insertFailedBuyRow(db, placed.detail, mult, d, intendedUsd, null, currenciesChecked);
    raiseOrderFailureAlert(db, placed.httpStatus, placed.errorClass, placed.detail, failedId, null);
    caps.recordFailure(db);
    scheduleNext(db, cfg);
    return;
  }

  // The same order twice, from two processes on one slot (an update's old
  // container still stopping): one row, or its bitcoin would be swept twice.
  if (recordedRunId(db, session.provider, placed.orderId) !== null) {
    console.warn(`[autobuy-scheduler] order=${placed.orderId} is already recorded; no second row`);
    dropWrittenBuy(db, runId);
    advanceIfStillAt(db, cfg.next_run_at);
    return;
  }

  // R40, recording without a migration: intended_buy_usd stays base × tier; a
  // partial carries its ordered amount in error_code; filled_usd (at the poll)
  // is the actual.
  recordWrittenAsPlaced(db, runId, placed.orderId, now);
  // Buy placed successfully — clear any active insufficient-funds / order-failed
  // alerts (spec §3). Auth / rate-limit already cleared via the api_ok above.
  // R48: a partial is a buy for this clear too.
  clearAlerts(db, "buy");
  if (funded.kind === "partial") {
    // R38, R45: one alert per partial, deduped by the shared rule (a second
    // partial while one is active increments it). Raised after the `buy` clear,
    // which does not list this type anyway.
    raiseAlert(db, {
      type: "AUTOBUY_PARTIAL_BUY",
      latestRunId: runId,
      context: {
        intended_buy_usd: intendedUsd,
        ordered_usd: orderUsd,
        short_usd: shortUsd(intendedUsd, orderUsd),
        available_usd: funded.availableUsd,
        currency,
        multiplier: mult,
      },
    });
  } else {
    clearAlerts(db, "full_buy"); // R38: only a full buy ends the partial-buy alert
  }
  balancesThisTick = null; // the read above predates this buy (P5)
  scheduleNext(db, cfg);
  console.log(`[autobuy-scheduler] placed ${partial ? "PARTIAL " : ""}buy order=${placed.orderId} ${currency.toLowerCase()}=${orderUsd}${partial ? ` of ${intendedUsd}` : ""} tier=${mult}x ratio=${d.ratio.toFixed(4)}`);
}

/** A buy is due, and the node's token can't say what the membership is. One notice per outage. */
function raiseMembershipUnconfirmed(db: Database.Database, ent: Extract<Entitlement, { entitled: false }>, dueAt: number | null): void {
  raiseAlert(db, {
    type: "AUTOBUY_MEMBERSHIP_UNCONFIRMED",
    latestRunId: null,
    context: { reason: ent.reason, expires_at: ent.expires_at, due_at: dueAt },
  });
}

/**
 * The reason code a partial buy's run row carries (R40): the ordered amount, to
 * the cent. The web's runReasonText reads it; it is a wire value, like the
 * other codes the Reason column shows.
 */
export function partialReasonCode(orderedUsd: number): string {
  return `partial_funds:ordered=${orderedUsd.toFixed(2)}`;
}

/**
 * The decision as of `nowMs`: the usable spot price run through the model, or
 * null when no price was fetched within 15 minutes. For the readers off the
 * buy path (the missed summary, the low-funds step, GET /status, the Kraken
 * minimum warning), which must use the same tier the next buy would.
 */
export function currentDecision(nowMs: number = Date.now()): Decision | null {
  const spot = usableSpotUsd(getBtcUsd(nowMs));
  return spot === null ? null : decide(spot, nowMs);
}

/**
 * `skipped_not_entitled`: a due buy the entitlement gate refused (powerlaw-dca
 * R2). A wire value, like the other statuses: it reaches the history filter and
 * the web StatusBadge. The `skipped_` prefix keeps it with the declines.
 */
const STATUS_NOT_ENTITLED = "skipped_not_entitled";

/** The decision columns migration 090 adds (R10, R14); NULL on rows with no decision. */
type RunDecision = Pick<Decision, "decision_price_usd" | "model_a" | "model_b" | "fair_value_usd" | "ratio"> | null;
const DECISION_COLUMNS = "decision_price_usd, model_a, model_b, fair_value_usd, ratio";
function decisionValues(d: RunDecision): Array<number | null> {
  return d
    ? [d.decision_price_usd, d.model_a, d.model_b, d.fair_value_usd, d.ratio]
    : [null, null, null, null, null];
}

function raiseCapHitAlert(
  db: Database.Database,
  runId: number,
  cap: "single" | "rolling",
  reason: string,
  intendedUsd: number,
  multiplier: number,
): void {
  raiseAlert(db, {
    type: "AUTOBUY_CAP_HIT",
    latestRunId: runId,
    context: { cap, reason, intended_buy_usd: intendedUsd, multiplier },
  });
  console.log(`[autobuy-scheduler] skip: ${cap} cap hit (${reason}) need=${intendedUsd}`);
}

// z_score and zone are written NULL from powerlaw-dca on (S7); the columns stay.
function insertSkippedRow(
  db: Database.Database,
  status: string,
  reason: string,
  multiplier: number | null,
  d: RunDecision,
  intendedUsd: number | null = null,
  currenciesChecked: string | null = null,
): number {
  const now = nowSec();
  const info = db.prepare(
    `INSERT INTO autobuy_runs
       (scheduled_for, z_score, zone, multiplier, base_unit_usd, intended_buy_usd,
        status, error_code, currencies_checked, created_at, updated_at, provider, ${DECISION_COLUMNS})
     VALUES (?, NULL, NULL, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(now, multiplier, intendedUsd, status, reason, currenciesChecked, now, now, providerOf(db), ...decisionValues(d));
  return Number(info.lastInsertRowid);
}

function insertFailedBuyRow(
  db: Database.Database,
  errorMessage: string,
  multiplier: number,
  d: RunDecision,
  intendedUsd: number,
  orderId: string | null,
  currenciesChecked: string | null = null,
): number {
  const now = nowSec();
  const info = db.prepare(
    `INSERT INTO autobuy_runs
       (scheduled_for, z_score, zone, multiplier, base_unit_usd, intended_buy_usd,
        status, coinbase_order_id, error_message, currencies_checked, created_at, updated_at, provider, ${DECISION_COLUMNS})
     VALUES (?, NULL, NULL, ?, NULL, ?, 'failed_buy', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(now, multiplier, intendedUsd, orderId, errorMessage.slice(0, 500), currenciesChecked, now, now, providerOf(db), ...decisionValues(d));
  return Number(info.lastInsertRowid);
}

/**
 * THE STATUS VALUE `buy_outcome_unknown` (kraken-unknown-outcome F-A, rulings
 * 2026-12-14): a buy whose order may exist on the exchange, sent but never
 * confirmed (the connection dropped and the adapter's lookup did not find it, or the
 * app stopped before the answer: the row is written before the order is sent).
 * A WIRE VALUE like the others: it reaches GET /status (`in_flight`, `recent`),
 * the history filter and the web StatusBadge.
 *
 * The row is the held slot, and it carries the decision the order was placed
 * on, so whatever the next tick finds is recorded as it was placed:
 *   · scheduled_for  the slot the client order id is keyed to (a scheduled
 *                    buy), or the moment of a catch-up; a catch-up's id is keyed
 *                    to its OLDEST CLAIMED missed slot (the rows it claims)
 *   · multiplier, intended_buy_usd, the decision columns, currency_used,
 *     currencies_checked  the decision
 *   · error_code     a partial's ordered amount (partialReasonCode), else NULL
 * No migration: autobuy_runs.status is free TEXT (034).
 *
 * It is in flight: the provider switch refuses while one exists (the drain
 * guard), Execute Now refuses (prepareExecuteNow), and the buy step buys
 * nothing new until each is resolved (reconcileHeldBuys). The rolling caps count
 * it, for what was ordered (caps.ts spentSince).
 */
export const STATUS_OUTCOME_UNKNOWN = "buy_outcome_unknown";

/**
 * A held buy closed without an answer (Ethan, 2026-12-28): the key was changed
 * after the order was sent, and the new one doesn't find it. The order may be in
 * the account the old key was for, so it is never placed again; the member is told
 * to look there. Terminal, a wire value like the others, and never counted by the
 * caps: nothing is known to have been spent.
 */
const STATUS_NOT_KNOWN = "buy_not_known";

type HeldRow = {
  id: number;
  created_at: number;
  updated_at: number;
  scheduled_for: number;
  multiplier: number | null;
  intended_buy_usd: number;
  error_code: string | null;
  currency_used: string | null;
};

function insertHeldRow(
  db: Database.Database,
  h: {
    slot: number;
    multiplier: number;
    d: RunDecision;
    baseUnitUsd: number;
    intendedUsd: number;
    errorCode: string | null;
    currenciesChecked: string;
    currency: string;
    /** When the key the order was sent with was read. It becomes created_at, which
     *  resolveHeldBuy compares with the key's own connected_at: a key saved while
     *  the order was on its way is a newer one. */
    keyReadAt: number;
  },
): number {
  const info = db.prepare(
    `INSERT INTO autobuy_runs
       (scheduled_for, z_score, zone, multiplier, base_unit_usd, intended_buy_usd,
        status, error_code, currencies_checked, currency_used, created_at, updated_at, provider, ${DECISION_COLUMNS})
     VALUES (?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    h.slot, h.multiplier, h.baseUnitUsd, h.intendedUsd, STATUS_OUTCOME_UNKNOWN, h.errorCode,
    h.currenciesChecked, h.currency, h.keyReadAt, nowSec(), providerOf(db), ...decisionValues(h.d),
  );
  return Number(info.lastInsertRowid);
}

/** The exchange took the order just sent: the row written for it is that buy, made now. */
function recordWrittenAsPlaced(db: Database.Database, runId: number, orderId: string, now: number): void {
  db.prepare(`UPDATE autobuy_runs SET status = 'buy_placed', coinbase_order_id = ?, scheduled_for = ?, updated_at = ? WHERE id = ?`)
    .run(orderId, now, now, runId);
}

/** The order just sent bought nothing, or another row has it: the row written for it goes, and what it claimed is free again. */
function dropWrittenBuy(db: Database.Database, runId: number): void {
  db.transaction(() => {
    db.prepare(`UPDATE autobuy_runs SET claimed_by_run_id = NULL WHERE claimed_by_run_id = ?`).run(runId);
    db.prepare(`DELETE FROM autobuy_runs WHERE id = ? AND status = ?`).run(runId, STATUS_OUTCOME_UNKNOWN);
  }).immediate();
}

/** Is any buy's outcome unknown? (Execute Now's refusal; GET /status.) */
export function hasHeldBuy(db: Database.Database): boolean {
  return db.prepare(`SELECT 1 FROM autobuy_runs WHERE status = ? LIMIT 1`).get(STATUS_OUTCOME_UNKNOWN) !== undefined;
}

/** The oldest missed slot a held catch-up claimed, or null for a scheduled buy. */
function heldCatchUpSlot(db: Database.Database, runId: number): number | null {
  const row = db.prepare(`SELECT MIN(scheduled_for) AS slot FROM autobuy_runs WHERE claimed_by_run_id = ?`).get(runId) as { slot: number | null };
  return row.slot;
}

/**
 * F-B: look each held buy up, placing nothing, before any gate runs. Returns
 * true while any stays unresolved, and the buy step then buys nothing new.
 *
 *   found          → buy_placed under the order's id, with the decision the row
 *                    holds; a scheduled slot advances; the failure counter
 *                    resets (decision 4)
 *   not found      → re-placed under the SAME client order id at the ORIGINAL
 *                    amount and currency, after entitlement and the caps only;
 *                    while a limit is rejected (F47), or the membership isn't
 *                    known (no token in date), it stays held instead
 *                    (decision 2: never re-sized, no price, tier, minimum or
 *                    funds gate). A gate that refuses settles the row as that
 *                    skip; the exchange's answer settles it as for any buy.
 *   not found, and the key was connected after the order was sent
 *                  → never placed again: closed as buy_not_known, with an alert.
 *                    The order may be in the account the old key was for. A new
 *                    key of the SAME account finds the order, which is recorded
 *                    as above
 *   not found, and Auto-Buy is off
 *                  → not placed: closed once the order would be listed if it existed
 *                    (LISTED_AFTER_SEC), so a member who paused isn't bound by it
 *   lookup failed  → stays held, no failed_buy row, and the next tick asks again
 *                    (G3), whichever key it is. It counts as a failure only when the
 *                    key was refused: an outage of the exchange turns nothing off
 *
 * Only a provider whose policy has reconcileBuys holds buys (both do).
 */
async function reconcileHeldBuys(db: Database.Database): Promise<boolean> {
  if (!exchange.activePolicy(db).reconcileBuys) return false;
  const held = db.prepare(
    `SELECT id, created_at, updated_at, scheduled_for, multiplier, intended_buy_usd, error_code, currency_used
       FROM autobuy_runs WHERE status = ? AND provider = ? ORDER BY id`,
  ).all(STATUS_OUTCOME_UNKNOWN, providerOf(db)) as HeldRow[];
  if (held.length === 0) return false;

  const keySince = exchange.keyConnectedAt(db); // read with the session: the same key
  const session = openExchange(db);
  if (!session) {
    if (readConfig(db).enabled) pauseWithoutKey(db); // an earlier pause keeps its reason
    return true;
  }
  let unresolved = false;
  for (const row of held) {
    if (!(await resolveHeldBuy(db, session, row, keySince))) unresolved = true;
  }
  return unresolved;
}

/** One held buy. True when it is resolved, false when it stays held. */
async function resolveHeldBuy(db: Database.Database, session: ExchangeSession, row: HeldRow, keySince: number | null): Promise<boolean> {
  const catchUpSlot = heldCatchUpSlot(db, row.id);
  const catchUp = catchUpSlot !== null;
  const clientOrderId = catchUp ? clientOrderIdFor("catchup", catchUpSlot) : clientOrderIdFor("scheduled", row.scheduled_for);

  const found = await exchange.findBuy(session, clientOrderId);
  if (!found.ok) {
    const on = readConfig(db).enabled === 1; // a pause keeps its reason
    raiseSilentPathAlert(db, found.errorClass, found.httpStatus, found.detail, "order_lookup", row.id);
    if (on && found.errorClass === "auth") caps.recordFailure(db);
    console.warn(`[autobuy-scheduler] held buy ${clientOrderId}: lookup failed, still held: ${found.detail}`);
    return false;
  }
  clearAlerts(db, "api_ok"); // the key works and the exchange answers
  if (found.orderId && recordedRunId(db, session.provider, found.orderId) !== null) {
    // Another process recorded it: this row must not count it a second time.
    db.prepare(`UPDATE autobuy_runs SET status = 'failed_buy', error_code = 'order_already_recorded', updated_at = ? WHERE id = ?`).run(nowSec(), row.id);
    if (!catchUp) advanceIfStillAt(db, row.scheduled_for);
    return true;
  }
  if (found.orderId) {
    recordHeldAsPlaced(db, row, found.orderId, catchUp);
    console.log(`[autobuy-scheduler] held buy ${clientOrderId} found: order=${found.orderId}`);
    return true;
  }

  // Not found with a key newer than the order. In doubt (the same second) too.
  if (keySince === null || keySince >= row.created_at) {
    closeNotKnown(db, row, catchUp);
    console.warn(`[autobuy-scheduler] held buy ${clientOrderId} not found with the key connected since; closed as not known, not placed again`);
    return true;
  }

  // Not found, and a limit is rejected (F47): nothing may be placed, so it stays held.
  if (!caps.checkLimits().ok) return false;

  // Not found, and Auto-Buy is off (also since this tick began): never placed now. Closed,
  // or it would hold up a change of exchange, and be placed when Auto-Buy is turned on.
  if (!caps.canSchedule(db).ok) {
    if (nowSec() - row.updated_at < LISTED_AFTER_SEC) return false; // it may not be listed yet
    settleHeld(db, row, catchUp, "failed_buy", "not_placed_while_paused");
    clearAlerts(db, "unknown_closed");
    console.log(`[autobuy-scheduler] held buy ${clientOrderId} never reached the exchange; closed, Auto-Buy is off`);
    return true;
  }

  // Not found: the order never reached the exchange. Entitlement and the caps only.
  const ent = entitlementOf(db, Date.now());
  if (!ent.entitled && ent.reason !== "payment_scope") {
    // Not known whether the membership is paid up: it stays held, and nothing failed.
    raiseMembershipUnconfirmed(db, ent, row.scheduled_for);
    return false;
  }
  clearAlerts(db, "membership_known");
  if (!ent.entitled) {
    settleHeld(db, row, catchUp, STATUS_NOT_ENTITLED, ent.reason);
    raiseAlert(db, {
      type: "AUTOBUY_NOT_ENTITLED",
      latestRunId: row.id,
      context: { reason: ent.reason, scope: ent.scope, expires_at: ent.expires_at },
    });
    return true;
  }
  const multiplier = row.multiplier ?? 0;
  // The single-buy cap does not bind a confirmed catch-up (D4), as on its own path.
  const capCheck = catchUp ? { ok: true as const } : caps.checkSingleBuyCap(row.intended_buy_usd);
  const cap = capCheck.ok ? caps.checkRollingCaps(db, row.intended_buy_usd, row.id) : capCheck;
  if (!cap.ok) {
    settleHeld(db, row, catchUp, "skipped_cap_hit", cap.reason);
    raiseCapHitAlert(db, row.id, capCheck.ok ? "rolling" : "single", cap.reason, row.intended_buy_usd, multiplier);
    return true;
  }

  const orderedUsd = orderedUsdOf(row);
  const currency = (row.currency_used ?? "USD") as "USD" | "USDC";
  db.prepare(`UPDATE autobuy_runs SET updated_at = ? WHERE id = ?`).run(nowSec(), row.id); // sent (again) now
  const placed = await exchange.buy(session, orderedUsd, currency, clientOrderId, () => caps.canSchedule(db).ok);
  if (placed.ok) {
    recordHeldAsPlaced(db, row, placed.orderId, catchUp);
    console.log(`[autobuy-scheduler] held buy ${clientOrderId} not found; re-placed: order=${placed.orderId}`);
    return true;
  }
  if (placed.calledOff) return false; // paused before it left: a later tick closes it, as above
  if (placed.belowMinimum) {
    settleHeld(db, row, catchUp, "skipped_below_minimum", `exchange_refused:${placed.detail}`.slice(0, 200));
    raiseAlert(db, {
      type: "AUTOBUY_BUY_BELOW_MINIMUM",
      latestRunId: row.id,
      context: { intended_buy_usd: orderedUsd, minimum_usd: null, source: "exchange_refused", error: placed.detail },
    });
    return true;
  }
  if (placed.delivery === "unknown") {
    raiseAlert(db, {
      type: "AUTOBUY_ORDER_FAILED",
      latestRunId: null,
      context: { latest_run_id: null, error_code: "outcome_unknown", error_message: placed.detail.slice(0, 500), order_status: null, intended_buy_usd: row.intended_buy_usd },
    });
    caps.recordFailure(db);
    return false;
  }
  if (placed.delivery === "not_sent") {
    // Its own lookup failed before placing: nothing was sent, so it stays held.
    raiseSilentPathAlert(db, placed.errorClass, placed.httpStatus, placed.detail, "order_lookup", row.id);
    if (placed.errorClass === "auth") caps.recordFailure(db);
    return false;
  }
  // The exchange refused it outright: a failed buy, as on the buy path.
  settleHeld(db, row, catchUp, "failed_buy", null, placed.detail);
  raiseOrderFailureAlert(db, placed.httpStatus, placed.errorClass, placed.detail, row.id, null);
  caps.recordFailure(db);
  return true;
}

/**
 * Close a held buy that can't be known any more. A scheduled slot advances. A
 * catch-up KEEPS its claimed intervals, unlike settleHeld: released, they would be
 * offered again, and the order that covered them may have bought.
 */
function closeNotKnown(db: Database.Database, row: HeldRow, catchUp: boolean): void {
  db.prepare(`UPDATE autobuy_runs SET status = ?, updated_at = ? WHERE id = ?`).run(STATUS_NOT_KNOWN, nowSec(), row.id);
  if (!catchUp) scheduleNext(db, readConfig(db));
  clearAlerts(db, "unknown_closed");
  raiseAlert(db, {
    type: "AUTOBUY_BUY_NOT_KNOWN",
    latestRunId: row.id,
    context: { ordered_usd: orderedUsdOf(row), sent_at: row.created_at },
  });
}

/** The run that already carries this order, or null. */
function recordedRunId(db: Database.Database, provider: string, orderId: string): number | null {
  const row = db.prepare(`SELECT id FROM autobuy_runs WHERE provider = ? AND coinbase_order_id = ? LIMIT 1`).get(provider, orderId) as { id: number } | undefined;
  return row?.id ?? null;
}

/** Move the schedule past `slot`, unless whoever recorded the slot's order did. */
function advanceIfStillAt(db: Database.Database, slot: number | null): void {
  const cfg = readConfig(db);
  if (cfg.next_run_at === slot) scheduleNext(db, cfg);
}

/** A held buy whose order exists: buy_placed, recorded as it was placed. */
function recordHeldAsPlaced(db: Database.Database, row: HeldRow, orderId: string, catchUp: boolean): void {
  const now = nowSec();
  db.prepare(`UPDATE autobuy_runs SET status = 'buy_placed', coinbase_order_id = ?, updated_at = ? WHERE id = ?`).run(orderId, now, row.id);
  caps.resetFailureCounter(db); // decision 4: a reconciled buy ends the unknown episode
  clearAlerts(db, "buy");
  const orderedUsd = orderedUsdOf(row);
  if (orderedUsd < row.intended_buy_usd) {
    // The ORIGINAL decision was a partial: the member is told now (the unknown
    // outcome raised nothing). The balance it was weighed against is not kept.
    raiseAlert(db, {
      type: "AUTOBUY_PARTIAL_BUY",
      latestRunId: row.id,
      context: {
        intended_buy_usd: row.intended_buy_usd,
        ordered_usd: orderedUsd,
        short_usd: shortUsd(row.intended_buy_usd, orderedUsd),
        available_usd: null,
        currency: row.currency_used,
        multiplier: row.multiplier,
      },
    });
  } else {
    clearAlerts(db, "full_buy");
  }
  balancesThisTick = null; // the balance read before this predates the buy
  if (!catchUp) scheduleNext(db, readConfig(db));
}

/**
 * A held buy that was never placed and now will not be: the row becomes the
 * skip or failure that settled it. A scheduled slot advances; a catch-up's
 * claimed intervals are released, so they stay claimable.
 */
function settleHeld(
  db: Database.Database,
  row: HeldRow,
  catchUp: boolean,
  status: string,
  errorCode: string | null,
  errorMessage: string | null = null,
): void {
  const now = nowSec();
  db.prepare(`UPDATE autobuy_runs SET status = ?, error_code = ?, error_message = ?, updated_at = ? WHERE id = ?`)
    .run(status, errorCode, errorMessage === null ? null : errorMessage.slice(0, 500), now, row.id);
  if (catchUp) {
    db.prepare(`UPDATE autobuy_runs SET claimed_by_run_id = NULL, updated_at = ? WHERE claimed_by_run_id = ?`).run(now, row.id);
  } else {
    scheduleNext(db, readConfig(db));
  }
}

export type ExecuteNowRefusal = "not_enabled" | "tick_in_flight" | "buy_outcome_unknown" | "schedule_moved";

/**
 * POST /api/autobuy/execute-now's guard and cursor write (F-C). Refused while
 * Auto-Buy is not enabled, while a tick is running, while a buy's outcome is
 * unknown, or when the buy it is for has moved; otherwise it moves next_run_at to now, which makes the scheduled
 * buy due, and the route then runs a tick. Moving the cursor while a buy is
 * held would key a NEW client order id, so the held order would never be
 * looked up and a second one would be placed (G1). Synchronous, so no tick can
 * start between this check and the route's runTick.
 *
 * `expected` is the next_run_at the page showed when the member pressed: the buy the
 * press is for. Once that has moved, the buy was made (or the schedule changed), and a
 * press whose first answer got lost would be a second buy (bug hunt 3, finding 3).
 *
 * A buy that is already due keeps its slot, for the same reason as a held one: its
 * order may exist from a tick the app stopped in, and only the same id finds it.
 */
export function prepareExecuteNow(db: Database.Database, expected: number | null): ExecuteNowRefusal | null {
  const cfg = readConfig(db);
  if (!cfg || cfg.enabled !== 1) return "not_enabled";
  if (tickInFlight || catchUpInFlight) return "tick_in_flight";
  if (hasHeldBuy(db)) return "buy_outcome_unknown";
  if (cfg.next_run_at !== expected) return "schedule_moved";
  const now = nowSec();
  if (cfg.next_run_at === null || cfg.next_run_at > now) {
    db.prepare(`UPDATE autobuy_config SET next_run_at = ? WHERE id = 1`).run(now);
  }
  return null;
}

/** Is a tick running right now? GET /status says so: a page that lost Execute Now's answer waits for its end. */
export function isTickInFlight(): boolean {
  return tickInFlight;
}

/**
 * THE STATUS VALUE `skipped_missed_interval` — ITS CONTRACT.
 *
 * ⚠ THIS IS A WIRE VALUE, NOT AN API-INTERNAL TOKEN. It crosses the HTTP
 * boundary in BOTH directions and is therefore load-bearing API:
 *   · OUT — as `autobuy_runs.status` in GET /api/autobuy/status (`recent`)
 *     and GET /api/autobuy/history (`rows`).
 *   · IN  — the history route filters on exact equality against whatever
 *     string the client sends (`WHERE status = ?`), and the web filter
 *     `<option value="skipped_missed_interval">` sends precisely this token.
 * Renaming it silently breaks any saved filter and any stored row. Treat it
 * as a released string.
 *
 * WHAT IT MEANS: a scheduled interval that ELAPSED WITHOUT A TICK EVALUATING
 * IT. It is NOT one of the four `skipped_*` values, all of which mean "a tick
 * ran and declined for reason X". A passed-over interval had no tick at all,
 * and saying the scheduler declined would be the exact misdescription this
 * whole arc exists to remove.
 *
 * WHAT MAY CONSUME IT: display and filtering only. No API-side code branches
 * on it, and none should — `caps.checkRollingCaps` and the status payload's
 * in-flight list both ENUMERATE the states they include, so this value is
 * excluded by construction rather than by an explicit test.
 *
 * WHAT MAY NOT: it must not be read as evidence of a decision, a spend, or a
 * failure. These rows carry no `filled_usd` and never will.
 *
 * The `skipped_` prefix is deliberate, so the web StatusBadge fallback and any
 * future `LIKE 'skipped_%'` query degrade sensibly.
 *
 * Spec: bitcorn-research/specs/2026-09-14-autobuy-scheduler-catchup-clamp-spec.md §3 R3.
 */
const STATUS_MISSED_INTERVAL = "skipped_missed_interval";

/**
 * Advance the cursor, CLAMPED so it can never land in the past, and record
 * every whole interval the clamp stepped over.
 *
 * Before the clamp, a cursor k intervals stale advanced by exactly one
 * increment per tick, so the scheduler bought k times across k consecutive
 * ticks — a burst nobody chose. Now it fires once and resumes.
 *
 * §1.5 (settled by Ethan, OVERRIDING the recommendation to preserve phase):
 * the cadence RE-PHASES. `base = max(stored, now)`, so a member whose weekly
 * buy landed on Mondays resumes on whatever weekday recovery happened. The
 * rejected alternative — advance to the next ORIGINAL slot — is recorded in
 * the spec; it is not what this implements.
 *
 * Spec: …-catchup-clamp-spec.md §2 (C1–C4), §3 (R1).
 */
function scheduleNext(
  db: Database.Database,
  cfg: { frequency: string; next_run_at: number | null; base_unit_usd: number },
): void {
  const now = nowSec();
  const increment = frequencyToSeconds(cfg.frequency);
  const stored = cfg.next_run_at && cfg.next_run_at > 0 ? cfg.next_run_at : now;

  // C1: never behind now. For a current or future cursor this is `stored` and
  // the behaviour is exactly today's; the clamp bites ONLY when stored < now.
  const base = Math.max(stored, now);
  const nextRunAt = base + increment;

  // C3/R1: how many whole intervals did the cursor pass over? The tick that is
  // running consumed the slot at `stored`, and `base` consumes the slot at
  // `now`, so the genuinely passed-over slots are i = 1 … k-1. A current,
  // future or null cursor gives k <= 1 and the loop body never runs.
  const k = stored < now ? Math.ceil((now - stored) / increment) : 0;
  // One step: rows without the moved date would be written again, and offered to the member twice.
  db.transaction(() => {
    for (let i = 1; i < k; i++) {
      insertMissedIntervalRow(db, stored + i * increment, cfg.base_unit_usd);
    }
    db.prepare(`UPDATE autobuy_config SET last_run_at = ?, next_run_at = ? WHERE id = 1`).run(now, nextRunAt);
  })();
}

/**
 * One row per interval the clamp stepped over (§3 R1).
 *
 * `scheduled_for` is the ORIGINAL slot, not the moment of discovery, so the
 * history shows WHEN the buy was missed. `multiplier`, the decision columns
 * (090) and the old `z_score`/`zone` are NULL on purpose: the price at the missed moment is unknowable
 * retroactively, and a stored number there would be a guess wearing a fact's
 * clothes.
 */
function insertMissedIntervalRow(db: Database.Database, slot: number, baseUnitUsd: number): void {
  const now = nowSec();
  db.prepare(
    `INSERT INTO autobuy_runs
       (scheduled_for, z_score, zone, multiplier, base_unit_usd, intended_buy_usd,
        status, error_code, created_at, updated_at, provider)
     VALUES (?, NULL, NULL, NULL, ?, ?, ?, 'clamped_past_interval', ?, ?, ?)`,
  ).run(slot, baseUnitUsd, baseUnitUsd, STATUS_MISSED_INTERVAL, now, now, providerOf(db));
}

// ───────────────────────────────────────────────────────────────────────
// The member-elected catch-up (spec §4)
//
// A ONE-TIME EXPLICIT ACTION, not a setting (§1.1). A setting would recreate
// the present defect for anyone who enables it and forgets — and the defect
// exists precisely because nobody chose the behaviour.
//
// ONE AGGREGATE ORDER, not one per missed tick (§1.4): N orders over N ticks is
// the burst behaviour in slow motion, same fee count, same price exposure.
// ───────────────────────────────────────────────────────────────────────

/** An unclaimed passed-over interval. */
type MissedRow = { id: number; scheduled_for: number };

function readUnclaimedMissed(db: Database.Database): MissedRow[] {
  return db.prepare(
    `SELECT id, scheduled_for FROM autobuy_runs
      WHERE status = ? AND claimed_by_run_id IS NULL
      ORDER BY scheduled_for ASC`,
  ).all(STATUS_MISSED_INTERVAL) as MissedRow[];
}

/**
 * The largest whole number of intervals that fits the tighter rolling window.
 *
 * WHOLE-INTERVAL granularity is the spec's recommendation (§4 A2, D5 §6): a
 * partial interval is not a thing the member ever chose to buy, and offering
 * "$37 of a $100 buy" invents a unit the product does not have.
 */
function fittingIntervals(count: number, unitUsd: number, headroomUsd: number): number {
  if (unitUsd <= 0) return 0;
  // Nudge for float dust: 10 × 100.00 must fit exactly 1000.00 headroom.
  const fits = Math.floor((headroomUsd + 1e-9) / unitUsd);
  return Math.max(0, Math.min(count, fits));
}

const roundUsd = (n: number): number => Math.round(n * 100) / 100;

export type MissedSummary = {
  intervals: number;
  base_unit_usd: number;
  oldest_slot: number;
  newest_slot: number;
  /** null when no usable spot price — count and slots still stand. */
  multiplier: number | null;
  /** Spot / fair value behind `multiplier`; null with it. */
  ratio: number | null;
  /** The spot price behind `multiplier`; null with it. */
  price_usd: number | null;
  estimated_usd: number | null;
  /** The portion that fits current rolling headroom. null without a price. */
  fits_now: { intervals: number; estimated_usd: number } | null;
  /**
   * What stays claimable after fits_now. null when nothing is withheld.
   *
   * ⚠ `binding_window` LIVES INSIDE THIS OBJECT ON PURPOSE. The member-facing
   * copy names which rolling window held the remainder back ("this 7-day
   * limit"), and that claim is only true when something WAS held back. Nesting
   * it here makes asserting a binding window while nothing bound structurally
   * impossible — `remainder` is non-null exactly when `k < intervals`, which is
   * exactly when a window bound. A sibling field on `missed` would need a null
   * arm plus a convention someone has to remember.
   *
   * "7d" / "30d" rather than "week" / "month": these are ROLLING windows over
   * filled spend, not calendar periods.
   */
  remainder: { intervals: number; estimated_usd: number; binding_window: "7d" | "30d" } | null;
};

/**
 * What the member is shown BEFORE they act (§4 A2).
 *
 * Returns null when there is nothing unclaimed — A1 is explicit that the block
 * renders nothing at all in that case: no empty state, no "0 missed".
 *
 * ⚠ Every amount here is an ESTIMATE AT DISPLAY TIME. The order is placed at
 * action time against the spot price and the headroom then, which is why
 * runCatchUp re-derives rather than trusting anything computed here.
 */
export async function computeMissedSummary(db: Database.Database): Promise<MissedSummary | null> {
  const missed = readUnclaimedMissed(db);
  if (missed.length === 0) return null;

  const cfg = readConfig(db);
  const base: MissedSummary = {
    intervals: missed.length,
    base_unit_usd: cfg.base_unit_usd,
    oldest_slot: missed[0].scheduled_for,
    newest_slot: missed[missed.length - 1].scheduled_for,
    multiplier: null,
    ratio: null,
    price_usd: null,
    estimated_usd: null,
    fits_now: null,
    remainder: null,
  };

  // No usable spot price DEGRADES this block rather than removing it: the
  // member still learns how many intervals were missed and when.
  const d = currentDecision();
  if (!d) return base;
  const mult = d.multiplier;

  const unit = computeIntendedBuy(cfg.base_unit_usd, mult);
  // Read BOTH windows rather than the min alone: when the caps withhold a
  // remainder, the member is told WHICH window did it, and the min discards
  // exactly that. 7-day and 30-day differ by days versus weeks and can bind
  // independently, so it is information the member plans around.
  const h = caps.rollingHeadroom(db);
  const k = fittingIntervals(missed.length, unit, Math.min(h.d7.headroom, h.d30.headroom));

  return {
    ...base,
    multiplier: mult,
    ratio: d.ratio,
    price_usd: d.decision_price_usd,
    estimated_usd: roundUsd(missed.length * unit),
    fits_now: { intervals: k, estimated_usd: roundUsd(k * unit) },
    remainder:
      k < missed.length
        ? {
            intervals: missed.length - k,
            estimated_usd: roundUsd((missed.length - k) * unit),
            binding_window: bindingWindow(h),
          }
        : null,
  };
}

/**
 * Which rolling window is holding the claim back — the tighter one.
 *
 * Tie goes to 7d, matching the k = 0 refusal's own choice, so the block and the
 * refusal never name different windows for the same state.
 */
function bindingWindow(h: { d7: caps.WindowHeadroom; d30: caps.WindowHeadroom }): "7d" | "30d" {
  return h.d7.headroom <= h.d30.headroom ? "7d" : "30d";
}

export type CatchUpRefusalCode =
  | "not_schedulable"
  | "address_not_whitelisted"
  /** powerlaw-dca R12, R22: no full-scope entitlement token. HTTP 403. No row, no alert. */
  | "not_entitled"
  /** powerlaw-dca R12, R22: no spot price fetched within 15 minutes. HTTP 503. No row, no alert. */
  | "price_unavailable"
  | "zero_multiplier"
  | "nothing_to_claim"
  | "rolling_cap_no_headroom"
  | "amount_changed"
  | "no_credentials"
  | "account_check_failed"
  | "insufficient_funds"
  | "order_failed"
  /** kraken-autobuy P4c, STOP 2: the total is below the exchange's minimum. Nothing was placed. */
  | "below_minimum"
  /** kraken-autobuy P4c: the order may exist; nothing is claimed, so a retry re-derives the same order id. */
  | "order_outcome_unknown"
  /**
   * kraken-unknown-outcome (Ethan, 2026-12-14): a buy's outcome is unknown (a
   * held buy_outcome_unknown row), so nothing new is placed until the scheduler
   * resolves it. HTTP 409, like Execute Now's. No row, no alert.
   */
  | "buy_outcome_unknown"
  /** A tick is running and may be buying: both would be weighed against the same room under
   *  the limits. HTTP 409, like Execute Now's. No row, no alert. */
  | "tick_in_flight";

/**
 * ⚠ THE STRUCTURED REFUSAL FIELDS BELOW ARE THE MEMBER-FACING NUMBERS.
 *
 * Every one of them used to exist only inside `reason` — a single string the
 * UI would have had to parse to render a real figure, which breaks silently
 * the day anyone edits the text. `reason` survives for logs and for the
 * generic frame; anything a member READS comes from a field.
 *
 * Which refusal carries which is not uniform, because the refusals are not:
 * `cap` only exists where a rolling window bound, `funds` only where balances
 * were weighed, `price` only where the spot price was unusable. An absent
 * field is therefore meaningful — it is how the UI tells "more than N hours
 * old" from an unparseable timestamp without a second rule to remember.
 */
export type CatchUpResult =
  | {
      ok: true;
      run_id: number;
      intervals: number;
      usd: number;
      currency: string;
      order_id: string;
      /** Intervals deliberately left claimable — the D5 remainder. */
      remainder_intervals: number;
    }
  | {
      ok: false;
      code: CatchUpRefusalCode;
      reason: string;
      /** On amount_changed: what the server re-derived, for the UI to re-show. */
      actual?: { intervals: number; usd: number };
      /**
       * On rolling_cap_no_headroom: the window that bound, its cap, what is
       * left under it, and the cost of one interval. `cap_usd` is a real limit:
       * a rejected one refuses earlier, as not_schedulable (canSchedule).
       */
      cap?: { window: "7d" | "30d"; cap_usd: number; headroom_usd: number; unit_usd: number };
      /**
       * On insufficient_funds: what was needed, which currencies the member's
       * `currency_preference` actually WEIGHED, and their balances.
       * `needed_usd` is the total PLUS the provider's fee room, to the cent up
       * (powerlaw-dca R53): the balance that would have been enough, so "your
       * balance is below the $X needed" stays true.
       *
       * ⚠ A balance is `null` when that currency was NOT considered — not 0.
       * Under `usd_only` naming a USDC balance would be misleading ("your USDC
       * covers it" when the preference excludes it), so the UI must be able to
       * tell "not considered" from "empty", and 0 cannot.
       *
       * ⚠ AND THE TRAP FOR WHOEVER WRITES THE COPY: `selectCurrency` tests
       * INDEPENDENT coverage only — there is no split-fill. Under the
       * `*_preferred` values a refusal means NEITHER balance alone covered the
       * total, so "you are $X short" or any combined figure would be FALSE
       * (usd 600 + usdc 600 against a 1000 total refuses, and the sum is not
       * short). The honest form names each considered balance against the
       * total separately.
       */
      funds?: {
        needed_usd: number;
        considered: Array<"USD" | "USDC">;
        usd_balance: number | null;
        usdc_balance: number | null;
      };
      /**
       * On price_unavailable: the limit, and the age of the price the cache
       * holds, in whole minutes; null when it holds none.
       */
      price?: { age_minutes: number | null; limit_minutes: number };
    };

/**
 * Buy the missed intervals the member confirmed (§4 A5).
 *
 * ⚠ THE SINGLE-BUY CAP IS DELIBERATELY NOT CHECKED HERE. Decided by Ethan in
 * decisions/2026-09-14-single-buy-cap-does-not-bind-confirmed-catchup.md (D4):
 * AUTOBUY_MAX_SINGLE_BUY_USD is an UNATTENDED-AUTOMATION bound — its own
 * comment says "per single scheduled buy" — whereas a catch-up's control is the
 * member's confirmation of the actual amount. Leaving it in would make the cap
 * a DE FACTO EXPIRY, contradicting the settled "a missed interval does not
 * expire". The AUTOMATED path at stepEnqueueAndPlaceBuy keeps the cap and is
 * unchanged; scheduler.clamp/catchup tests pin both directions.
 *
 * ⚠ THE ROLLING CAPS STILL BIND, but a bind is not a refusal (D5). The fitting
 * portion is placed and the remainder stays claimable. Only k = 0 refuses.
 *
 * ORDER-OF-OPERATIONS NOTE, reported as a deviation from a literal reading of
 * A5: A5 says "re-derive … refuse 409 … then run the gate sequence", but the
 * D5 correction requires the 409 to compare the FITTING PORTION, which cannot
 * be computed without the spot price (for the tier) and the live headroom.
 * So the price gates run BEFORE the 409 check. Every gate still refuses
 * with its own reason and places nothing.
 *
 * powerlaw-dca R17: canSchedule -> (no held buy) -> entitlement -> whitelisted -> spot -> tier.
 * R12/R22: the entitlement and price refusals write no row and raise no alert.
 */
export async function runCatchUp(
  db: Database.Database,
  expected: { intervals: number; usd: number },
): Promise<CatchUpResult> {
  // Two at once (a double click) would weigh the same intervals and ask for the
  // same order. The second is refused as while any buy's outcome is open.
  if (catchUpInFlight) return { ok: false, code: "buy_outcome_unknown", reason: "a_catch_up_is_running" };
  if (tickInFlight) return { ok: false, code: "tick_in_flight", reason: "a_tick_is_running" };
  catchUpInFlight = true;
  try {
    return await placeCatchUp(db, expected);
  } finally {
    catchUpInFlight = false;
  }
}

let catchUpInFlight = false;

async function placeCatchUp(
  db: Database.Database,
  expected: { intervals: number; usd: number },
): Promise<CatchUpResult> {
  const gate = caps.canSchedule(db);
  if (!gate.ok) return { ok: false, code: "not_schedulable", reason: gate.reason };
  // A catch-up placed now would be a second order beside one whose outcome is
  // unknown; the scheduler's next tick resolves that one first (F-B).
  if (hasHeldBuy(db)) return { ok: false, code: "buy_outcome_unknown", reason: "a_buy_outcome_is_unknown" };

  const nowMs = Date.now();
  const ent = entitlementOf(db, nowMs);
  if (!ent.entitled) return { ok: false, code: "not_entitled", reason: ent.reason };

  const cfg = readConfig(db);
  if (!cfg.withdraw_address_whitelisted_at) {
    return { ok: false, code: "address_not_whitelisted", reason: "address_not_whitelisted" };
  }

  const rate = getBtcUsd(nowMs);
  const spotUsd = usableSpotUsd(rate);
  if (spotUsd === null) {
    return {
      ok: false,
      code: "price_unavailable",
      reason: rate.age_ms === null ? "no_price" : `price_age_ms=${rate.age_ms}`,
      price: {
        age_minutes: rate.age_ms === null ? null : Math.floor(rate.age_ms / 60_000),
        limit_minutes: SPOT_MAX_AGE_MS / 60_000,
      },
    };
  }

  const d = decide(spotUsd, nowMs);
  const mult = d.multiplier;
  if (mult === 0) return { ok: false, code: "zero_multiplier", reason: `ratio=${d.ratio.toFixed(4)}` };

  const missed = readUnclaimedMissed(db);
  if (missed.length === 0) return { ok: false, code: "nothing_to_claim", reason: "no_unclaimed_intervals" };

  const unit = computeIntendedBuy(cfg.base_unit_usd, mult);
  const h = caps.rollingHeadroom(db);
  const headroom = Math.min(h.d7.headroom, h.d30.headroom);
  const k = fittingIntervals(missed.length, unit, headroom);
  if (k === 0) {
    // The ONLY rolling refusal left on this path: not even one interval fits.
    const binding = bindingWindow(h);
    const window = binding === "7d" ? h.d7 : h.d30;
    return {
      ok: false,
      code: "rolling_cap_no_headroom",
      reason: `${binding}_cap_headroom:${headroom.toFixed(2)}<${unit.toFixed(2)}`,
      cap: {
        window: binding,
        cap_usd: window.cap,
        headroom_usd: roundUsd(window.headroom),
        unit_usd: unit,
      },
    };
  }

  const total = roundUsd(k * unit);

  // The member confirmed a NUMBER, not a procedure. If the world moved between
  // display and confirm — a tier change, a competing spend eating headroom, a
  // concurrent claim — refuse and re-show rather than spend a different amount.
  if (expected.intervals !== k || roundUsd(expected.usd) !== total) {
    return {
      ok: false,
      code: "amount_changed",
      reason: `expected ${expected.intervals}x/$${roundUsd(expected.usd)}, derived ${k}x/$${total}`,
      actual: { intervals: k, usd: total },
    };
  }

  const keyReadAt = nowSec();
  const session = openExchange(db);
  if (!session) return { ok: false, code: "no_credentials", reason: "no_credentials" };

  const balances = await readBalances(db, session);
  if (!balances.ok) {
    raiseNoAnswer(db, session, balances, "catch_up_balance");
    return { ok: false, code: "account_check_failed", reason: `http_${balances.httpStatus}` };
  }

  const minimum = await exchange.buyMinimumUsd(session, spotUsd);
  if (minimum.ok && total < minimum.minimumUsd) {
    return { ok: false, code: "below_minimum", reason: `total=${total};minimum_usd=${minimum.minimumUsd}` };
  }

  const usdBalance = balances.balances.usd;
  const usdcBalance = balances.balances.usdc;

  const pol = exchange.policy(session);
  const preference = (pol.usdcBuys ? cfg.currency_preference : "usd_only") as CurrencyPreference;
  const currenciesChecked = currenciesCheckedFor(preference);
  // powerlaw-dca R53: a balance covers the total only if it also covers the
  // provider's fee room (R35, R49), so a catch-up never sends an order the
  // exchange refuses for its fee. No partial here (R41): short is a refusal.
  const currency = selectCurrency(
    preference,
    orderableUsd(usdBalance, pol.buyFeeRoom),
    orderableUsd(usdcBalance, pol.buyFeeRoom),
    total,
  );
  if (!currency) {
    // Only the currencies the preference actually weighed appear as numbers;
    // the other is null, not 0. See the `funds` contract on CatchUpResult.
    const considered = currenciesChecked.split(",") as Array<"USD" | "USDC">;
    const needed = neededWithFeeRoom(total, pol.buyFeeRoom);
    return {
      ok: false,
      code: "insufficient_funds",
      reason: `usd_balance=${usdBalance};usdc_balance=${usdcBalance};need=${needed}`,
      funds: {
        needed_usd: needed,
        considered,
        usd_balance: considered.includes("USD") ? usdBalance : null,
        usdc_balance: considered.includes("USDC") ? usdcBalance : null,
      },
    };
  }

  // Written before the order leaves, as the scheduled buy is: a held row that claims
  // exactly k intervals, OLDEST FIRST (its oldest is the order id's slot). The remainder
  // stays unclaimed and keeps rendering in the block — partial-and-drop is the rejected
  // alternative (D5 §8 leg 2), and dropping them here is what would implement it.
  // The switch is read again in the same step, as for the scheduled buy.
  const claim = (runId: number) => {
    const stmt = db.prepare(`UPDATE autobuy_runs SET claimed_by_run_id = ?, updated_at = ? WHERE id = ?`);
    for (const row of missed.slice(0, k)) stmt.run(runId, nowSec(), row.id);
  };
  const held = db.transaction(() => {
    const still = caps.canSchedule(db);
    if (!still.ok) return still;
    const id = insertHeldRow(db, {
      slot: nowSec(), multiplier: mult, d, baseUnitUsd: cfg.base_unit_usd, intendedUsd: total,
      errorCode: null, currenciesChecked, currency, keyReadAt,
    });
    claim(id);
    return id;
  }).immediate();
  if (typeof held !== "number") return { ok: false, code: "not_schedulable", reason: held.reason };
  const heldId = held;
  let stopped: string | null = null;
  const placed = await exchange.buy(session, total, currency, clientOrderIdFor("catchup", missed[0].scheduled_for), () => {
    const now = caps.canSchedule(db);
    if (!now.ok) stopped = now.reason;
    return now.ok;
  });
  if (!placed.ok && placed.delivery !== "unknown") dropWrittenBuy(db, heldId);
  if (!placed.ok && placed.calledOff) return { ok: false, code: "not_schedulable", reason: stopped ?? "disabled" };
  if (!placed.ok && placed.belowMinimum) {
    return { ok: false, code: "below_minimum", reason: placed.detail.slice(0, 200) };
  }
  if (!placed.ok && placed.delivery === "unknown") {
    // As the scheduled buy: no failed_buy row; the held row (F-A) stays, so the
    // scheduler's next tick looks it up by the same order id (its oldest claimed
    // slot) and records it, or re-places it. It still counts as a failure (amendment A).
    raiseAlert(db, {
      type: "AUTOBUY_ORDER_FAILED",
      latestRunId: null,
      context: { latest_run_id: null, error_code: "outcome_unknown", error_message: placed.detail.slice(0, 500), order_status: null, intended_buy_usd: total },
    });
    caps.recordFailure(db);
    return { ok: false, code: "order_outcome_unknown", reason: placed.detail.slice(0, 200) };
  }
  if (!placed.ok) {
    const runId = insertFailedBuyRow(db, placed.detail, mult, d, total, null, currenciesChecked);
    raiseOrderFailureAlert(db, placed.httpStatus, placed.errorClass, placed.detail, runId, null);
    caps.recordFailure(db);
    return { ok: false, code: "order_failed", reason: placed.detail.slice(0, 200) };
  }

  // ONE buy_placed row, entering the normal hold → sweep state machine exactly
  // as a scheduled buy does. scheduled_for is NOW, not a missed slot: this
  // order was placed now, and the missed slots keep their own rows.
  // An order already in the history (an older version stopped before it claimed the
  // intervals) keeps its row; only the claim is made up for.
  // created_at stays when the key was read: one saved while the order was on its
  // way is newer than the buy (IN_THIS_ACCOUNT).
  const recorded = recordedRunId(db, session.provider, placed.orderId);
  const runId = recorded ?? heldId;
  if (recorded === null) {
    recordWrittenAsPlaced(db, heldId, placed.orderId, nowSec());
  } else {
    dropWrittenBuy(db, heldId);
    claim(recorded);
  }

  clearAlerts(db, "buy");
  console.log(`[autobuy-catchup] placed ${k}x order=${placed.orderId} ${currency.toLowerCase()}=${total} remainder=${missed.length - k}`);

  return {
    ok: true,
    run_id: runId,
    intervals: k,
    usd: total,
    currency,
    order_id: placed.orderId,
    remainder_intervals: missed.length - k,
  };
}

// ───────────────────────────────────────────────────────────────────────
// Whose buys they are: each belongs to the exchange account it was made in
// ───────────────────────────────────────────────────────────────────────

/**
 * A buy newer than the key was made with it. One that isn't may be in another account:
 * it counts only once that key has found it (account_key_since, stepCheckAccount). The
 * same second is in doubt, so it is looked up. Without a key every buy counts, and the
 * step that asked then pauses for the missing key.
 */
const IN_THIS_ACCOUNT = "(created_at > ? OR account_key_since = ?)";
function thisAccount(db: Database.Database): [number, number] {
  const keySince = exchange.keyConnectedAt(db) ?? -1;
  return [keySince, keySince];
}

type EarlierBuy = {
  id: number;
  status: string;
  coinbase_order_id: string;
  created_at: number;
  intended_buy_usd: number;
  error_code: string | null;
  filled_btc: number | null;
};

/** How old an order must be before "not in the list" means that it isn't there. */
const LISTED_AFTER_SEC = 600;

/**
 * After a new key: look up each buy from before it, once, in the account the key opens.
 *
 *   found      → it is this account's (a new key of the same account), and goes on
 *   not there  → it is in the account the earlier key was for, and so is its bitcoin.
 *                Auto-Buy never withdraws it: this account would pay with other bitcoin,
 *                or refuse. Closed, and the member is told
 *   no answer  → neither polled nor withdrawn until a later tick knows
 */
async function stepCheckAccount(db: Database.Database): Promise<void> {
  const keySince = exchange.keyConnectedAt(db);
  if (keySince === null) return;
  const rows = db.prepare(
    `SELECT id, status, coinbase_order_id, created_at, intended_buy_usd, error_code, filled_btc FROM autobuy_runs
      WHERE provider = ? AND status IN ('buy_placed', 'buy_filled', 'awaiting_withdraw_hold', 'sweep_assigned')
        AND created_at <= ? AND account_key_since IS NOT ? AND coinbase_order_id IS NOT NULL
      ORDER BY id LIMIT 50`,
  ).all(providerOf(db), keySince, keySince) as EarlierBuy[];
  if (rows.length === 0) return;
  const session = openExchange(db);
  if (!session) return;

  const elsewhere: EarlierBuy[] = [];
  for (const row of rows) {
    const res = await exchange.hasOrder(session, row.coinbase_order_id);
    if (!res.ok) {
      console.warn(`[autobuy-scheduler] order=${row.coinbase_order_id} couldn't be looked up under the new key: ${res.detail}`);
      raiseNoAnswer(db, session, res, "order_lookup", row.id);
      break;
    }
    if (res.here) db.prepare(`UPDATE autobuy_runs SET account_key_since = ? WHERE id = ?`).run(keySince, row.id);
    // An order this new may not be in the list yet: a later tick asks again.
    else if (nowSec() - row.created_at >= LISTED_AFTER_SEC) elsewhere.push(row);
  }
  if (elsewhere.length === 0) return;

  const now = nowSec();
  db.transaction(() => {
    const close = db.prepare(`UPDATE autobuy_runs SET status = ?, error_code = ?, updated_at = ? WHERE id = ?`);
    const filled = elsewhere.filter((r) => r.filled_btc !== null);
    for (const row of elsewhere) {
      if (row.filled_btc !== null) {
        close.run("failed_withdraw", "in_old_account", now, row.id);
        continue;
      }
      // Whether it filled can't be read with this key: as a held buy the new key can't find.
      close.run(STATUS_NOT_KNOWN, row.error_code, now, row.id);
      raiseAlert(db, {
        type: "AUTOBUY_BUY_NOT_KNOWN",
        latestRunId: row.id,
        context: { ordered_usd: orderedUsdOf(row), sent_at: row.created_at },
      });
    }
    if (filled.length > 0) {
      raiseAlert(db, {
        type: "AUTOBUY_OLD_ACCOUNT_BTC",
        latestRunId: filled[filled.length - 1].id,
        context: {
          btc_amount: roundBtc(filled.reduce((sum, r) => sum + r.filled_btc!, 0)),
          buys: filled.length,
          first_bought_at: filled[0].created_at,
          last_bought_at: filled[filled.length - 1].created_at,
        },
      });
    }
  }).immediate();
  console.warn(`[autobuy-scheduler] ${elsewhere.length} buy(s) are in the account of an earlier key; closed`);
}

const roundBtc = (n: number): number => Math.round(n * 1e8) / 1e8;

// ───────────────────────────────────────────────────────────────────────
// Step 2: Poll buy_placed → buy_filled or failed_buy
// ───────────────────────────────────────────────────────────────────────

async function stepPollBuyPlaced(db: Database.Database): Promise<void> {
  // Only the active provider's rows: a row is polled through the adapter that
  // placed it. The drain guard (POST /api/autobuy/provider) keeps the other
  // provider's set empty.
  // And only those of the account the key opens (stepCheckAccount).
  const rows = db.prepare(
    `SELECT id, coinbase_order_id FROM autobuy_runs WHERE status = 'buy_placed' AND provider = ? AND ${IN_THIS_ACCOUNT} LIMIT 10`,
  ).all(providerOf(db), ...thisAccount(db)) as Array<{ id: number; coinbase_order_id: string }>;
  if (rows.length === 0) return;

  const session = openExchange(db);
  if (!session) { pauseWithoutKey(db); return; }

  for (const row of rows) {
    const res = await exchange.getOrder(session, row.coinbase_order_id);
    if (!res.ok) {
      if (res.errorClass === "auth") {
        pauseWithReason(db, "credentials_invalid");
        raiseAlert(db, {
          type: "AUTOBUY_AUTH_FAILURE",
          latestRunId: row.id,
          context: { paused_reason: "credentials_invalid", http_status: res.httpStatus, source: "order_poll", error: res.detail },
        });
        return;
      }
      console.warn(`[autobuy-scheduler] pollOrder failed order=${row.coinbase_order_id}: ${res.detail}`);
      raiseNoAnswer(db, session, res, "order_poll", row.id);
      continue; // next tick retries
    }
    // A successful poll proves the credentials are valid and the API reachable.
    clearAlerts(db, "api_ok");
    const order = res.order;
    const now = nowSec();
    if (order.state === "filled") {
      const filledAt = order.filledAt ?? now;
      const filledBtc = order.filledBtc;
      const filledUsd = order.filledUsd;
      if (!Number.isFinite(filledBtc) || !Number.isFinite(filledUsd)) {
        db.prepare(
          `UPDATE autobuy_runs
           SET status = 'failed_buy', error_code = 'unparseable_fill_amount', updated_at = ?
           WHERE id = ?`,
        ).run(now, row.id);
        caps.recordFailure(db);
        raiseAlert(db, {
          type: "AUTOBUY_ORDER_FAILED",
          latestRunId: row.id,
          context: { latest_run_id: row.id, error_code: "unparseable_fill_amount", error_message: null, order_status: order.rawStatus },
        });
        console.warn(`[autobuy-scheduler] unparseable fill amounts order=${row.coinbase_order_id} btc=${filledBtc} usd=${filledUsd}`);
        continue;
      }
      db.prepare(
        `UPDATE autobuy_runs
         SET status = 'buy_filled', filled_btc = ?, filled_usd = ?, filled_at = ?, updated_at = ?
         WHERE id = ?`,
      ).run(filledBtc, filledUsd, filledAt, now, row.id);
      // A buy that worked ends a row of failures. A pause stays: it names what to fix, and
      // only the member turns Auto-Buy on again.
      caps.resetFailureCounter(db);
      // Fill confirmed — clear any active insufficient-funds / order-failed alerts (spec §3).
      clearAlerts(db, "buy");
      console.log(`[autobuy-scheduler] filled order=${row.coinbase_order_id} btc=${filledBtc} usd=${filledUsd}`);
    } else if (order.state === "cancelled" || order.state === "expired" || order.state === "failed") {
      db.prepare(
        `UPDATE autobuy_runs
         SET status = 'failed_buy', error_code = ?, updated_at = ?
         WHERE id = ?`,
      ).run(order.state, now, row.id);
      // A catch-up that bought nothing gives its missed intervals back, as a held one does.
      // A second later each: the order id comes from the oldest slot, and the next order for
      // it must not be taken for this one. Only when nothing was surely bought.
      if (order.filledBtc === 0) {
        db.prepare(`UPDATE autobuy_runs SET claimed_by_run_id = NULL, scheduled_for = scheduled_for + 1, updated_at = ? WHERE claimed_by_run_id = ?`)
          .run(now, row.id);
      }
      caps.recordFailure(db);
      raiseAlert(db, {
        type: "AUTOBUY_ORDER_FAILED",
        latestRunId: row.id,
        context: { latest_run_id: row.id, error_code: order.state, error_message: null, order_status: order.rawStatus },
      });
    }
    // pending (OPEN / PENDING on Coinbase) → leave as-is, poll again next tick
  }
}

// ───────────────────────────────────────────────────────────────────────
// Step 3: Past-hold buy_filled → awaiting_withdraw_hold → sweep_assigned
// (and an early sweep_assigned back to awaiting_withdraw_hold, ruling HE)
// ───────────────────────────────────────────────────────────────────────

async function stepAssignToSweep(db: Database.Database): Promise<void> {
  const now = nowSec();
  // Each row's hold is its own provider's (hold.ts; ruling S2, E1): Coinbase
  // 72 h, Kraken 7 days. Pure DB work, no exchange call.
  for (const provider of ["coinbase", "kraken"] as const) {
    const cutoff = now - holdSecondsFor(provider);

    // HOLD GUARD (ruling HE): a row already sweep_assigned but still inside its
    // provider's hold goes back to awaiting_withdraw_hold, so the sweep below
    // never takes it early. An older image (one hold, Coinbase's 72 h, for
    // every row) assigns Kraken rows after 72 h; after a roll-forward this
    // returns them to their 7-day hold. A row past its hold is never touched,
    // so Coinbase behaviour is unchanged.
    db.prepare(
      `UPDATE autobuy_runs
       SET status = 'awaiting_withdraw_hold', updated_at = ?
       WHERE status = 'sweep_assigned'
         AND provider = ?
         AND filled_at IS NOT NULL
         AND filled_at > ?`,
    ).run(now, provider, cutoff);

    // Rows whose hold has elapsed → sweep_assigned. Covers both buy_filled
    // and awaiting_withdraw_hold states, so a row can skip the intermediate
    // rename if it was filled long enough ago.
    db.prepare(
      `UPDATE autobuy_runs
       SET status = 'sweep_assigned', updated_at = ?
       WHERE status IN ('buy_filled', 'awaiting_withdraw_hold')
         AND provider = ?
         AND filled_at IS NOT NULL
         AND filled_at <= ?`,
    ).run(now, provider, cutoff);

    // Remaining buy_filled rows are genuinely still in their hold → rename for
    // operator visibility. Skip rows without filled_at (shouldn't happen, but
    // don't strand them in awaiting_withdraw_hold if it does).
    db.prepare(
      `UPDATE autobuy_runs
       SET status = 'awaiting_withdraw_hold', updated_at = ?
       WHERE status = 'buy_filled' AND provider = ? AND filled_at IS NOT NULL AND filled_at > ?`,
    ).run(now, provider, cutoff);
  }
}

// ───────────────────────────────────────────────────────────────────────
// Step 4: Daily sweep gate — runs at most once per UTC day
// ───────────────────────────────────────────────────────────────────────

async function stepRunSweep(db: Database.Database): Promise<void> {
  const cfg = readConfig(db);
  if (!cfg.withdraw_address_whitelisted_at) return;
  // The exchange refused the address: what comes free waits until the member has confirmed it
  // (caps.addressConfirmed) or turned Auto-Buy on again (caps.turnOn), or it would be refused,
  // and given up, week by week.
  // Only while it is off: an older version turns Auto-Buy on without knowing of the wait, which
  // then ends here (kept, the member's next pause would stop the withdrawals without a word).
  if (cfg.withdrawals_wait) {
    if (cfg.enabled !== 1) return;
    db.prepare(`UPDATE autobuy_config SET withdrawals_wait = 0 WHERE id = 1`).run();
  }

  const nowDate = new Date();
  const todayDow = nowDate.getUTCDay(); // 0=Sunday
  if (todayDow !== cfg.sweep_day_of_week) return;

  const todayStart = Math.floor(Date.UTC(
    nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate(),
  ) / 1000);
  const alreadySwept = db.prepare(
    `SELECT id FROM autobuy_sweeps WHERE swept_at >= ? LIMIT 1`,
  ).get(todayStart) as { id: number } | undefined;
  if (alreadySwept) return;

  // Total BTC across the active provider's sweep_assigned rows. One sweep never
  // mixes exchanges (ruling S1; the drain guard keeps the other set empty).
  const provider = providerOf(db);
  const totalRow = db.prepare(
    `SELECT COALESCE(SUM(filled_btc), 0) AS total
     FROM autobuy_runs WHERE status = 'sweep_assigned' AND provider = ? AND ${IN_THIS_ACCOUNT}`,
  ).get(provider, ...thisAccount(db)) as { total: number };
  if (totalRow.total < SWEEP_MIN_BTC) { // defer, retry next week
    clearAlerts(db, "btc_wait_over");
    clearAlerts(db, "hold_over");
    return;
  }

  const session = openExchange(db);
  if (!session) { pauseWithoutKey(db); return; }

  const balances = await readBalances(db, session);
  if (!balances.ok) {
    if (balances.errorClass === "auth") {
      pauseWithReason(db, "credentials_invalid");
      raiseAlert(db, {
        type: "AUTOBUY_AUTH_FAILURE",
        latestRunId: null,
        context: { paused_reason: "credentials_invalid", http_status: balances.httpStatus, source: "list_accounts", error: balances.detail },
      });
    } else {
      raiseAlert(db, {
        type: "AUTOBUY_RATE_LIMITED",
        latestRunId: null,
        context: { http_status: balances.httpStatus, retry_after: null, source: "list_accounts", error: balances.detail },
      });
    }
    return;
  }
  // Sweep-path balance read ok — same aggressive api_ok clear as the buy path.
  clearAlerts(db, "api_ok");
  if (balances.balances.btc === null) {
    raiseAlert(db, { type: "AUTOBUY_NO_BTC_ACCOUNT", latestRunId: null, context: { btc_amount: totalRow.total } });
    console.warn("[autobuy-scheduler] no BTC account found");
    return;
  }
  clearAlerts(db, "btc_account_found");

  // STOP 1 (kraken-autobuy P4c): the exchange's own withdrawal minimum, read now.
  // Below it the sweep DEFERS, exactly as below SWEEP_MIN_BTC above; it never
  // fails. Coinbase's is SWEEP_MIN_BTC itself (no call).
  const minimum = await exchange.withdrawalMinimumBtc(session);
  if (!minimum.ok) {
    if (minimum.noWithdrawMethods) {
      // The account lists no BTC withdrawal method (Ethan, 2026-12-09: pause).
      // Nothing is sent; the runs stay sweep_assigned. Clearing the whitelist
      // stops buys and sweeps and makes /enable refuse until a Verify finds a
      // method again (applyKrakenAddress sets it back on a match).
      db.prepare(
        `UPDATE autobuy_config SET enabled = 0, paused_reason = 'kraken_no_withdraw_methods', withdraw_address_whitelisted_at = NULL WHERE id = 1`,
      ).run();
      raiseAlert(db, {
        type: "AUTOBUY_WITHDRAWALS_UNAVAILABLE",
        latestRunId: null,
        context: { source: "withdrawal_minimum", btc_amount: totalRow.total },
      });
      return;
    }
    raiseNoAnswer(db, session, minimum, "withdrawal_minimum");
    return;
  }
  if (totalRow.total < minimum.minimumBtc) return; // defer

  // Less bitcoin in the account than was bought (moved or sold by hand): nothing is sent,
  // and the buys wait, once, until the next withdrawal day. Then they are given up, unsent:
  // kept for good they would hold up every later buy, and a change of exchange.
  // Judged from the balance just read, because Coinbase documents no id for such a refusal
  // (coinbaseProvider NOT_THE_ADDRESS). Never asked in stepFinishWithdrawal: there a low
  // balance can mean that the withdrawal went out.
  const available = balances.balances.btc;
  const short = exchange.policy(session).waitsForBtc && Number(totalRow.total.toFixed(8)) > available;
  const shortSince = short ? episodeSince(db, "AUTOBUY_NOT_ENOUGH_BTC") : null;
  if (short && (shortSince === null || shortSince >= todayStart)) {
    raiseAlert(db, {
      type: "AUTOBUY_NOT_ENOUGH_BTC",
      latestRunId: null,
      context: { btc_amount: roundBtc(totalRow.total), btc_available: available },
    });
    console.warn(`[autobuy-scheduler] ${totalRow.total} BTC due, ${available} at the exchange; nothing sent`);
    return;
  }
  clearAlerts(db, "btc_wait_over");

  // Written down before it is sent, with the runs it covers: a stop in between leaves
  // the row 'sending', and stepFinishWithdrawal finds out what became of it.
  const sweep = writeDownWithdrawal(db, provider, cfg.withdraw_address);
  if (!sweep) return; // another process took these runs while this one was asking
  if (short) {
    recordWithdrawalFailed(db, sweep, "not_enough_bitcoin", `not enough bitcoin: ${available} BTC available`);
    return;
  }
  const withdrawResult = await exchange.withdraw(session, sweep.to_address, sweep.btc_amount, sweep.idem);

  if (withdrawResult.ok) {
    recordWithdrawalSent(db, sweep, withdrawResult.withdrawalId, withdrawResult.parked === true);
    return;
  }
  if (withdrawResult.delivery === "not_sent") {
    // Nothing reached the exchange's withdrawal call (Kraken: the fee quote
    // failed). Nothing to record as failed: the runs go back to sweep_assigned
    // and the row goes, so a later tick today retries.
    db.transaction(() => {
      db.prepare(
        `UPDATE autobuy_runs SET status = 'sweep_assigned', withdraw_sweep_id = NULL, updated_at = ?
          WHERE withdraw_sweep_id = ? AND status = 'withdraw_placed'`,
      ).run(nowSec(), sweep.id);
      db.prepare(`DELETE FROM autobuy_sweeps WHERE id = ? AND status = 'sending'`).run(sweep.id);
    }).immediate();
    raiseSilentPathAlert(db, withdrawResult.errorClass, withdrawResult.httpStatus, withdrawResult.detail, "fee_quote");
    return;
  }

  // Kraken won't release it yet, and nothing went out (krakenProvider.withdraw): the buys
  // wait for the next withdrawal day, as often as it takes, and no failure is counted
  // (Ethan, 2026-12-28; it narrows ruling G6 for this answer only). Only while the account
  // has the bitcoin: with less than was bought it isn't a hold, and waiting wouldn't help.
  if (withdrawResult.fundsShort && Number(sweep.btc_amount.toFixed(8)) <= available) {
    recordWithdrawalOnHold(db, sweep, withdrawResult.detail);
    return;
  }

  // The exchange adapter decides what an address refusal is.
  // An UNKNOWN outcome (no answer; on Kraken, after its List check) ends the same
  // way and is never re-sent: the runs leave sweep_assigned for good (spec §4).
  const addressRejected = withdrawResult.errorClass === "withdraw_address_rejected";
  const errorCode = addressRejected
    ? "address_not_whitelisted"
    : withdrawResult.fundsShort ? "not_enough_bitcoin"
    : withdrawResult.delivery === "unknown" ? OUTCOME_UNKNOWN : withdrawResult.refusal ?? `http_${withdrawResult.httpStatus}`;
  if (addressRejected) {
    pauseWithReason(db, "address_not_whitelisted");
    db.prepare(`UPDATE autobuy_config SET withdrawals_wait = 1 WHERE id = 1`).run();
  }
  recordWithdrawalFailed(db, sweep, errorCode, withdrawResult.detail);
}

/** A withdrawal's row in autobuy_sweeps, as much of it as these functions need. */
type Sweep = { id: number; swept_at: number; btc_amount: number };
const OUTCOME_UNKNOWN = "withdraw_outcome_unknown";

/**
 * Status 'sending': written down, its answer not recorded yet. The runs are tied to it
 * and their amount is read in one step, so a buy that comes free meanwhile is never
 * counted into it, and two processes (an update's old container still stopping) never
 * send the same runs. Null when none is left to send.
 */
function writeDownWithdrawal(
  db: Database.Database,
  provider: "coinbase" | "kraken",
  toAddress: string,
): (Sweep & { idem: string; to_address: string }) | null {
  const now = nowSec();
  const idem = randomUUID();
  return db.transaction(() => {
    const { btcAmount } = db.prepare(
      `SELECT SUM(filled_btc) AS btcAmount FROM autobuy_runs WHERE status = 'sweep_assigned' AND provider = ? AND ${IN_THIS_ACCOUNT}`,
    ).get(provider, ...thisAccount(db)) as { btcAmount: number | null };
    if (!btcAmount) return null;
    const id = Number(db.prepare(
      `INSERT INTO autobuy_sweeps (swept_at, btc_amount, status, provider, idem, to_address) VALUES (?, ?, 'sending', ?, ?, ?)`,
    ).run(now, btcAmount, provider, idem, toAddress).lastInsertRowid);
    db.prepare(
      `UPDATE autobuy_runs SET status = 'withdraw_placed', withdraw_sweep_id = ?, updated_at = ?
        WHERE status = 'sweep_assigned' AND provider = ? AND ${IN_THIS_ACCOUNT}`,
    ).run(id, now, provider, ...thisAccount(db));
    return { id, swept_at: now, btc_amount: btcAmount, idem, to_address: toAddress };
  }).immediate();
}

/**
 * The exchange has it. coinbase_tx_id holds the provider's withdrawal id (Kraken's too;
 * D-P4-6). One the exchange parked for approval gets its own state (G1: a warning alert);
 * the withdraw poll resolves it either way.
 */
function recordWithdrawalSent(db: Database.Database, sweep: Sweep, withdrawalId: string, parked: boolean): void {
  db.transaction(() => {
    db.prepare(`UPDATE autobuy_sweeps SET status = ?, coinbase_tx_id = ? WHERE id = ?`)
      .run(parked ? "awaiting_approval" : "placed", withdrawalId, sweep.id);
    clearAlerts(db, "hold_over");
    if (parked) {
      raiseAlert(db, {
        type: "AUTOBUY_WITHDRAWAL_AWAITING_APPROVAL",
        latestRunId: null,
        context: { sweep_id: sweep.id, btc_amount: sweep.btc_amount, withdrawal_id: withdrawalId },
      });
    }
  }).immediate();
  console.log(`[autobuy-scheduler] sweep placed tx=${withdrawalId} btc=${sweep.btc_amount}`);
}

/**
 * Refused by Kraken, for now. The runs are due again, and the row stays, 'on_hold': it is
 * the record of the refusal, and it keeps this day from asking again.
 */
function recordWithdrawalOnHold(db: Database.Database, sweep: Sweep, detail: string): void {
  db.transaction(() => {
    db.prepare(
      `UPDATE autobuy_runs SET status = 'sweep_assigned', withdraw_sweep_id = NULL, updated_at = ?
        WHERE withdraw_sweep_id = ? AND status = 'withdraw_placed'`,
    ).run(nowSec(), sweep.id);
    db.prepare(`UPDATE autobuy_sweeps SET status = 'on_hold', error_code = 'funds_on_hold', error_message = ? WHERE id = ?`)
      .run(detail.slice(0, 500), sweep.id);
    raiseAlert(db, { type: "AUTOBUY_WITHDRAWAL_ON_HOLD", latestRunId: null, context: { btc_amount: roundBtc(sweep.btc_amount) } });
  }).immediate();
  console.warn(`[autobuy-scheduler] sweep=${sweep.id} refused as still on hold; its buys wait for the next withdrawal day`);
}

/**
 * A withdrawal that ended without its bitcoin arriving, or that nobody can follow any
 * more: its runs leave the sweeps for good, and the member gets a notice of its own.
 * `oldAccount`: it was sent from the account of an earlier key. That is no fault of the
 * exchange, so it doesn't count toward the pause.
 */
function recordWithdrawalFailed(
  db: Database.Database,
  sweep: Sweep,
  errorCode: string,
  detail: string | null,
  oldAccount = false,
): void {
  const message = detail === null ? null : detail.slice(0, 500);
  db.transaction(() => {
    // The notice points at the latest run it covers (spec §2 Sc.5).
    const affected = db.prepare(
      `SELECT MAX(id) AS id, MAX(filled_at) AS buy_completed_at
         FROM autobuy_runs WHERE withdraw_sweep_id = ? AND status = 'withdraw_placed'`,
    ).get(sweep.id) as { id: number | null; buy_completed_at: number | null };
    db.prepare(`UPDATE autobuy_sweeps SET status = 'failed', error_code = ?, error_message = ? WHERE id = ?`)
      .run(errorCode, message, sweep.id);
    db.prepare(
      `UPDATE autobuy_runs SET status = 'failed_withdraw', error_message = ?, updated_at = ?
        WHERE withdraw_sweep_id = ? AND status = 'withdraw_placed'`,
    ).run(message, nowSec(), sweep.id);
    if (!oldAccount) caps.recordFailure(db);
    clearAlerts(db, "hold_over");
    raiseAlert(db, {
      type: "AUTOBUY_SWEEP_FAILED",
      latestRunId: affected.id,
      context: {
        sweep_id: sweep.id,
        latest_run_id: affected.id,
        btc_amount: sweep.btc_amount,
        sent_at: sweep.swept_at,
        buy_completed_at: affected.buy_completed_at,
        error_code: errorCode,
        error_message: message,
        ...(oldAccount ? { old_account: true } : {}),
      },
    });
  }).immediate();
}

/** The process that wrote a withdrawal down may still be asking (an update's old container). */
const SENDING_SETTLES_SEC = 120;
/** How long a withdrawal nobody can say anything about is asked after, before the member is told. */
const FINISH_TRIES_SEC = 86400;

/**
 * A withdrawal still 'sending' from an earlier tick: the app stopped before its answer was
 * written down. It is found, or on Coinbase sent again under the same `idem`, which makes
 * no second one; it is never sent afresh. What can't be found out is told as unknown.
 */
async function stepFinishWithdrawal(db: Database.Database): Promise<void> {
  const rows = db.prepare(
    `SELECT id, swept_at, btc_amount, idem, to_address FROM autobuy_sweeps WHERE status = 'sending' AND provider = ? ORDER BY id`,
  ).all(providerOf(db)) as Array<Sweep & { idem: string; to_address: string }>;
  if (rows.length === 0) return;
  const keySince = exchange.keyConnectedAt(db);
  const unanswered = () => rows.forEach((r) => noteCheck(db, r.id, false));
  const session = openExchange(db);
  if (!session) { pauseWithoutKey(db); unanswered(); return; }
  const balances = await readBalances(db, session); // it finds Coinbase's bitcoin account
  if (!balances.ok) {
    raiseNoAnswer(db, session, balances, "withdraw_poll");
    unanswered();
    return;
  }

  for (const sweep of rows) {
    noteCheck(db, sweep.id, true); // from here on FINISH_TRIES_SEC is its limit
    if (nowSec() - sweep.swept_at < SENDING_SETTLES_SEC) continue;
    if (keySince !== null && keySince >= sweep.swept_at) {
      recordWithdrawalFailed(db, sweep, OUTCOME_UNKNOWN, null, true);
      continue;
    }
    const cfg = readConfig(db);
    const res = await exchange.finishWithdraw(
      session,
      { toAddress: sweep.to_address, btcAmount: sweep.btc_amount, idem: sweep.idem, sentAt: sweep.swept_at },
      cfg.withdraw_address_whitelisted_at !== null && cfg.withdraw_address === sweep.to_address,
    );
    if (res.ok) {
      recordWithdrawalSent(db, sweep, res.withdrawalId, false);
    } else if (res.delivery === "not_sent" && nowSec() - sweep.swept_at < FINISH_TRIES_SEC) {
      console.warn(`[autobuy-scheduler] sweep=${sweep.id} was interrupted; its outcome couldn't be read yet: ${res.detail}`);
      raiseNoAnswer(db, session, res, "withdraw_poll");
    } else {
      recordWithdrawalFailed(db, sweep, OUTCOME_UNKNOWN, res.detail);
    }
  }
}

// ───────────────────────────────────────────────────────────────────────
// Step 5: Poll withdraw_placed sweeps → confirmed / failed
// ───────────────────────────────────────────────────────────────────────

async function stepPollWithdraws(db: Database.Database): Promise<void> {
  const sweeps = db.prepare(
    `SELECT id, swept_at, btc_amount, coinbase_tx_id, status FROM autobuy_sweeps
      WHERE status IN ('placed', 'awaiting_approval') AND provider = ? LIMIT 5`,
  ).all(providerOf(db)) as Array<Sweep & { coinbase_tx_id: string; status: string }>;
  if (sweeps.length === 0) return;
  const keySince = exchange.keyConnectedAt(db);

  const unanswered = () => sweeps.forEach((s) => noteCheck(db, s.id, false));
  const session = openExchange(db);
  if (!session) {
    unanswered();
    // No key at all: the member took it out. Coinbase's wait for the day's notice.
    if (exchange.activePolicy(db).alertOnSilentPaths && readConfig(db).paused_reason !== "credentials_corrupted") {
      pauseWithReason(db, "no_credentials");
      raiseAlert(db, {
        type: "AUTOBUY_AUTH_FAILURE",
        latestRunId: null,
        context: { paused_reason: "no_credentials", http_status: null, source: "withdraw_poll", error: "no_credentials" },
      });
    }
    return;
  }

  const balances = await readBalances(db, session);
  if (!balances.ok) {
    raiseNoAnswer(db, session, balances, "withdraw_poll");
    unanswered();
    return;
  }
  if (balances.balances.btc === null) { unanswered(); return; }

  for (const sweep of sweeps) {
    const res = await exchange.getWithdrawal(session, sweep.coinbase_tx_id);
    if ((res.ok ? res.withdrawal : res).notFound && keySince !== null && keySince >= sweep.swept_at) {
      // Sent with an earlier key, from an account this one doesn't open: it can't be
      // followed any more, and only the member can look there.
      recordWithdrawalFailed(db, sweep, OUTCOME_UNKNOWN, null, true);
      if (sweep.status === "awaiting_approval") clearAlerts(db, "approval_decided");
      continue;
    }
    noteCheck(db, sweep.id, res.ok);
    if (!res.ok) {
      raiseNoAnswer(db, session, res, "withdraw_poll");
      continue; // retry next tick
    }
    clearAlerts(db, "api_ok"); // the key works and the exchange answers

    const now = nowSec();
    const w = res.withdrawal;
    if (w.state === "completed") {
      db.prepare(
        `UPDATE autobuy_sweeps SET status = 'confirmed', withdraw_txid = ? WHERE id = ?`,
      ).run(w.txHash, sweep.id);
      db.prepare(
        `UPDATE autobuy_runs
         SET status = 'withdraw_confirmed', withdraw_txid = ?, updated_at = ?
         WHERE withdraw_sweep_id = ? AND status = 'withdraw_placed'`,
      ).run(w.txHash, now, sweep.id);
      caps.resetFailureCounter(db);
      // Sweep confirmed — clear an awaiting-approval alert if this withdrawal was
      // parked. An earlier failed one keeps its notice: its bitcoin is still there.
      clearAlerts(db, "sweep");
      console.log(`[autobuy-scheduler] sweep confirmed sweep=${sweep.id} txid=${w.txHash ?? "<pending>"}`);
    } else if (w.state === "failed" || w.state === "cancelled" || w.state === "expired") {
      // A parked withdrawal that was refused: the approval is decided.
      if (sweep.status === "awaiting_approval") clearAlerts(db, "approval_decided");
      recordWithdrawalFailed(db, sweep, w.state, null);
    }
    // "pending" → leave as-is
  }
}

/** Did the exchange say anything about this withdrawal just now? Keeps when it first didn't. */
function noteCheck(db: Database.Database, sweepId: number, answered: boolean): void {
  db.prepare(
    `UPDATE autobuy_sweeps SET check_failing_since = CASE WHEN ? THEN NULL ELSE COALESCE(check_failing_since, ?) END WHERE id = ?`,
  ).run(answered ? 1 : 0, nowSec(), sweepId);
}

/** How long a withdrawal goes unchecked before the member is told. */
const UNCHECKED_TOLD_AFTER_SEC = 86400;

/**
 * A withdrawal the exchange has said nothing about for a day, whatever the reason: one
 * notice until it answers again. Not on Kraken, where each failed look is told at once.
 */
function tellUncheckedWithdrawals(db: Database.Database): void {
  if (exchange.activePolicy(db).alertOnSilentPaths) return;
  const oldest = db.prepare(
    `SELECT id, swept_at, btc_amount, check_failing_since AS since FROM autobuy_sweeps
      WHERE status IN ('sending', 'placed', 'awaiting_approval') AND provider = ? AND check_failing_since <= ? ORDER BY id LIMIT 1`,
  ).get(providerOf(db), nowSec() - UNCHECKED_TOLD_AFTER_SEC) as (Sweep & { since: number }) | undefined;
  if (!oldest) {
    clearAlerts(db, "withdrawal_checked");
    return;
  }
  raiseAlert(db, {
    type: "AUTOBUY_WITHDRAWAL_UNCHECKED",
    latestRunId: null,
    context: { sweep_id: oldest.id, btc_amount: oldest.btc_amount, sent_at: oldest.swept_at, since: oldest.since },
  });
}

// ───────────────────────────────────────────────────────────────────────
// Step 6: the balance snapshot and the low-funds warning (kraken-autobuy P5)
// ───────────────────────────────────────────────────────────────────────

/**
 * While Auto-Buy is ENABLED, make sure this tick has read the balances (reusing any read
 * it already made; Kraken's are stored for the page), then evaluate the low-funds warning
 * (E3/G3; Coinbase since 2026-12-28): it fires before a buy is due, when what the next
 * buys may draw from covers fewer than 2 of them at the CURRENT multiplier. Raised once
 * per episode (D-P5-4), which a dismissal doesn't end; cleared by funds_ok when 2+ are
 * covered (D-P5-3). A failed read, no usable spot price, or a tier that buys nothing,
 * neither raises nor clears (D-P5-5).
 */
async function stepBalanceSnapshotAndLowFunds(db: Database.Database): Promise<void> {
  const cfg = readConfig(db);
  if (!cfg.enabled) return;

  if (!balancesThisTick) {
    const session = openExchange(db);
    if (!session) return;
    const res = await readBalances(db, session);
    if (!res.ok) {
      raiseNoAnswer(db, session, res, "balance_snapshot");
      return;
    }
  }

  const d = currentDecision();
  if (!d) return; // no usable spot price, no current tier: no verdict
  const usdcBuys = exchange.activePolicy(db).usdcBuys;
  const coverage = fundsCoverage(
    balancesThisTick, cfg.base_unit_usd, d.multiplier, nowSec(),
    (usdcBuys ? cfg.currency_preference : "usd_only") as CurrencyPreference,
  );
  if (!coverage || coverage.buys_covered === null) return;

  if (isLowFunds(coverage)) {
    const active = db.prepare(
      `SELECT 1 FROM autobuy_alerts WHERE type = 'AUTOBUY_LOW_FUNDS' AND status = 'active' LIMIT 1`,
    ).get();
    if (active) return; // once per episode (D-P5-4)
    raiseAlert(db, {
      type: "AUTOBUY_LOW_FUNDS",
      latestRunId: null,
      context: {
        currency: coverage.currency,
        usd_available: coverage.usd_available,
        ...(usdcBuys ? { usdc_available: balancesThisTick?.usdc_available } : {}),
        next_buy_usd: coverage.next_buy_usd,
        buys_covered: coverage.buys_covered,
        multiplier: coverage.multiplier,
        read_at: coverage.read_at,
      },
    });
    return;
  }
  clearAlerts(db, "funds_ok");
}

/**
 * Fresh withdraw address provisioning — called from GET /api/autobuy/status
 * if the config's withdraw_address is empty. Generates one via LND and
 * persists it. The operator then whitelists it in Coinbase.
 */
export async function ensureWithdrawAddress(db: Database.Database): Promise<string> {
  const cfg = readConfig(db);
  if (cfg.withdraw_address) return cfg.withdraw_address;
  // Not known now: the next tick learns it (checkWallet).
  const pubkey = await getLndInfo().then((i) => i.public_key ?? null, () => null);
  const { address } = await createLndChainAddress();
  // Conditional write — if another caller beat us to it, keep theirs.
  db.prepare(
    `UPDATE autobuy_config
     SET withdraw_address = ?, withdraw_address_pubkey = ?
     WHERE id = 1 AND (withdraw_address IS NULL OR withdraw_address = '')`,
  ).run(address, pubkey);
  const after = db.prepare(`SELECT withdraw_address FROM autobuy_config WHERE id = 1`).get() as { withdraw_address: string };
  return after.withdraw_address;
}

/**
 * Is the withdrawal address still this node's own? Asked of LND at every tick, before
 * anything is sent (bug hunt 2, finding 4).
 *
 *   ours        the node is the one that made it, or there is no address yet
 *   changed     it isn't: Auto-Buy stops, and the address goes with every approval of it
 *   unanswered  LND can't say yet whose it is: nothing is sent this tick
 *
 * The same node isn't proof: a wallet restored from its words keeps the node's identity, but
 * finds only the addresses that were used (Polar gate, 2026-12-29). So the address itself is
 * asked about at every tick: LND signs with its key → the wallet's own. LND can't → the
 * address is looked up in the wallet's whole list: there → its own; not there, or no address
 * there at all → the wallet is new, or was restored. An LND that answers neither (before
 * 0.16, an error, a list too long for the deadline) leaves it as it was, with a line in the
 * log, and the next tick asks again: a node isn't stopped for that. An address from before
 * migration 101 has no node saved with it, and gets it here.
 *
 * "Not there" is proof only once LND is synced. A wallet lists every address it made, from
 * the same database that stored it before handing it out (LND 0.18.0 to 0.21.8 read:
 * BtcWallet.ListAddresses, btcwallet NewAddress). But one being restored from its words
 * finds its addresses again block by block, and LND answers while that runs, with
 * synced_to_chain false until it is done (BtcWallet.IsSynced).
 */
async function checkWallet(db: Database.Database): Promise<"ours" | "changed" | "unanswered"> {
  const cfg = readConfig(db);
  if (!cfg?.withdraw_address) return "ours";
  let info: Awaited<ReturnType<typeof getLndInfo>> | undefined; // read before the list: "synced" must hold for it
  try { info = await getLndInfo(); } catch { /* unanswered */ }
  const pubkey = info?.public_key;
  if (!pubkey) return "unanswered";
  if (!cfg.withdraw_address_pubkey || cfg.withdraw_address_pubkey === pubkey) {
    // LND signs with its own address at once, however many it has; the list is only read
    // when it couldn't.
    const own = (await ownsLndChainAddress(cfg.withdraw_address))
      ? [cfg.withdraw_address]
      : await getLndChainAddresses(LND_ADDRESS_LIST_TIMEOUT_MS).catch((err: unknown) => {
          console.warn("[autobuy-scheduler] LND couldn't say whether the withdrawal address is its own; going on as before:", err);
          return null;
        });
    if (own === null) return "ours";
    if (own.includes(cfg.withdraw_address)) {
      db.prepare(`UPDATE autobuy_config SET withdraw_address_pubkey = ? WHERE id = 1 AND withdraw_address = ?`).run(pubkey, cfg.withdraw_address);
      return "ours";
    }
    if (!info?.synced_to_chain) return "unanswered";
  }

  // A node that never set Auto-Buy up has an address too (GET /status makes one): it
  // only gets a new one, with nothing to tell.
  const inUse = cfg.enabled === 1 || cfg.withdraw_address_whitelisted_at !== null;
  db.transaction(() => {
    db.prepare(
      `UPDATE autobuy_config SET withdraw_address = '', withdraw_address_pubkey = NULL, withdraw_address_whitelisted_at = NULL WHERE id = 1`,
    ).run();
    db.prepare(`UPDATE kraken_credentials SET withdraw_method_id = NULL, withdraw_address_id = NULL WHERE id = 1`).run();
    if (inUse) {
      pauseWithReason(db, "wallet_changed");
      raiseAlert(db, { type: "AUTOBUY_WALLET_CHANGED", latestRunId: null, context: { old_address: cfg.withdraw_address } });
    }
  }).immediate();
  console.warn("[autobuy-scheduler] the withdrawal address is another wallet's; dropped");
  return "changed";
}
