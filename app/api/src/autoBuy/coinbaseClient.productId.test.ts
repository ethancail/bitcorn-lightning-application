// placeMarketBuy's product_id — which Coinbase market auto-buy spends on
// (code-audit-2 F09, productIdFor). The currency → market mapping lives in
// currency.ts's productIdFor; placeMarketBuy must send what it returns, so the
// mapping has one source and that source is what this test pins end to end:
// the order body that would reach Coinbase, read off a stubbed fetch.
//
// No network: fetch is stubbed, and the JWT is signed with a throwaway P-256
// key generated per run.

import { generateKeyPairSync } from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { placeMarketBuy, type CoinbaseCredentials } from "./coinbaseClient";

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const CREDS: CoinbaseCredentials = {
  keyName: "organizations/test/apiKeys/test",
  privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
};

const fetchMock = vi.fn(async (..._args: unknown[]) =>
  new Response(JSON.stringify({ success: true, order_id: "order-1" }), { status: 200 }),
);

beforeEach(() => {
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function sentOrder(): { url: string; product_id: string; side: string } {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  const body = JSON.parse(String(init.body));
  return { url, product_id: body.product_id, side: body.side };
}

describe("placeMarketBuy sends the market for the selected currency", () => {
  for (const [currency, market] of [
    ["USD", "BTC-USD"],
    ["USDC", "BTC-USDC"],
  ] as const) {
    it(`${currency} → ${market}`, async () => {
      const r = await placeMarketBuy(CREDS, 25, currency);
      expect(r).toEqual({ ok: true, order_id: "order-1" });
      const order = sentOrder();
      expect(order.url).toBe("https://api.coinbase.com/api/v3/brokerage/orders");
      expect(order.side).toBe("BUY");
      expect(order.product_id).toBe(market);
    });
  }
});
