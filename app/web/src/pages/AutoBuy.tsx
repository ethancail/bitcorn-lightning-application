import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { lastRun, reasonSelectors } from "../autoBuy/lastBuy";
import { useLanding } from "../components/useLanding";
import { api, type AutoBuyStatus, type AutoBuyModel, type AutoBuyAlert } from "../api/client";
import ValuationTab from "../components/autoBuy/ValuationTab";
import StrategyTab, { MasterControl } from "../components/autoBuy/StrategyTab";
import AlertsTab from "../components/autoBuy/AlertsTab";
import AutoBuyAlertBanner from "../components/autoBuy/AutoBuyAlertBanner";
import { deriveBadge } from "../autoBuy/alertView";
import { exchangeName, holdLabel } from "../autoBuy/exchangeCopy";
import { entitlementNotice } from "../autoBuy/modelView";
import { usePlanDraft } from "../autoBuy/planDraft";
import { Icon } from "../components/icons";
import Switch from "../components/Switch";

// "alerts" added in v1.17.9 (Phase 2) — failure-notification history.
type TabId = "valuation" | "strategy" | "alerts";

/**
 * The page's price notice (powerlaw-dca), or null. Without the model, or
 * without a usable spot price, today's tier and buy amount cannot be worked
 * out — and the Strategy tab's degraded Missed-buys body says "see the notice
 * above", so this IS that notice. R25: DRAFT copy.
 */
function priceNotice(model: AutoBuyModel | null, modelFailed: boolean): { kind: "model" | "price"; type: string; msg: string } | null {
  if (modelFailed && !model) {
    return {
      kind: "model",
      type: "Fair-value model unavailable",
      msg: "This node couldn't load the Auto-Buy model, so today's tier and buy amount can't be shown. Reload the page to try again.",
    };
  }
  if (model && !model.today.spot.usable) {
    const limit = model.model.spot_max_age_minutes;
    return {
      kind: "price",
      type: "Bitcoin price unavailable",
      msg:
        `No Bitcoin price has been fetched in the last ${limit} minutes, so today's tier and buy amount can't be worked out. ` +
        "A buy that falls due meanwhile waits, and is tried again until a price arrives. " +
        "If the price is still missing when the next buy is due, the waiting buy is recorded as missed, and you can buy it later from the missed-buys block.",
    };
  }
  return null;
}

