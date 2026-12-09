// guards: trust
// Font guard (UI redesign PR 4, SH5): the app loads nothing from Google —
// index.html names neither Google font host, and no stylesheet @imports a
// remote URL. A request to a third-party font host would hand every member's
// IP address to it.
//
// app-test-cull W1 (2026-12-09): the face-name scan (Z4), the woff2 sha256 pins
// and the licence files (Z5/Z6) were cut.

import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const SRC = __dirname;
const WEB = resolve(SRC, "..");
const read = (p: string) => readFileSync(p, "utf8");

function walk(dir: string, keep: (name: string) => boolean): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p, keep));
    else if (keep(name)) out.push(p);
  }
  return out;
}

// ── 1. nothing from Google ──────────────────────────────────────────────────

const GOOGLE = /fonts\.(googleapis|gstatic)\.com/;
const REMOTE_IMPORT = /@import\s+(url\()?\s*["']?(https?:)?\/\//;

describe("SH5/Z4: the app loads nothing from Google", () => {
  it("anti-vacuity: the checks see develop's Google link and a remote @import", () => {
    const old = '<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&display=swap" rel="stylesheet" />';
    expect(GOOGLE.test(old)).toBe(true);
    expect(GOOGLE.test('<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />')).toBe(true);
    expect(REMOTE_IMPORT.test('@import url("https://fonts.googleapis.com/css2?family=Inter");')).toBe(true);
    expect(REMOTE_IMPORT.test('@import "./local.css";')).toBe(false);
  });

  it("index.html names neither Google font host", () => {
    expect(read(join(WEB, "index.html"))).not.toMatch(GOOGLE);
  });

  it("no stylesheet @imports a remote URL, and none names a Google host", () => {
    const offenders = walk(SRC, (n) => n.endsWith(".css"))
      .filter((f) => REMOTE_IMPORT.test(read(f)) || GOOGLE.test(read(f)))
      .map((f) => relative(SRC, f));
    expect(offenders).toEqual([]);
  });
});
