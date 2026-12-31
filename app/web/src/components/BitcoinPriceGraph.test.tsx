// guards: logic
// catches: the price tile showing a price of Coinbase's own while the node has none, or another one than the node's;
// and one span's change under another's name, when its answer comes last
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import BitcoinPriceGraph from "./BitcoinPriceGraph";
import type { ExchangeRate } from "../api/client";

const rate = (usd: number | null): ExchangeRate => ({ usd, source: "coinbase", fetched_at: 1, age_ms: 0, state: usd == null ? "none" : "fresh" });

let root: Root;
let box: HTMLDivElement;
beforeEach(() => {
  // Coinbase answers the browser, whatever the node knows.
  vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(String(url).endsWith("/spot")
    ? { data: { amount: "99999.00" } }
    : { data: { prices: [{ time: "1766900000", price: "60000" }, { time: "1766903600", price: "61000" }] } })));
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(() => { act(() => root.unmount()); box.remove(); vi.unstubAllGlobals(); });

it.each([[null, "—"], [64_000, "$64,000.00"]])("the node's price %s shows as %s", async (usd, shown) => {
  await act(async () => { root.render(<BitcoinPriceGraph rate={rate(usd)} />); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  expect(box.querySelector(".price-spot")?.textContent).toBe(shown);
});

it("the answer for a span that is no longer chosen is dropped", async () => {
  const answers: Record<string, (first: string) => void> = {};
  vi.stubGlobal("fetch", vi.fn((url: string) => new Promise<Response>((done) => {
    answers[new URL(url).searchParams.get("period")!] = (first) =>
      done(Response.json({ data: { prices: [{ time: "1766900000", price: first }, { time: "1766903600", price: "61000" }] } }));
  })));
  await act(async () => { root.render(<BitcoinPriceGraph rate={rate(60_000)} />); });
  await act(async () => { [...box.querySelectorAll<HTMLElement>("button, input")].find((b) => (b.textContent || (b as HTMLInputElement).value) === "1y")!.click(); });
  await act(async () => { answers.year("30000"); await new Promise((r) => setTimeout(r, 0)); });
  const change = () => box.querySelector(".price-change")?.textContent;
  expect(change()).toContain("+100.00%");
  await act(async () => { answers.day("59400"); await new Promise((r) => setTimeout(r, 0)); });
  expect(change()).toContain("+100.00%");
});