export default function AutoBuy() {
  // My Dashboard's "See why" leads to the last buy (LAST_BUY_PATH): the tab it
  // is on, and once all is read, the place on it that says why.
  const [searchParams] = useSearchParams();
  const showLastBuy = searchParams.get("show") === "last-buy";
  const [tab, setTab] = useState<TabId>(showLastBuy ? "strategy" : "valuation");
  const [historyRead, setHistoryRead] = useState(false);
  const onHistoryRead = useCallback(() => setHistoryRead(true), []);
  const pageRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<AutoBuyStatus | null>(null);
  const [model, setModel] = useState<AutoBuyModel | null>(null);
  const [loading, setLoading] = useState(true);
  const [modelFailed, setModelFailed] = useState(false);
  const [alerts, setAlerts] = useState<AutoBuyAlert[]>([]);
  const plan = usePlanDraft(status?.config ?? null);
  const [ranNow, setRanNow] = useState(0);

  const refresh = useCallback(() => {
    return Promise.allSettled([
      api.getAutoBuyStatus(),
      api.getAutoBuyModel(),
      api.getAutoBuyAlerts(),
    ]).then(([sR, mR, aR]) => {
      if (sR.status === "fulfilled") setStatus(sR.value);
      // powerlaw-dca S4: the model route replaces the valuation read. A failed
      // poll keeps the last model it had rather than blanking the display.
      if (mR.status === "fulfilled") {
        setModel(mR.value);
        setModelFailed(false);
      } else {
        setModelFailed(true);
      }
      // Active-alert fetch is best-effort — a failure here must not blank the
      // page or surface as the price notice.
      if (aR.status === "fulfilled") setAlerts(aR.value);
    });
  }, []);

  useEffect(() => {
    refresh().finally(() => setLoading(false));
    // Active alerts (and the rest) poll every 30s — matches the existing page
    // cadence and the spec §5 on-page interval.
    const id = setInterval(refresh, 30_000);
    return () => clearInterval(id);
  }, [refresh]);

  const handleDismissAlert = useCallback(async (id: number) => {
    try {
      await api.dismissAutoBuyAlert(id);
      const fresh = await api.getAutoBuyAlerts();
      setAlerts(fresh);
    } catch {
      // best-effort — the 30s poll will reconcile if the dismiss raced
    }
  }, []);

  useLanding(showLastBuy && status && historyRead ? "last-buy" : null, pageRef, () => {
    const run = status && lastRun(status);
    if (!run) return null;
    const at = reasonSelectors(run, alerts).map((s) => pageRef.current?.querySelector<HTMLElement>(s)).find((el) => el != null);
    if (at) at.tabIndex = -1; // to be focused by script only
    return at;
  });

  const priceBanner = priceNotice(model, modelFailed);
  // R16: a member whose entitlement lapsed must see why Auto-Buy stopped.
  const entitlementBanner = entitlementNotice(status?.entitlement);
  const alertBadge = deriveBadge(alerts);
  // The price notice shows on these two tabs only (see its gate below).
  const priceBannerShown = priceBanner != null && (tab === "valuation" || tab === "strategy");
  // Capture review item 5: an alert that repeats a notice on screen is not
  // shown twice. It stays in the Alerts tab, and in the tab's badge count.
  const bannerAlerts = alerts.filter((a) =>
    !((a.type === "AUTOBUY_NOT_ENTITLED" || a.type === "AUTOBUY_MEMBERSHIP_UNCONFIRMED") && entitlementBanner) &&
    !(a.type === "AUTOBUY_PRICE_UNAVAILABLE" && priceBannerShown && priceBanner?.kind === "price"));

  return (
    <div ref={pageRef}>
      <div style={{ marginBottom: 24 }}>
        <h1 style={{ marginBottom: 4 }}>Auto-Buy Strategy</h1>
        <p className="text-dim" style={{ fontSize: "0.875rem" }}>
          {/* The exchange and its hold come from the API (P6, D-P6-2); before
              the status loads, the line names no exchange. */}
          {(() => {
            const ex = status?.config ? exchangeName(status.config.provider) : null;
            const len = holdLabel(status?.config?.hold_seconds);
            // powerlaw-dca R33/R42: "SAGE 2.0" names the strategy here and only
            // here; R46: this does not wait on the switchover wording. The
            // strategy phrase is Cael's (relayed 2026-12-04) and may be adjusted
            // before the PR.
            return `Buys bitcoin on ${ex ?? "your exchange"} on a schedule using SAGE 2.0, now based on the power law instead of on-chain indicators. ` +
              `Each buy waits out ${ex ? `${ex}'s` : "the exchange's"} ${len ? `${len} ` : ""}withdrawal hold, ` +
              `then goes to your node's on-chain wallet on the weekly sweep.`;
          })()}
        </p>
      </div>

      {/* On or paused, on every tab and before the notices, so it never moves
          (Ethan, 2026-12-30). Nothing shows while the node's state is unknown. */}
      {loading && <div className="loading-shimmer" style={{ height: 80, borderRadius: 6, marginBottom: 16 }} />}
      {status?.config && (
        <MasterControl status={status} onRefresh={refresh} onRan={() => setRanNow((n) => n + 1)} plan={plan} planInView={tab === "strategy"} />
      )}

      {/* R16: on every tab. Whatever tab a lapsed member opens, the page
          says why Auto-Buy is not buying. */}
      {entitlementBanner && (
        <div className="alert warning" data-testid="entitlement-notice" style={{ marginBottom: 16 }}>
          <span className="alert-icon"><Icon name="warn" /></span>
          <div className="alert-body">
            <div className="alert-type">{entitlementBanner.title}</div>
            <div className="alert-msg">{entitlementBanner.message}</div>
          </div>
        </div>
      )}

      {/* ⚠ The gate is `valuation` OR `strategy`, not `valuation` alone.
          The Strategy tab's Missed-buys block renders a degraded body that says
          "see the notice above" when the amount cannot be computed — and this
          IS that notice. Gated to the valuation tab, that sentence pointed at
          nothing, which is the same defect class the Auto-Buy arc exists to
          fix. Widened to the two tabs that can reference it; `alerts` has its
          own banner and does not. (powerlaw-dca: the referent moved from the
          valuation error to the price notice; the gate is unchanged.) */}
      {priceBannerShown && priceBanner && (
        <div className="alert warning" data-testid="price-notice" style={{ marginBottom: 16 }}>
          <span className="alert-icon"><Icon name="warn" /></span>
          <div className="alert-body">
            <div className="alert-type">{priceBanner.type}</div>
            <div className="alert-msg">{priceBanner.msg}</div>
          </div>
        </div>
      )}

      {/* Active failure alerts — persistent across all tabs (spec §4b). */}
      <AutoBuyAlertBanner alerts={bannerAlerts} onDismiss={handleDismissAlert} />

      <div style={{ marginBottom: 24, maxWidth: "36rem" }}>
        <Switch
          label="Part of Auto-Buy"
          options={[
            { value: "valuation", label: "Valuation Chart" },
            { value: "strategy", label: "DCA Strategy" },
            {
              value: "alerts",
              label: alertBadge.count > 0
                ? <>Alerts <span className={`badge ${alertBadge.severity === "critical" ? "badge-red" : "badge-amber"}`}>{alertBadge.count}</span></>
                : "Alerts",
            },
          ]}
          value={tab}
          onChange={setTab}
        />
      </div>

      {loading ? (
        <div className="loading-shimmer" style={{ height: 320, borderRadius: 6 }} />
      ) : (
        <>
          {tab === "valuation" && <ValuationTab model={model} status={status} />}
          {tab === "strategy" && <StrategyTab status={status} onRefresh={refresh} model={model} plan={plan} ranNow={ranNow} onHistoryRead={onHistoryRead} />}
          {tab === "alerts" && <AlertsTab />}
        </>
      )}
    </div>
  );
}
