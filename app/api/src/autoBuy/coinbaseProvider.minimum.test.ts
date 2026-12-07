// guards: money, protocol
// powerlaw-dca R36: Coinbase's buy minimum, read live from the public product
// data (quote_min_size for BTC-USD and BTC-USDC), with a $1.00 floor for any
// product that cannot be read. Mock boundary: global fetch only.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buyMinimumUsd, COINBASE_BUY_MINIMUM_FALLBACK_USD } from "./coinbaseProvider";
import type { ExchangeSession } from "./exchangeProvider";

const session = { provider: "coinbase", creds: { keyName: "k", privateKeyPem: "unused" }, btcAccountId: null } as unknown as ExchangeSession;
const USD_URL = "https://api.coinbase.com/api/v3/brokerage/market/products/BTC-USD";
const USDC_URL = "https://api.coinbase.com/api/v3/brokerage/market/products/BTC-USDC";

let routes: Record<string, () => Response | Promise<Response>>;
let calls: Array<{ url: string; init: RequestInit | undefined }>;
const product = (quoteMin: unknown) => new Response(JSON.stringify({ product_id: "x", quote_min_size: quoteMin }), { status: 200 });

beforeEach(() => {
  calls = [];
  routes = { [USD_URL]: () => product("1"), [USDC_URL]: () => product("1") };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const r = routes[url];
    if (!r) throw new Error(`unexpected fetch ${url}`);
    return r();
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe("Coinbase buyMinimumUsd (R36)", () => {
  it("M1 reads both products from the public endpoint, unsigned, and returns the larger quote_min_size", async () => {
    routes[USD_URL] = () => product("2.5");
    routes[USDC_URL] = () => product("1");
    expect(await buyMinimumUsd(session, 100_000)).toEqual({ ok: true, minimumUsd: 2.5 });
    expect(calls.map((c) => c.url).sort()).toEqual([USD_URL, USDC_URL]);
    for (const c of calls) {
      expect(c.init?.method).toBe("GET");
      expect(c.init?.headers).toBeUndefined(); // no Authorization: no credentials leave the node
    }
  });

  it("M2 a product that cannot be read counts as the $1.00 floor", async () => {
    routes[USD_URL] = () => product("0.5");
    routes[USDC_URL] = () => new Response("busy", { status: 503 });
    expect(await buyMinimumUsd(session, 100_000)).toEqual({ ok: true, minimumUsd: COINBASE_BUY_MINIMUM_FALLBACK_USD });
    expect(COINBASE_BUY_MINIMUM_FALLBACK_USD).toBe(1);
  });

  it.each([
    ["HTTP 500", () => new Response("x", { status: 500 })],
    ["non-JSON", () => new Response("<html>", { status: 200 })],
    ["field missing", () => new Response(JSON.stringify({ product_id: "BTC-USD" }), { status: 200 })],
    ["field unparseable", () => product("abc")],
    ["field negative", () => product("-1")],
    ["field empty", () => product("")],
    ["network failure", () => { throw new Error("ECONNRESET"); }],
  ])("M3 %s on both products → the $1.00 floor, never 0", async (_label, make) => {
    routes[USD_URL] = make as () => Response;
    routes[USDC_URL] = make as () => Response;
    expect(await buyMinimumUsd(session, 100_000)).toEqual({ ok: true, minimumUsd: 1 });
  });
});
