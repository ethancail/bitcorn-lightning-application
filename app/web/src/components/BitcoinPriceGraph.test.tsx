// guards: logic
// catches: the price tile showing a price of Coinbase's own while the node has none, or another one than the node's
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
