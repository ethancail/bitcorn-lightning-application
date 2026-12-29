// Subscription auto-pay scheduler — member-node-local renewal tick.
//
// Implements specs/2026-06-12-subscription-auto-pay-implementation.md §3.
//
// The architectural crux (verified at Gate 1): no existing member-side process
// observes the member's own tier with the browser closed. observeTierForTransition
// fires only on browser-driven status polls, and the detector/tier3 loops starve
// on a member's empty subscription table. Auto-pay exists precisely for the
// absent member, so it needs this dedicated scheduler.
//
// It is a THIN orchestrator: fetch the member's own status, reduce it to a tier,
// ask the pure shouldAutoPay trigger what to do, and either run executePayFromNode
// (the same entry point the manual modal uses — one shared in-flight lock) or
// no-op. All decision logic is pure (autoPayTrigger.ts); all error→alert
// classification is pure (autoPayAlerts.ts). The tick never throws.
//
// Runs on ALL nodes but acts only on members — the runOnce() guard skips
// treasury, so a node that transitions to member role picks it up.

import { db } from "../db";
import { ENV } from "../config/env";
import { getNodeInfo } from "../api/read";
import { getMemberProfile } from "../profile/profileStore";
import { fetchLocalSubscriptionStatus } from "./memberStatusClient";
import {
  checkWallet,
  executePayFromNode,
  isSendInFlight,
  parseCreditState,
  parseStatusForPayment,
  payTargetRefusal,
  readWalletForPayment,
  type PayFromNodeError,
  type PayTargetRefusal,
} from "./payFromNode";
import { RECOVERABLE_LAPSED, failureHolds, shouldAutoPay, type AutoPayTier } from "./autoPayTrigger";
import {
  classifyAutoPayError,
  currentPriceCauseKey,
  overdueCauseKey,
  payTargetCauseKey,
  priceCauseKey,
  unverifiedCauseKey,
  type PriceAlertReason,
} from "./autoPayAlerts";
import { getCurrentPin } from "./depositAddressPin";
import { SUBSCRIPTION_PRICE_CAP_SATS } from "./priceCap";
import {
  getActiveAlerts,
  recordAutoPaySuccess,
  recordAutoPayFailure,
  recordCauseAlert,
  refreshAlertContext,
  resolveClearedCauseAlerts,
  resolveSendFailures,
  resolveStaleSucceeded,
  type AutoPayAlertView,
} from "./autoPayAlertStore";
import { releaseOldRefusedMarkers } from "./oldRefusedMarkers";
import { clearMarkersOnCredit, listActiveMarkers } from "./sendMarker";

// AUTOPAY_SUCCEEDED auto-resolves after this window (Gate-1 rec C: 24h or next
// lapse episode). Not env-tunable — it is a UX lifetime, not a safety knob.
const SUCCEEDED_TTL_SEC = 24 * 3600;

let intervalHandle: ReturnType<typeof setInterval> | null = null;
let running = false; // skip overlapping ticks (the async runOnce may still be in flight)
// The episode an AUTOPAY_STATUS_UNVERIFIED alert belongs to: the last verified
// status this process saw, or process start (unverifiedCauseKey).
let lastVerifiedAtSec = Math.floor(Date.now() / 1000);

/** A restart of the Umbrel takes LND some minutes, and every tick meanwhile finds a
 *  signature it can't check. Told only after this long. */
const LND_SILENT_BEFORE_NOTICE_SEC = 10 * 60;
// Since when LND has checked nothing; null while it does.
let lndSilentSinceSec: number | null = null;

/** Is this status unverified only because LND is silent, and not for long yet?
 *  Nothing is paid on it either way. */
