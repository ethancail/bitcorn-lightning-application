import { useState, useEffect } from "react";
import PowerLawChart from "../components/PowerLawChart";
import MovingAveragesChart from "../components/MovingAveragesChart";
import CornBitcoinChart from "../components/CornBitcoinChart";
import CornMovingAveragesChart from "../components/CornMovingAveragesChart";
import PriceTickerStrip from "../components/CommodityPricesPanel";
import { api, type AutoBuyModel } from "../api/client";
import { powerLawSeries } from "../components/powerLawLines";

// ─── Types ───────────────────────────────────────────────────────────────

type Period = "1Y" | "5Y" | "All" | "2042";
type MAPeriod = "1M" | "1Y" | "5Y" | "10Y";
type CBPeriod = "1M" | "1Y" | "5Y" | "10Y";
type CMAPeriod = "1M" | "1Y" | "5Y" | "10Y";

type CoinbaseSpotResponse = {
  data: { amount: string };
};

// ─── Constants ───────────────────────────────────────────────────────────

const PERIODS: Period[] = ["1Y", "5Y", "All", "2042"];
const MA_PERIODS: MAPeriod[] = ["1M", "1Y", "5Y", "10Y"];
const CB_PERIODS: CBPeriod[] = ["1M", "1Y", "5Y", "10Y"];
const CMA_PERIODS: CMAPeriod[] = ["1M", "1Y", "5Y", "10Y"];

const COINBASE_SPOT = "https://api.coinbase.com/v2/prices/BTC-USD/spot";
const COINBASE_HISTORIC = "https://api.coinbase.com/v2/prices/BTC-USD/historic?period=year";

type CoinbaseHistoricResponse = {
  data: {
    prices: Array<{ price: string; time: string }>;
  };
};

// Coinbase's v2 historic endpoint downsamples the response (~305 entries
// across 365 days, with roughly 14 missing dates per 90-day window). Without
// gap-fill, the chart's fallback to `currentPrice` for missing dates produces
// a visible sawtooth past the power-law-data.json cutoff. Linearly interpolate
// between adjacent known prices to smooth the line.
//
// Boundary: only fills *between* known dates. Dates after the last known
// entry fall through to `currentPrice` in the chart components' existing
// fill chain, which is correct (don't fabricate prices past real data).
function fillDateGaps(sparse: Map<string, number>): Map<string, number> {
  if (sparse.size < 2) return sparse;
  const dates = [...sparse.keys()].sort();
  const filled = new Map(sparse);
  const dayMs = 86_400_000;

  for (let i = 0; i < dates.length - 1; i++) {
    const startDate = dates[i];
    const endDate = dates[i + 1];
    const startPrice = sparse.get(startDate)!;
    const endPrice = sparse.get(endDate)!;

    const startTs = new Date(`${startDate}T00:00:00Z`).getTime();
    const endTs = new Date(`${endDate}T00:00:00Z`).getTime();
    const gapDays = Math.round((endTs - startTs) / dayMs);
    if (gapDays <= 1) continue;

    for (let d = 1; d < gapDays; d++) {
      const ts = startTs + d * dayMs;
      const dateStr = new Date(ts).toISOString().slice(0, 10);
      const interpolated = startPrice + (endPrice - startPrice) * (d / gapDays);
      filled.set(dateStr, interpolated);
    }
  }

  return filled;
}

// ─── Component ───────────────────────────────────────────────────────────

