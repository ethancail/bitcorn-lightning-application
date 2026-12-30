import { useMemo } from "react";
import {
  ComposedChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  CartesianGrid,
} from "recharts";
import { parseISO } from "date-fns";
import ChartTooltip, { chartDay } from "./ChartTooltip";
import powerLawData from "../data/power-law-data.json";
import { btcPriceOn, type BtcDay } from "./btcPriceOn";
import ChartMessage, { NO_BTC_PRICE } from "./ChartMessage";
import type { AutoBuyModel } from "../api/client";
import { powerLawLabel, powerLawSeries, powerLawValues } from "./powerLawLines";
import { fmtUsdWhole } from "../autoBuy/modelView";
import { remPx } from "./priceChartFormat";

// ─── Types ───────────────────────────────────────────────────────────────

type Period = "1Y" | "5Y" | "All" | "2042";

// powerlaw-dca R23: the data file carries dates and prices only. The trend
// and tier lines are computed per date from the served model.
type ChartPoint = BtcDay & {
  ts: number;
  /** The power-law lines, keyed "trend" / "fv_<percent>". */
  [line: string]: number | string | null;
};

interface PowerLawChartProps {
  period: Period;
  currentPrice: number;
  historicPrices: Map<string, number>;
  /** GET /api/autobuy/model; null draws the price history alone. */
  model: AutoBuyModel | null;
}

// ─── Constants ───────────────────────────────────────────────────────────

const BTC_COLOR = "var(--chart-amber)";

/** A series' tooltip name: the price, or a power-law line's label. */
function seriesName(key: string): string {
  return key === "btc" ? "BTC Price" : powerLawLabel(key) ?? key;
}

const BORDER = "var(--border)";
const TEXT_3 = "var(--text-3)";
const getMono = () => getComputedStyle(document.documentElement).getPropertyValue("--mono").trim() || "sans-serif";

// ─── Helpers ─────────────────────────────────────────────────────────────

