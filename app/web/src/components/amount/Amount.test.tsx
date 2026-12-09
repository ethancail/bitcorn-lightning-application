// guards: money, consent-text
// The amount every money screen shows (member-first-run-ui slice 1, ruled
// 2026-11-13): the dollar figure and the sats, which are ALWAYS shown. With no
// exchange rate, sats alone, never a dollar figure from a rate that isn't
// usable. Formats are amountDescriptor.ts's (amount component spec §1 items 3,
// 4, 8).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import React from "react";
import type { ExchangeRate } from "../../api/client";
import { Amount, type AmountSize } from "./Amount";

const rate = (usd: number | null, state: ExchangeRate["state"] = "fresh"): ExchangeRate =>
  ({ usd, source: "coinbase", fetched_at: Date.now(), age_ms: 0, state });

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

async function show(sats: number | null, r: ExchangeRate | null | undefined, size?: AmountSize) {
  await act(async () => { root.render(React.createElement(Amount, { sats, rate: r, size })); });
}

const amount = () => host.querySelector(".amount") as HTMLElement;
/** The component's lines, top to bottom, as [what each holds, its text]. */
const lines = () => [...amount().children].map((c) => [(c as HTMLElement).dataset.line, c.textContent]);

describe("the sats are always there", () => {
  it("the sats are always shown: with no rate, and while the rate loads, they are the figure", async () => {
    for (const r of [rate(null, "none"), rate(76_848.88, "none"), rate(null, "fresh"), null, undefined]) {
      await show(49_619, r);
      expect(amount().querySelector('[data-line="sats"]')?.textContent).toBe("49,619 sats");
    }
  });
});

describe("no exchange rate: the amount is sats only", () => {
  for (const [name, r] of [
    ["state none", rate(null, "none")],
    ["state none, a usd left over", rate(76_848.88, "none")],
    ["no usd", rate(null, "fresh")],
    ["unread (null)", null],
    ["loading (undefined)", undefined],
  ] as const) {
    it(`${name}: sats alone`, async () => {
      await show(49_619, r as ExchangeRate | null | undefined, "hero");
      expect(lines()).toEqual([["sats", "49,619 sats"]]);
      expect(host.textContent).toBe("49,619 sats");
    });
  }
});

describe("number formatting", () => {
  const usdOf = async (sats: number, usd: number) => {
    await show(sats, rate(usd));
    return amount().querySelector('[data-line="usd"]')!.textContent;
  };
  it("cents always: 49,619 sats at $76,848.88 is $38.13", async () => {
    expect(await usdOf(49_619, 76_848.88)).toBe("$38.13");
  });
  it("thousands separators, no compact form: $1,234,567.89", async () => {
    expect(await usdOf(1_234_567_890, 100_000)).toBe("$1,234,567.89");
  });
  it("half-up to the cent: 10,000 sats at $150 is $0.015 → $0.02", async () => {
    expect(await usdOf(10_000, 150)).toBe("$0.02");
  });
  it("non-zero under a cent: '< $0.01'", async () => {
    expect(await usdOf(1, 73_700)).toBe("< $0.01");
  });
  it("zero: '$0.00' over '0 sats'", async () => {
    await show(0, rate(73_700));
    expect(lines()).toEqual([["usd", "$0.00"], ["sats", "0 sats"]]);
  });
  it("sats: comma separators and a lowercase unit; singular '1 sat'", async () => {
    await show(49_619, rate(73_700));
    expect(amount().querySelector('[data-line="sats"]')!.textContent).toBe("49,619 sats");
    await show(1, rate(73_700));
    expect(amount().querySelector('[data-line="sats"]')!.textContent).toBe("1 sat");
  });
});

describe("edges", () => {
  it("unknown (null): '—'", async () => {
    await show(null, rate(73_700));
    expect(lines()).toEqual([["unknown", "—"]]);
  });
  it("a negative renders '—' and warns in development (R30(2))", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await show(-5, rate(73_700));
    expect(lines()).toEqual([["unknown", "—"]]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
