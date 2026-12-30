// app/web/src/components/autoBuy/ValuationTab.tsx
//
// The power-law model display (powerlaw-dca). Everything it shows comes from
// GET /api/autobuy/model and GET /api/autobuy/status: the bundle holds no copy
// of A, B, a tier or a threshold (S4). The tab keeps its id and label
// ("Valuation Chart"); whether to rename it is an open question for Ethan.
//
// ⚠ R25: every user-facing string here is DRAFT copy for Ethan's review.
import { useEffect, useState } from "react";
import type { AutoBuyModel, AutoBuyStatus, AutoBuyTier } from "../../api/client";
import { fmtUsd } from "../actionConfirm/confirmAction";
import CapWarningNotice from "./CapWarningNotice";
import {
  boundPct,
  fmtMultiplier,
  inTier,
  isMembershipInactive,
  waitsForMembership,
  largestMultiplier,
  missingKeyFor,
  pctOfFairValue,
  thisBuyCard,
  tierPriceLabel,
  tierRangeLabel,
  tierRowLabel,
} from "../../autoBuy/modelView";
import { Icon } from "../icons";

/** Ethan's ruling, capture review item 1: at or under this width, one row per tier. */
export const NARROW_QUERY = "(max-width: 767px)";

/** Does `query` match now, following changes? False where matchMedia is absent. */
function useMediaQuery(query: string): boolean {
  const get = (): boolean => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches;
  const [matches, setMatches] = useState(get);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(query);
    const on = (): void => setMatches(mql.matches);
    on();
    mql.addEventListener("change", on);
    return () => mql.removeEventListener("change", on);
  }, [query]);
  return matches;
}

interface Props {
  /** null when the model route failed; the page's notice says so. */
  model: AutoBuyModel | null;
  status: AutoBuyStatus | null;
}

/** Whole minutes, for the spot price's age. */
function ageMinutes(ms: number): number {
  return Math.floor(ms / 60_000);
}

export default function ValuationTab({ model, status }: Props) {
  if (!model) {
    return (
      <div className="panel">
        <div className="panel-body">
          <em className="text-dim">The fair-value model isn't available right now — see the notice above.</em>
        </div>
      </div>
    );
  }

  const { today, tiers } = model;
  const spot = today.spot;
  const ratio = today.ratio;
  const mult = today.multiplier;
  const base = status?.config?.base_unit_usd ?? null;
  const noKeyFor = missingKeyFor(status);
  const thisBuy = thisBuyCard(model, status?.entitlement, noKeyFor);

  // The tier with the largest multiplier, for the 3× warning: its multiplier
  // and its upper bound both come from the served table.
  const top = largestMultiplier(tiers);
  const topTier = top === null ? undefined : tiers.find((t) => t.multiplier === top);

  return (
    <div data-testid="model-display">
      <div className="stat-grid stat-grid-4" style={{ marginBottom: 16 }}>
        <div className="stat-card">
          <div className="stat-label">Bitcoin price</div>
          <div className="stat-value" data-testid="model-spot">{spot.usable && spot.usd != null ? fmtUsd(spot.usd) : "—"}</div>
          <div className="stat-sub">
            {spot.usable && spot.age_ms != null
              ? `Fetched ${ageMinutes(spot.age_ms)} min ago`
              : `No price in the last ${model.model.spot_max_age_minutes} minutes`}
          </div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Fair value</div>
          <div className="stat-value" data-testid="model-fair-value">{fmtUsd(today.fair_value_usd)}</div>
          <div className="stat-sub">Power-law model, {today.date_utc} (UTC)</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Price vs fair value</div>
          <div className="stat-value" data-testid="model-ratio">{ratio != null ? pctOfFairValue(ratio) : "—"}</div>
          <div className="stat-sub">of fair value</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">This buy</div>
          <div className="stat-value" data-testid="model-next-buy">{thisBuy.value}</div>
          <div className="stat-sub" data-testid="model-next-buy-sub">{thisBuy.sub}</div>
        </div>
      </div>

      {ratio != null && mult != null && (
        <p data-testid="model-sentence" style={{ marginTop: 0, marginBottom: 16 }}>
          Bitcoin is at {pctOfFairValue(ratio)} of fair value.{" "}
          {isMembershipInactive(status?.entitlement)
            ? waitsForMembership(status?.entitlement)
              ? "Auto-Buy waits until the membership is confirmed."
              : "Auto-Buy is paused while the membership is inactive."
            : mult === 0
            ? "At this tier Auto-Buy buys nothing."
            : today.next_buy_usd != null && !noKeyFor
              ? `Each buy is ${fmtMultiplier(mult)} your base amount: ${fmtUsd(today.next_buy_usd)}.`
              : `Each buy is ${fmtMultiplier(mult)} your base amount.`}
        </p>
      )}

      {top !== null && top > 0 && (
        <div className="alert warning" data-testid="largest-tier-warning" style={{ marginBottom: 16 }}>
          <span className="alert-icon"><Icon name="warn" /></span>
          <div className="alert-body">
            <div className="alert-type">Plan for long stretches at {fmtMultiplier(top)}</div>
            <div className="alert-msg">
              Bitcoin can stay {topTier?.below != null ? `below ${boundPct(topTier.below)} of` : "far below"} fair value
              for many months, and every buy in that time is {fmtMultiplier(top)} your base amount. Keep up to{" "}
              {fmtMultiplier(top)} your base amount{base != null ? ` (${fmtUsd(base * top)})` : ""} available on your
              exchange for each buy.
            </div>
          </div>
        </div>
      )}

      <CapWarningNotice warning={status?.config?.cap_warning} />

      <div className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-header">Buy tiers</div>
        <div className="panel-body">
          <TierTable tiers={tiers} thresholds={today.thresholds} ratio={ratio} top={top} />
          <div className="text-dim" style={{ fontSize: "0.875rem", marginTop: 8 }}>
            Prices are today's ({today.date_utc}, UTC). Fair value rises a little every day, so these prices move
            with it; the multipliers don't change.
          </div>
        </div>
      </div>
    </div>
  );
}