function formatPrice(n: number): string {
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(0)}k`;
  return `$${n.toFixed(0)}`;
}

function formatUsd(n: number): string {
  return n.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function getDateRange(period: Period): { start: string; end: string } {
  const today = new Date();
  const todayStr = today.toISOString().slice(0, 10);
  switch (period) {
    case "1Y": {
      const start = new Date(today);
      start.setFullYear(start.getFullYear() - 1);
      return { start: start.toISOString().slice(0, 10), end: todayStr };
    }
    case "5Y": {
      const start = new Date(today);
      start.setFullYear(start.getFullYear() - 5);
      return { start: start.toISOString().slice(0, 10), end: todayStr };
    }
    case "All":
      return { start: "2015-01-01", end: todayStr };
    case "2042":
      return { start: "2015-01-01", end: "2042-12-31" };
  }
}

function downsample(data: ChartPoint[]): ChartPoint[] {
  const len = data.length;
  if (len <= 365) return data;

  const step = len <= 1825 ? 7 : 30;
  const last90Cutoff = data.length > 90 ? data[data.length - 90].ts : 0;

  const result: ChartPoint[] = [];
  for (let i = 0; i < len; i++) {
    if (i % step === 0 || data[i].ts >= last90Cutoff || i === len - 1) {
      result.push(data[i]);
    }
  }
  return result;
}

// ─── Custom Tooltip ──────────────────────────────────────────────────────

export function PowerLawTooltip({
  active,
  payload,
}: {
  active?: boolean;
  // `payload` is the original datum recharts attaches to each entry; it is
  // provided at runtime and read below, so the annotation has to declare it.
  payload?: Array<{
    dataKey: string;
    value: number | null;
    color: string;
    payload: ChartPoint;
  }>;
}) {
  if (!active || !payload?.length) return null;
  const point = payload[0]?.payload as ChartPoint | undefined;
  if (!point) return null;

  return (
    <ChartTooltip
      date={chartDay(point.date)}
      rows={payload
        .filter((entry) => entry.value != null)
        .map((entry) => ({
          name: seriesName(entry.dataKey),
          // Capture review item 8: a tier line's price in whole dollars.
          value: entry.dataKey.startsWith("fv_") ? fmtUsdWhole(entry.value!) : formatUsd(entry.value!),
          dot: entry.color,
        }))}
    />
  );
}

// ─── Component ───────────────────────────────────────────────────────────

export default function PowerLawChart({ period, currentPrice, historicPrices, model }: PowerLawChartProps) {
  const series = useMemo(() => powerLawSeries(model), [model]);

  const chartData = useMemo(() => {
    const { start, end } = getDateRange(period);
    const todayStr = new Date().toISOString().slice(0, 10);

    const filtered: ChartPoint[] = (powerLawData as BtcDay[])
      .filter((d) => d.date >= start && d.date <= end)
      .map((d) => ({
        ...d,
        ...powerLawValues(d.date, model, series),
        btc: btcPriceOn(d, todayStr, historicPrices, currentPrice),
        ts: parseISO(d.date).getTime(),
      }));

    return downsample(filtered);
  }, [period, currentPrice, historicPrices, model, series]);

  // Compute Y domain from visible data
  const allValues = chartData.flatMap((d) => [d.btc, ...series.map((s) => d[s.key])])
    .filter((v): v is number => typeof v === "number" && v > 0);

  const yMin = Math.max(10, Math.min(...allValues) * 0.5);
  const yMax = Math.max(...allValues) * 2;

  // Generate log-scale ticks
  const logTicks: number[] = [];
  let tick = 10;
  while (tick <= yMax * 10) {
    if (tick >= yMin * 0.5) logTicks.push(tick);
    tick *= 10;
  }

  // X axis ticks — aligned to year or month boundaries
  const xTicks = useMemo(() => {
    if (chartData.length === 0) return [];
    const first = chartData[0].ts;
    const last = chartData[chartData.length - 1].ts;
    const ticks: number[] = [];

    if (period === "1Y") {
      // Monthly ticks — every 2 months
      const d = new Date(first);
      d.setDate(1);
      d.setMonth(d.getMonth() + 1);
      while (d.getTime() <= last) {
        ticks.push(d.getTime());
        d.setMonth(d.getMonth() + 2);
      }
    } else {
      // Yearly ticks
      const startYear = new Date(first).getFullYear();
      const endYear = new Date(last).getFullYear();
      const span = endYear - startYear;
      const step = span <= 6 ? 1 : span <= 15 ? 2 : 5;
      // Start at a clean multiple of step
      const firstTick = Math.ceil(startYear / step) * step;
      for (let y = firstTick; y <= endYear; y += step) {
        const t = new Date(y, 0, 1).getTime();
        if (t >= first && t <= last) ticks.push(t);
      }
    }
    return ticks;
  }, [chartData, period]);

  if (allValues.length < 2) return <ChartMessage text={NO_BTC_PRICE} />;

  return (
    <ResponsiveContainer width="100%" height="100%">
      <ComposedChart data={chartData} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
        <CartesianGrid stroke={BORDER} strokeDasharray="3 3" vertical={false} />
        <XAxis
          dataKey="ts"
          type="number"
          domain={["dataMin", "dataMax"]}
          ticks={xTicks}
          tickFormatter={(ts: number) => {
            const d = new Date(ts);
            if (period === "1Y") {
              return d.toLocaleDateString("en-US", { month: "short", year: "2-digit" });
            }
            return d.getFullYear().toString();
          }}
          axisLine={{ stroke: BORDER }}
          tickLine={false}
          tick={{ fill: TEXT_3, fontFamily: getMono(), fontSize: remPx(0.875) }}
        />
        <YAxis
          scale="log"
          domain={[yMin, yMax]}
          ticks={logTicks}
          tickFormatter={formatPrice}
          axisLine={false}
          tickLine={false}
          tick={{ fill: TEXT_3, fontFamily: getMono(), fontSize: remPx(0.875) }}
          width={remPx(4)}
          allowDataOverflow
        />
        <Tooltip content={<PowerLawTooltip />} />

        {/* The power-law trend (solid) and the tier boundaries (dashed), from
            the served model; none without it. */}
        {series.map((s) => (
          <Line
            key={s.key}
            type="monotone"
            dataKey={s.key}
            stroke={s.color}
            strokeDasharray={s.dashed ? "4 2" : undefined}
            strokeWidth={s.dashed ? 1 : 2}
            dot={false}
            activeDot={false}
            isAnimationActive={false}
          />
        ))}

        {/* Actual BTC price (amber, solid) */}
        <Line
          type="monotone"
          dataKey="btc"
          stroke={BTC_COLOR}
          strokeWidth={2}
          dot={false}
          activeDot={{ r: 3, fill: BTC_COLOR, stroke: "var(--bg)", strokeWidth: 2 }}
          connectNulls={false}
          isAnimationActive={false}
        />
      </ComposedChart>
    </ResponsiveContainer>
  );
}