export default function Charts() {
  const [period, setPeriod] = useState<Period>("All");
  const [maPeriod, setMaPeriod] = useState<MAPeriod>("1Y");
  const [cbPeriod, setCbPeriod] = useState<CBPeriod>("5Y");
  const [cmaPeriod, setCmaPeriod] = useState<CMAPeriod>("5Y");
  const [currentPrice, setCurrentPrice] = useState(0);
  const [historicPrices, setHistoricPrices] = useState<Map<string, number>>(new Map());
  const [loading, setLoading] = useState(true);
  // powerlaw-dca R23: the trend and tier lines come from the served model.
  // "failed" draws the price history alone and says so.
  const [model, setModel] = useState<AutoBuyModel | null>(null);
  const [modelState, setModelState] = useState<"loading" | "ok" | "failed">("loading");

  useEffect(() => {
    let cancelled = false;
    api.getAutoBuyModel()
      .then((m) => { if (!cancelled) { setModel(m); setModelState("ok"); } })
      .catch(() => { if (!cancelled) setModelState("failed"); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    const spotFetch = fetch(COINBASE_SPOT)
      .then((r) => r.json())
      .then((json: CoinbaseSpotResponse) => {
        setCurrentPrice(parseFloat(json.data.amount));
      })
      .catch(() => {});

    const historicFetch = fetch(COINBASE_HISTORIC)
      .then((r) => r.json())
      .then((json: CoinbaseHistoricResponse) => {
        const map = new Map<string, number>();
        for (const p of json.data.prices) {
          const date = new Date(parseInt(p.time, 10) * 1000).toISOString().slice(0, 10);
          const price = parseFloat(p.price);
          if (!isNaN(price) && price > 0) map.set(date, price);
        }
        setHistoricPrices(fillDateGaps(map));
      })
      .catch(() => {});

    Promise.all([spotFetch, historicFetch]).finally(() => setLoading(false));
  }, []);

  return (
    <div>
      <div style={{ marginBottom: 24 }}>
        <h1 style={{ marginBottom: 4 }}>Charts</h1>
        <p className="text-dim" style={{ fontSize: "0.875rem" }}>
          Bitcoin price analysis and power law trend
        </p>
      </div>

      <div className="panel fade-in" style={{ marginBottom: 16 }}>
        <div className="panel-header">
          <span className="panel-title">
            <span className="icon">⟠</span>Bitcoin Price &amp; Fair Value (Power Law)
          </span>
          <div style={{ display: "flex", gap: 4 }}>
            {PERIODS.map((p) => (
              <button
                key={p}
                className={`btn btn-sm ${p === period ? "btn-primary" : "btn-outline"}`}
                onClick={() => setPeriod(p)}
              >
                {p}
              </button>
            ))}
          </div>
        </div>
        <div className="panel-body">
          {loading ? (
            <div
              className="power-law-chart-container"
              style={{ display: "flex", alignItems: "center", justifyContent: "center" }}
            >
              <div
                style={{
                  fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--mono").trim() || "sans-serif",
                  color: "var(--text-3)",
                  fontSize: "0.8125rem",
                  letterSpacing: "0.06em",
                }}
              >
                LOADING…
              </div>
            </div>
          ) : (
            <div className="power-law-chart-container">
              <PowerLawChart period={period} currentPrice={currentPrice} historicPrices={historicPrices} model={model} />
            </div>
          )}

          {/* ⚠ R25: DRAFT copy for Ethan's review. */}
          {modelState === "failed" && (
            <div className="text-dim" data-testid="power-law-unavailable" style={{ fontSize: "0.8125rem", marginTop: 8 }}>
              The power-law trend and tier lines aren't shown: this node couldn't load the model. The price history is
              unaffected.
            </div>
          )}

          {/* Legend */}
          <div
            data-testid="power-law-legend"
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: "12px 20px",
              marginTop: 16,
              fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--mono").trim() || "sans-serif",
              fontSize: "0.6875rem",
            }}
          >
            {[
              { color: "var(--chart-amber)", label: "BTC Price", solid: true },
              ...powerLawSeries(model).map((s) => ({ color: s.color, label: s.label, solid: !s.dashed })),
            ].map((item) => (
              <div key={item.label} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <div
                  style={{
                    width: 16,
                    height: 2,
                    background: item.color,
                    borderRadius: 1,
                    ...(item.solid
                      ? {}
                      : {
                          background: `repeating-linear-gradient(90deg, ${item.color} 0px, ${item.color} 4px, transparent 4px, transparent 6px)`,
                        }),
                  }}
                />
                <span style={{ color: "var(--text-2)" }}>{item.label}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      <PriceTickerStrip btcPrice={currentPrice || undefined} btcLoading={loading} />

      <div className="panel fade-in" style={{ marginTop: 16 }}>
        <div className="panel-header">
          <span className="panel-title">
            <span className="icon">⟠</span>BTC Moving Averages
          </span>
          <div style={{ display: "flex", gap: 4 }}>
            {MA_PERIODS.map((p) => (
              <button
                key={p}
                className={`btn btn-sm ${p === maPeriod ? "btn-primary" : "btn-outline"}`}
                onClick={() => setMaPeriod(p)}
              >
                {p}
              </button>
            ))}
          </div>
        </div>
        <div className="panel-body">
          {loading ? (
            <div
              className="power-law-chart-container"
              style={{ display: "flex", alignItems: "center", justifyContent: "center" }}
            >
              <div
                style={{
                  fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--mono").trim() || "sans-serif",
                  color: "var(--text-3)",
                  fontSize: "0.8125rem",
                  letterSpacing: "0.06em",
                }}
              >
                LOADING…
              </div>
            </div>
          ) : (
            <div className="power-law-chart-container">
              <MovingAveragesChart period={maPeriod} currentPrice={currentPrice} historicPrices={historicPrices} />
            </div>
          )}

          {/* Legend */}
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: "12px 20px",
              marginTop: 16,
              fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--mono").trim() || "sans-serif",
              fontSize: "0.6875rem",
            }}
          >
            {[
              { color: "var(--chart-amber)", label: "BTC Price" },
              { color: "var(--chart-cyan)", label: "50-day MA" },
              { color: "var(--chart-violet)", label: "100-day MA" },
              { color: "var(--chart-green)", label: "200-day MA" },
            ].map((item) => (
              <div key={item.label} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <div
                  style={{
                    width: 16,
                    height: 2,
                    background: item.color,
                    borderRadius: 1,
                  }}
                />
                <span style={{ color: "var(--text-2)" }}>{item.label}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="panel fade-in" style={{ marginTop: 16 }}>
        <div className="panel-header">
          <span className="panel-title">
            <span className="icon">🌽</span>Corn-Bitcoin Price (Bushels/Bitcoin)
          </span>
          <div style={{ display: "flex", gap: 4 }}>
            {CB_PERIODS.map((p) => (
              <button
                key={p}
                className={`btn btn-sm ${p === cbPeriod ? "btn-primary" : "btn-outline"}`}
                onClick={() => setCbPeriod(p)}
              >
                {p}
              </button>
            ))}
          </div>
        </div>
        <div className="panel-body">
          <div className="power-law-chart-container">
            <CornBitcoinChart period={cbPeriod} currentPrice={currentPrice} historicPrices={historicPrices} />
          </div>

          {/* Legend */}
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: "12px 20px",
              marginTop: 16,
              fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--mono").trim() || "sans-serif",
              fontSize: "0.6875rem",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <div
                style={{
                  width: 16,
                  height: 2,
                  background: "var(--chart-amber)",
                  borderRadius: 1,
                }}
              />
              <span style={{ color: "var(--text-2)" }}>Bushels of corn per 1 BTC</span>
            </div>
          </div>
        </div>
      </div>

      <div className="panel fade-in" style={{ marginTop: 16 }}>
        <div className="panel-header">
          <span className="panel-title">
            <span className="icon">🌽</span>Corn Price Moving Averages
          </span>
          <div style={{ display: "flex", gap: 4 }}>
            {CMA_PERIODS.map((p) => (
              <button
                key={p}
                className={`btn btn-sm ${p === cmaPeriod ? "btn-primary" : "btn-outline"}`}
                onClick={() => setCmaPeriod(p)}
              >
                {p}
              </button>
            ))}
          </div>
        </div>
        <div className="panel-body">
          <div className="power-law-chart-container">
            <CornMovingAveragesChart period={cmaPeriod} />
          </div>

          {/* Legend */}
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: "12px 20px",
              marginTop: 16,
              fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--mono").trim() || "sans-serif",
              fontSize: "0.6875rem",
            }}
          >
            {[
              { color: "var(--chart-green)", label: "Corn Price" },
              { color: "var(--chart-cyan)", label: "50-day MA" },
              { color: "var(--chart-violet)", label: "100-day MA" },
              { color: "var(--chart-amber)", label: "200-day MA" },
            ].map((item) => (
              <div key={item.label} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <div
                  style={{
                    width: 16,
                    height: 2,
                    background: item.color,
                    borderRadius: 1,
                  }}
                />
                <span style={{ color: "var(--text-2)" }}>{item.label}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
