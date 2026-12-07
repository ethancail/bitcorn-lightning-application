// The Charts page's power-law lines (powerlaw-dca R23): the trend and one line
// per tier boundary, computed per date from the A and B that
// GET /api/autobuy/model serves. Same formula as the API's powerLaw.ts:
//
//   t          = (UTC calendar date − genesis date) in whole days ÷ days per year
//   fair value = A × t^B
//
// S4: no A, B, boundary or tier here — every number is an argument from the
// served model. power-law-data.json carries only dates and prices.
//
// ⚠ R25: the labels are DRAFT copy for Ethan's review.

import type { AutoBuyModel } from "../api/client";

const DAY_MS = 86_400_000;

/** A `YYYY-MM-DD` date as UTC midnight, in ms. */
function utcDay(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

/** Fair value in US dollars on a `YYYY-MM-DD` (UTC) date, or null before genesis. */
export function fairValueOn(date: string, m: AutoBuyModel["model"]): number | null {
  const days = Math.round((utcDay(date) - utcDay(m.genesis_date)) / DAY_MS);
  if (days <= 0) return null;
  return m.a * Math.pow(days / m.days_per_year, m.b);
}

export type PowerLawSeries = {
  /** The data key: "trend", or "fv_<percent>" for a tier boundary. No dots — recharts reads a dot as a path. */
  key: string;
  label: string;
  color: string;
  /** Multiple of fair value: 1 for the trend. */
  ratio: number;
  dashed: boolean;
};

/** Tier-line colours, highest boundary first. */
const TIER_COLOURS = [
  "var(--chart-red)",
  "var(--chart-orange)",
  "var(--chart-cyan)",
  "var(--chart-blue)",
  "var(--chart-indigo)",
  "var(--chart-violet)",
];

/** A ratio as a whole percent of fair value: 0.5 → 50. */
const pct = (r: number): number => Math.round(r * 100);

/** The label for a power-law data key, or null for a key that is not one. */
export function powerLawLabel(key: string): string | null {
  if (key === "trend") return "Fair value (power law)";
  const m = /^fv_(\d+)$/.exec(key);
  return m ? `${m[1]}% of fair value` : null;
}

/**
 * The lines to draw: the trend, and each tier boundary the served tiers hold,
 * highest first (the order of the legend). Empty without a model.
 */
export function powerLawSeries(model: AutoBuyModel | null): PowerLawSeries[] {
  if (!model) return [];
  const bounds = [...new Set(model.tiers.map((t) => t.from).filter((r) => r > 0))].sort((a, b) => b - a);
  const tierLines = bounds.map((r, i) => {
    const key = `fv_${pct(r)}`;
    return { key, label: powerLawLabel(key)!, color: TIER_COLOURS[i % TIER_COLOURS.length], ratio: r, dashed: true };
  });
  const trend = { key: "trend", label: powerLawLabel("trend")!, color: "var(--chart-green)", ratio: 1, dashed: false };
  // The trend sits between the boundaries above fair value and those below.
  return [...tierLines.filter((s) => s.ratio > 1), trend, ...tierLines.filter((s) => s.ratio < 1)];
}

/** Each line's value on `date`, keyed as `powerLawSeries` keys them. */
export function powerLawValues(date: string, model: AutoBuyModel | null, series: PowerLawSeries[]): Record<string, number | null> {
  if (!model) return {};
  const fv = fairValueOn(date, model.model);
  const out: Record<string, number | null> = {};
  for (const s of series) out[s.key] = fv === null ? null : fv * s.ratio;
  return out;
}
