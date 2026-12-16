// guards: trust, protocol
// Daybreak member screen, rendered — spec §3.4.3 (bitcorn-research,
// specs/2026-09-21-bitcorn-daybreak-spec.md):
//   the request — GET /api/daybreak/edition with no query string; the proxy
//                 matches the URL exactly
//   test 41     — section text renders as text: no element is created from
//                 section content (no HTML injection)
//
// Fetch is stubbed, not the API client, so the REAL client builds the request.
// Band tables here are TEST FIXTURES, not Kevin's labels.
//
// Harness: react-dom/client createRoot inside act(), no Testing Library.

import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import Daybreak from "./Daybreak";

type Band = { lower: number | null; upper: number | null; label: string };

const ORIGINAL: Band[] = [
  { lower: null, upper: -1, label: "Fixture A" },
  { lower: -1, upper: -0.25, label: "Fixture B" },
  { lower: -0.25, upper: 0.25, label: "Fixture C" },
  { lower: 0.25, upper: 1, label: "Fixture D" },
  { lower: 1, upper: null, label: "Fixture E" },
];

const CLOSES = {
  corn: { date: "2026-09-28", close: 4.1025, fetchedAt: "2026-09-28T23:10:00.000Z" },
  btc: { date: "2026-09-28", close: 63120.5, fetchedAt: "2026-09-28T23:10:01.000Z" },
};

function zWith(value: number, bands: unknown) {
  return { status: "available", value, ...CLOSES, bands };
}

const Z_ORIGINAL = zWith(-0.42, { status: "available", table: ORIGINAL, index: 1 });

function edition(opts: { state?: string; date?: string; z?: unknown; sections?: Record<string, unknown> } = {}) {
  const sections = opts.sections ?? {
    lead: "Corn opened flat.\n\nBitcoin held its range.",
    kevinsRead: "Kevin's paragraph.",
    insideAgriculture: "An agriculture note.",
    worthReading: { title: "A worthwhile read", note: "Why it matters.", link: "https://example.com/read" },
    closer: "See you tomorrow.",
  };
  return {
    state: opts.state ?? "current",
    dueDate: "2026-09-29",
    edition: { date: opts.date ?? "2026-09-29", content: { ...sections, workerOwned: { z: opts.z ?? Z_ORIGINAL } } },
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let host: HTMLDivElement | null = null;
let root: Root | null = null;
let fetchMock: ReturnType<typeof vi.fn>;

async function renderWith(respond: () => Promise<Response> | Response) {
  fetchMock = vi.fn(async () => respond());
  vi.stubGlobal("fetch", fetchMock);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(React.createElement(Daybreak));
  });
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
  return host;
}

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  host = null;
  root = null;
  vi.unstubAllGlobals();
});

const q = (el: Element, id: string) => el.querySelector(`[data-testid="${id}"]`);
const text = (el: Element | null) => el?.textContent ?? "";

// ─── The request ───────────────────────────────────────────────────────────

describe("the request", () => {
  it("calls GET /api/daybreak/edition with no query string — the proxy matches the URL exactly", async () => {
    await renderWith(() => json(edition()));
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url.endsWith("/api/daybreak/edition")).toBe(true);
    expect(url).not.toContain("?");
  });
});

// ─── Test 41 ───────────────────────────────────────────────────────────────

describe("test 41: sections render as text, never as HTML", () => {
  const HOSTILE = {
    lead: "First <b>x</b> paragraph.\n\nSecond <img src=x onerror=alert(1)> paragraph.",
    closer: "<script>window.__pwned = true</script>",
  };

  it("permitting: markup characters render literally, and a blank line splits paragraphs", async () => {
    const el = await renderWith(() => json(edition({ sections: HOSTILE })));
    const lead = q(el, "daybreak-section-lead")!;
    expect(lead).not.toBeNull();
    const ps = lead.querySelectorAll("p");
    expect(ps.length).toBe(2);
    expect(ps[0].textContent).toBe("First <b>x</b> paragraph.");
    expect(text(q(el, "daybreak-section-closer"))).toContain("<script>window.__pwned = true</script>");
  });

  it("forbidding: no element is created from section content", async () => {
    const el = await renderWith(() => json(edition({ sections: HOSTILE })));
    const lead = q(el, "daybreak-section-lead")!;
    expect(lead.querySelector("b")).toBeNull();
    expect(lead.querySelector("img")).toBeNull();
    expect(el.querySelector("script")).toBeNull();
    expect((window as any).__pwned).toBeUndefined();
  });
});
