// guards: trust, protocol, integrity
// Pure view logic for the Daybreak member screen — spec §3.4.3 (bitcorn-
// research, specs/2026-09-21-bitcorn-daybreak-spec.md): test 42 at the function
// level (only an https: URL becomes a link), and the parser of the Worker's
// read: unrecognised shapes refused, and the Worker's stored Z carried through
// unchanged (integrity, by the test-cull ruling on Daybreak Z; how the page
// displays Z is not tested).
//
// The band table here is a TEST FIXTURE.

import { describe, expect, it } from "vitest";
import { httpsHref, parseDaybreakRead, type Band } from "./daybreakView";

const ORIGINAL: Band[] = [
  { lower: null, upper: -1, label: "Fixture A" },
  { lower: -1, upper: -0.25, label: "Fixture B" },
  { lower: -0.25, upper: 0.25, label: "Fixture C" },
  { lower: 0.25, upper: 1, label: "Fixture D" },
  { lower: 1, upper: null, label: "Fixture E" },
];

// ─── Test 42: https only ───────────────────────────────────────────────────

describe("test 42 (function level): a link is a link only if its scheme is https", () => {
  it("permitting: an https: URL is returned", () => {
    expect(httpsHref("https://example.com/read?x=1")).toBe("https://example.com/read?x=1");
  });

  for (const bad of ["http://example.com", "javascript:alert(1)", "data:text/html,<b>x</b>", "/relative/path", "example.com", "", "ftp://example.com"]) {
    it(`forbidding: ${JSON.stringify(bad)} is not a link`, () => {
      expect(httpsHref(bad)).toBeUndefined();
    });
  }

  it("forbidding: a non-string is not a link", () => {
    expect(httpsHref(42)).toBeUndefined();
    expect(httpsHref({ href: "https://example.com" })).toBeUndefined();
  });
});

// ─── The response parser ───────────────────────────────────────────────────

describe("parseDaybreakRead", () => {
  const edition = (z: unknown, extra: Record<string, unknown> = {}) => ({
    state: "current",
    dueDate: "2026-09-29",
    edition: { date: "2026-09-29", content: { lead: "Lead text", ...extra, workerOwned: { z } } },
  });
  const zAvail = {
    status: "available",
    value: -0.42,
    corn: { date: "2026-09-28", close: 4.1, fetchedAt: "x" },
    btc: { date: "2026-09-28", close: 60000, fetchedAt: "x" },
    bands: { status: "available", table: ORIGINAL, index: 1 },
  };

  it("permitting: a current edition with stamped bands", () => {
    const r = parseDaybreakRead(edition(zAvail));
    expect(r).toMatchObject({ state: "current", date: "2026-09-29", z: { status: "available", value: -0.42, bands: { status: "available", index: 1 } } });
  });

  it("the no-edition state", () => {
    expect(parseDaybreakRead({ state: "unavailable" })).toEqual({ state: "unavailable" });
  });

  it("forbidding: a shape it does not recognise is null — never a guessed edition", () => {
    for (const bad of [null, "text", { state: "bogus" }, { state: "current" }, { state: "current", edition: { date: 5, content: {} } }]) {
      expect(parseDaybreakRead(bad)).toBeNull();
    }
  });

  it("unknown section keys are ignored; non-string sections are not rendered", () => {
    const r = parseDaybreakRead(edition(zAvail, { mystery: "should not appear", kevinsRead: { paragraphs: ["x"] } }));
    expect(r && "sections" in r ? r.sections : null).toEqual({ lead: ["Lead text"] });
  });

  it("stamped bands that are not a usable table are treated as unavailable, never guessed", () => {
    const r = parseDaybreakRead(edition({ ...zAvail, bands: { status: "available", table: "nope", index: 0 } }));
    expect(r && "z" in r && r.z.status === "available" ? r.z.bands.status : null).toBe("unavailable");
  });
});
