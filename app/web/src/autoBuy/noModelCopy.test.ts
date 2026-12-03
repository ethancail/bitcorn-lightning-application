// guards: integrity
// powerlaw-dca S4, FORBIDDING: the web bundle holds no copy of the model. A
// and B, the tier table and the thresholds are served by GET /api/autobuy/model;
// a copy here would drift from the API's the first 1 January the model is
// refitted. A source scan of app/web/src, tests excluded.
//
// A and B are read from the API's own module, so this follows a refit rather
// than pinning today's digits. Each pattern carries anti-vacuity.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");
const API_POWER_LAW = join(__dirname, "../../../api/src/autoBuy/powerLaw.ts");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    if (!/\.(ts|tsx)$/.test(name) || /\.test\.(ts|tsx)$/.test(name)) return [];
    return [full];
  });
}

const FILES = sourceFiles(SRC);
const rel = (f: string) => relative(SRC, f).split("\\").join("/");

const api = readFileSync(API_POWER_LAW, "utf8");
const A = api.match(/export const POWER_LAW_A = ([\d.]+);/)?.[1];
const B = api.match(/export const POWER_LAW_B = ([\d.]+);/)?.[1];

// A tier row as a literal: `from: <number>, below: …` (the API's shape).
const TIER_ROW = /(?<![.\w])from\s*:\s*\d[\d.]*\s*,\s*below\s*:/;

describe("S4: the web bundle holds no copy of the model", () => {
  it("anti-vacuity: A and B were read from the API, and the walk reaches the model display", () => {
    expect(A, "POWER_LAW_A not found in the API's powerLaw.ts").toMatch(/^\d+\.\d+$/);
    expect(B, "POWER_LAW_B not found in the API's powerLaw.ts").toMatch(/^\d+\.\d+$/);
    const names = FILES.map(rel);
    expect(names).toContain("components/autoBuy/ValuationTab.tsx");
    expect(names).toContain("autoBuy/modelView.ts");
    expect(names).toContain("components/PowerLawChart.tsx");
  });

  it("anti-vacuity: the tier pattern matches a tier table and not a property read", () => {
    expect(TIER_ROW.test(`{ from: 0.5, below: 0.7, multiplier: 2 }`)).toBe(true);
    expect(TIER_ROW.test(`{from:0,below:null}`)).toBe(true);
    expect(TIER_ROW.test(`if (t.from <= 0 && t.below !== null)`)).toBe(false);
  });

  it("no source file carries A or B", () => {
    const hits = FILES.filter((f) => {
      const s = readFileSync(f, "utf8");
      return s.includes(A!) || s.includes(B!);
    }).map(rel);
    expect(hits).toEqual([]);
  });

  it("power-law-data.json carries dates and prices only — no trend, no bands (R23)", () => {
    const rows = JSON.parse(readFileSync(join(SRC, "data/power-law-data.json"), "utf8")) as Array<Record<string, unknown>>;
    expect(rows.length).toBeGreaterThan(1000); // anti-vacuity: the real file
    const keys = new Set(rows.flatMap((r) => Object.keys(r)));
    expect([...keys].sort()).toEqual(["btc", "date"]);
  });

  it("no source file carries a tier table", () => {
    const hits = FILES.flatMap((f) =>
      readFileSync(f, "utf8")
        .split("\n")
        .map((line, i) => [line, i] as const)
        .filter(([line]) => TIER_ROW.test(line))
        .map(([line, i]) => `${rel(f)}:${i + 1}: ${line.trim()}`),
    );
    expect(hits).toEqual([]);
  });
});