function lndMayBeStarting(verificationReason: string | undefined): boolean {
  if (verificationReason !== "lnd_unavailable") {
    lndSilentSinceSec = null;
    return false;
  }
  lndSilentSinceSec ??= nowSec();
  return nowSec() - lndSilentSinceSec < LND_SILENT_BEFORE_NOTICE_SEC;
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

/** With no network fee rate a due renewal waits. That is no failed try: every tick
 *  looks again, and the renewal goes at the first one with a rate. The member hears
 *  of it after an hour, and not after days: auto-pay starts when the grace ends, so
 *  the hosted services are paused all the while. */
const RATE_WAIT_TOLD_AFTER_SEC = 3600;
// Since when there has been no rate; null while there is one, or none is needed.
let noRateSinceSec: number | null = null;

function rateIsMissing(memberPubkey: string, detail: string): void {
  noRateSinceSec ??= nowSec();
  if (nowSec() - noRateSinceSec < RATE_WAIT_TOLD_AFTER_SEC) return;
  // What is missing can't be known without a rate, so the notice asking for it goes.
  // If it is still short when there is one, the next try says so again.
  resolveClearedCauseAlerts(db, memberPubkey, "AUTOPAY_INSUFFICIENT_FUNDS", new Set());
  // One notice for the whole wait, across restarts of the app.
  if (getActiveAlerts(db, memberPubkey).some((a) => a.type === "AUTOPAY_FEE_ESTIMATE_FAILED")) return;
  recordCauseAlert(db, memberPubkey, {
    type: "AUTOPAY_FEE_ESTIMATE_FAILED",
    causeKey: `no_rate|since:${noRateSinceSec}`,
    context: { error_code: "fee_estimate_failed", detail, nothing_sent: true },
  });
}

/** There is a rate again, or the renewal no longer waits for one. */
function rateWaitIsOver(memberPubkey: string): void {
  noRateSinceSec = null;
  resolveClearedCauseAlerts(db, memberPubkey, "AUTOPAY_FEE_ESTIMATE_FAILED", new Set());
}

/** Refusals from before the rate was looked at, which leave a wait as it was. */
const SAYS_NOTHING_OF_THE_RATE: ReadonlySet<PayFromNodeError> = new Set<PayFromNodeError>([
  "status_unavailable",
  "status_unverified",
  "status_incomplete",
  "payment_in_flight",
  "lnd_unavailable",
  "send_failed",
]);

/**
 * Does the wallet have enough now, after a try that failed for want of it?
 * After our own check stopped the last try, passing that check is enough. After
 * LND refused although our check passed, the same bitcoin would be refused
 * again, so only more confirmed bitcoin than at that try counts. The figures are
 * that try's, kept in the alert; without them the next try waits its turn.
 *
 * Still short by our own check: the notice gets the figures of now, so that what it
 * asks for follows the fee rate and the wallet.
 */
async function walletHasEnoughNow(memberPubkey: string, alert: AutoPayAlertView, priceSats: number): Promise<boolean> {
  const before = alert.context?.balance_sats;
  if (typeof before !== "number") return false;
  const wallet = await readWalletForPayment();
  if (!wallet.ok) {
    if (wallet.code === "fee_estimate_failed") rateIsMissing(memberPubkey, wallet.detail);
    return false;
  }
  rateWaitIsOver(memberPubkey);
  const { fee_sats, shortfall_sats } = checkWallet(wallet, priceSats);
  if (shortfall_sats != null) {
    if (alert.context?.refused_by === "check") {
      refreshAlertContext(db, alert.id, {
        price_sats: priceSats,
        balance_sats: wallet.funds.confirmed_sats,
        total_sats: wallet.funds.total_sats,
        reserve_sats: wallet.funds.reserve_sats,
        estimated_fee_sats: fee_sats,
        shortfall_sats,
      });
    }
    return false;
  }
  return alert.context?.refused_by !== "lnd" || wallet.funds.confirmed_sats > before;
}

/** The treasury's price or address is one this node won't pay. */
function warnPayTarget(
  memberPubkey: string,
  r: {
    code: PayTargetRefusal["code"];
    detail: string;
    price_sats?: number;
    pinned_address?: string | null;
    stated_address?: string;
  },
): void {
  // The notice says "Nothing has been sent" unless a renewal just was.
  const renewalSent =
    listActiveMarkers(db, memberPubkey).length > 0 ||
    getActiveAlerts(db, memberPubkey).some((a) => a.type === "AUTOPAY_SUCCEEDED");
  recordCauseAlert(db, memberPubkey, {
    type: "AUTOPAY_PAY_TARGET_REFUSED",
    causeKey: payTargetCauseKey(r.code, r),
    context: {
      error_code: r.code,
      detail: r.detail,
      reason: r.code,
      price_sats: r.price_sats ?? null,
      pinned_address: r.pinned_address ?? null,
      stated_address: r.stated_address ?? null,
      renewal_sent: renewalSent,
    },
  });
}

/** The price is above the one the member accepted, or none ever was. */
function warnPrice(memberPubkey: string, priceSats: number, acknowledged: number | null): void {
  const reason: PriceAlertReason = acknowledged == null ? "no_acknowledged_price" : "price_above_acknowledged";
  recordCauseAlert(db, memberPubkey, {
    type: "AUTOPAY_PRICE_NOT_ACKNOWLEDGED",
    causeKey: priceCauseKey(reason, priceSats, acknowledged),
    context: { reason, price_sats: priceSats, acknowledged_price_sats: acknowledged },
  });
}

/** One scheduler tick. Exported so the tests can drive a tick directly. */
export async function runOnce(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const node = getNodeInfo();
    // Member nodes only (skip treasury); need a pubkey to scope alerts.
    if (!node || node.node_role === "treasury" || !node.pubkey) return;
    const memberPubkey = node.pubkey;

    // Housekeeping: retire stale SUCCEEDED notifications (24h lifecycle).
    resolveStaleSucceeded(db, memberPubkey, nowSec() - SUCCEEDED_TTL_SEC);

    const profile = getMemberProfile(memberPubkey);
    const autoPayEnabled = profile?.auto_pay_enabled === 1;

    // Observe the member's own tier (browser-independent), through the one
    // verifying fetch. Unreachable / no cached token is a silent deferral, no
    // alert. An UNVERIFIED status counts as no status for every actor below
    // (treasury-price-trust spec §4): the trigger does not run, no marker is
    // cleared, no alert is housekept — and, if auto-pay is on, the member is
    // told why (AUTOPAY_STATUS_UNVERIFIED), once per episode; when it is LND that
    // doesn't answer, only after a while. A notice from before stands meanwhile.
    const statusResult = await fetchLocalSubscriptionStatus();
    if (!statusResult.ok) {
      if (statusResult.code === "status_unverified") {
        const key = unverifiedCauseKey(
          statusResult.verdict,
          statusResult.verification_reason,
          lastVerifiedAtSec,
        );
        const maybeStarting = lndMayBeStarting(statusResult.verification_reason);
        if (autoPayEnabled && maybeStarting) return;
        if (autoPayEnabled) {
          recordCauseAlert(db, memberPubkey, {
            type: "AUTOPAY_STATUS_UNVERIFIED",
            causeKey: key,
            context: {
              verdict: statusResult.verdict,
              verification_reason: statusResult.verification_reason ?? null,
              detail: statusResult.detail,
            },
          });
        }
        resolveClearedCauseAlerts(
          db,
          memberPubkey,
          "AUTOPAY_STATUS_UNVERIFIED",
          new Set(autoPayEnabled ? [key] : []),
        );
        if (ENV.debug) {
          console.log(`[autopay] status not verified (${statusResult.verdict}); not acting on it`);
        }
        return;
      }
      if (ENV.debug) {
        console.log(`[autopay] status unavailable (${statusResult.code}); deferring`);
      }
      return;
    }
    const status = statusResult.status;
    lastVerifiedAtSec = nowSec();
    lndSilentSinceSec = null;
    resolveClearedCauseAlerts(db, memberPubkey, "AUTOPAY_STATUS_UNVERIFIED", new Set());
    const tier: AutoPayTier =
      status.applicable === true ? (status.current_tier as AutoPayTier) : null;

    // The pay-target alert is raised as soon as its cause holds on a verified
    // status, and resolves when it no longer does: the price is integer and
    // capped, and the address is the pin (spec §5, §6.3).
    const liveTarget = status.applicable === true ? parseStatusForPayment(status) : null;
    const liveRefusal = liveTarget
      ? payTargetRefusal(
          liveTarget,
          getCurrentPin(db, memberPubkey)?.deposit_address ?? null,
          SUBSCRIPTION_PRICE_CAP_SATS,
        )
      : null;
    resolveClearedCauseAlerts(
      db,
      memberPubkey,
      "AUTOPAY_PAY_TARGET_REFUSED",
      new Set(liveRefusal ? [payTargetCauseKey(liveRefusal.code, liveRefusal)] : []),
    );

    // The pay-from-node guards' housekeeping, every tick and whatever the
    // trigger decides (spec §3.6, §4.3): clear send markers the status shows
    // credited, then resolve each guard alert whose cause no longer holds.
    clearMarkersOnCredit(db, memberPubkey, parseCreditState(status), nowSec());
    releaseOldRefusedMarkers(db, memberPubkey, nowSec());
    resolveClearedCauseAlerts(
      db,
      memberPubkey,
      "AUTOPAY_SETTLEMENT_OVERDUE",
      new Set(listActiveMarkers(db, memberPubkey).map((m) => overdueCauseKey(m.id))),
    );
    if (status.applicable === true && typeof status.price_sats === "number") {
      const acknowledged = profile?.last_acknowledged_price ?? null;
      const liveKey = currentPriceCauseKey(status.price_sats, acknowledged);
      resolveClearedCauseAlerts(
        db,
        memberPubkey,
        "AUTOPAY_PRICE_NOT_ACKNOWLEDGED",
        new Set(liveKey ? [liveKey] : []),
      );
      // Warn at once, not when the wait after a payment ends. A try that fails
      // on the same cause adds no second row. A new price before the renewal is
      // due has its own banner, with the button that accepts it (priceChange.ts).
      if (autoPayEnabled && liveRefusal) {
        // An unpinned address is the first one seen, not a changed one.
        if (liveRefusal.code !== "deposit_address_changed" || liveRefusal.pinned_address != null) {
          warnPayTarget(memberPubkey, liveRefusal);
        }
      } else if (autoPayEnabled && liveKey && tier != null && RECOVERABLE_LAPSED.has(tier)) {
        warnPrice(memberPubkey, status.price_sats, acknowledged);
      }
    }

    // Paid up, however it was paid: the failed tries are over.
    if (tier === "current") resolveSendFailures(db, memberPubkey);

    const activeAlerts = getActiveAlerts(db, memberPubkey);
    const triggerInput = {
      tier,
      autoPayEnabled,
      sendInFlight: isSendInFlight(),
      activeAlerts,
      nowSec: nowSec(),
      settlementCooldownSec: Math.floor(ENV.autoPaySettlementCooldownMs / 1000),
      failureBackoffSec: Math.floor(ENV.autoPayFailureBackoffMs / 1000),
      failurePauseThreshold: ENV.autoPayFailurePauseThreshold,
      dailyRetrySec: Math.floor(ENV.autoPayDailyRetryMs / 1000),
      walletHasEnough: false,
    };
    let decision = shouldAutoPay(triggerInput);
    // Held only for want of bitcoin? Then look at the wallet.
    if (decision === "defer" && liveTarget && shouldAutoPay({ ...triggerInput, walletHasEnough: true }) === "fire") {
      const short = activeAlerts.find((a) => failureHolds(a, triggerInput));
      if (short && (await walletHasEnoughNow(memberPubkey, short, liveTarget.price_sats))) decision = "fire";
    }

    if (decision !== "fire") {
      // Nothing is due, or auto-pay is off.
      if (decision === "skip") rateWaitIsOver(memberPubkey);
      if (ENV.debug && decision === "defer") {
        console.log(`[autopay] tier=${tier} enabled=${autoPayEnabled} → defer`);
      }
      return;
    }

    console.log(`[autopay] firing renewal — observed tier=${tier}`);
    const result = await executePayFromNode({ origin: "auto", memberPubkey });
    if (!result.ok && result.code === "fee_estimate_failed") {
      if (ENV.debug) console.log(`[autopay] waiting for a network fee rate: ${result.detail}`);
      rateIsMissing(memberPubkey, result.detail);
      return;
    }
    if (result.ok || result.estimated_fee_sats != null || !SAYS_NOTHING_OF_THE_RATE.has(result.code)) {
      rateWaitIsOver(memberPubkey);
    }
    if (result.ok) {
      console.log(`[autopay] renewal sent — txid=${result.txid} amount=${result.price_sats} sats`);
      recordAutoPaySuccess(db, memberPubkey, {
        txid: result.txid,
        price_sats: result.price_sats,
      });
      return;
    }

    // Failure: classify to an alert type. The deferral cases
    // (status_unavailable / payment_in_flight / settlement_pending below the
    // hold time) classify to null → no alert, retry next tick.
    // A send with an unknown outcome is its own alert whatever its code: the
    // others say what stopped a payment that did not go.
    const alertType = result.may_have_been_sent ? "AUTOPAY_PAYMENT_FAILED" : classifyAutoPayError(result.code);
    if (!alertType) {
      if (result.code === "status_incomplete") {
        // Logged whatever the debug setting: a malformed treasury status, not
        // a transient outage, and it holds auto-pay until the status is fixed.
        console.warn(`[autopay] renewal refused — ${result.code}: ${result.detail}`);
      } else if (ENV.debug) {
        console.log(`[autopay] deferred (${result.code}); no alert`);
      }
      return;
    }
    console.warn(`[autopay] renewal failed — ${result.code}: ${result.detail}`);

    // The guard refusals: one alert per cause, never fed to the backoff.
    if (alertType === "AUTOPAY_SETTLEMENT_OVERDUE" && result.marker) {
      recordCauseAlert(db, memberPubkey, {
        type: alertType,
        causeKey: overdueCauseKey(result.marker.id),
        context: {
          error_code: result.code,
          detail: result.detail,
          marker_id: result.marker.id,
          marker_created_at: result.marker.created_at,
          amount_sats: result.marker.amount_sats,
          txid: result.marker.txid,
        },
      });
      return;
    }
    if (alertType === "AUTOPAY_PRICE_NOT_ACKNOWLEDGED" && result.price_sats != null) {
      warnPrice(memberPubkey, result.price_sats, result.acknowledged_price_sats ?? null);
      return;
    }
    // treasury-price-trust: one alert per cause, never fed to the backoff.
    if (alertType === "AUTOPAY_STATUS_UNVERIFIED" && result.reason) {
      if (lndMayBeStarting(result.verification_reason)) return;
      recordCauseAlert(db, memberPubkey, {
        type: alertType,
        causeKey: unverifiedCauseKey(result.reason, result.verification_reason, lastVerifiedAtSec),
        context: {
          error_code: result.code,
          detail: result.detail,
          verdict: result.reason,
          verification_reason: result.verification_reason ?? null,
        },
      });
      return;
    }
    if (
      alertType === "AUTOPAY_PAY_TARGET_REFUSED" &&
      (result.code === "price_above_cap" ||
        result.code === "price_not_integer" ||
        result.code === "deposit_address_changed")
    ) {
      warnPayTarget(memberPubkey, { ...result, code: result.code });
      return;
    }
    recordAutoPayFailure(db, memberPubkey, {
      type: alertType,
      context: {
        error_code: result.code,
        detail: result.detail,
        price_sats: result.price_sats ?? null,
        balance_sats: result.balance_sats ?? null,
        estimated_fee_sats: result.estimated_fee_sats ?? null,
        total_sats: result.total_sats ?? null,
        reserve_sats: result.reserve_sats ?? null,
        shortfall_sats: result.shortfall_sats ?? null,
        // The notice says "Nothing was sent" only on true. Alerts from before
        // this field have none, so they never say it.
        nothing_sent: !result.may_have_been_sent,
        refused_by:
          result.code !== "insufficient_funds" || result.may_have_been_sent
            ? null
            : result.refused_by_lnd
              ? "lnd"
              : "check",
      },
    });
  } catch (err: any) {
    // Never let a tick throw — alerting/auto-pay is additive.
    console.error("[autopay] tick failed:", err?.message ?? String(err));
  } finally {
    running = false;
  }
}

export function startAutoPayScheduler(): void {
  const intervalMs = ENV.autoPayPollIntervalMs;
  console.log(
    `[autopay] starting scheduler (${Math.round(intervalMs / 1000)}s interval, member nodes only)`,
  );
  // Short startup delay so LND + the token-refresh first tick can settle
  // (mirrors the member advisor's 5s startup delay).
  setTimeout(() => void runOnce(), 5_000);
  intervalHandle = setInterval(() => void runOnce(), intervalMs);
}

export function stopAutoPayScheduler(): void {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}