function TierTable({
  tiers, thresholds, ratio, top,
}: {
  tiers: AutoBuyTier[];
  thresholds: AutoBuyModel["today"]["thresholds"];
  ratio: number | null;
  top: number | null;
}) {
  const narrow = useMediaQuery(NARROW_QUERY);
  if (narrow) {
    return (
      <ul data-testid="tier-list" style={{ listStyle: "none", margin: 0, padding: 0 }}>
        {tiers.map((t) => {
          const current = ratio != null && inTier(t, ratio);
          return (
            <li
              key={t.from}
              aria-current={current ? "true" : undefined}
              style={{ padding: "8px 0", borderBottom: "1px solid var(--border)", fontWeight: current ? 600 : 400, fontFamily: "var(--mono)" }}
            >
              {tierRowLabel(t, thresholds)}
              {current && <span className="badge badge-blue" style={{ marginLeft: 8 }}>TODAY</span>}
            </li>
          );
        })}
      </ul>
    );
  }
  return (
    <table className="data-table" data-testid="tier-table" style={{ width: "100%" }}>
      <thead>
        <tr>
          <th>Bitcoin price vs fair value</th>
          <th>Today's price</th>
          <th style={{ textAlign: "right" }}>Buy</th>
        </tr>
      </thead>
      <tbody>
        {tiers.map((t) => {
          const current = ratio != null && inTier(t, ratio);
          const width = top ? `${(t.multiplier / top) * 100}%` : "0%";
          return (
            <tr key={t.from} aria-current={current ? "true" : undefined} style={{ fontWeight: current ? 600 : 400 }}>
              <td>
                {tierRangeLabel(t)}
                {current && <span className="badge badge-blue" style={{ marginLeft: 8 }}>TODAY</span>}
              </td>
              <td style={{ fontFamily: "var(--mono)" }}>{tierPriceLabel(t, thresholds)}</td>
              <td style={{ textAlign: "right" }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 8 }}>
                  <div aria-hidden="true" style={{ width: 80, height: 6, background: "var(--bg-3)", borderRadius: 3 }}>
                    <div style={{ width, height: "100%", background: "var(--amber)", borderRadius: 3 }} />
                  </div>
                  <span style={{ fontFamily: "var(--mono)", minWidth: 48 }}>{fmtMultiplier(t.multiplier)}</span>
                </div>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
