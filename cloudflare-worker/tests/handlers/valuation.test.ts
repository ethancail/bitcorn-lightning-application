// guards: money, protocol
import { describe, expect, it } from "vitest";
import { handleValuationCurrent } from "../../src/handlers/valuation";
import { saveCurrent } from "../../src/valuation/persist";
import type { Env } from "../../src/lib/types";

function mockKV() {
  const store = new Map<string, string>();
  return {
    store,
    async get(key: string) { return store.get(key) ?? null; },
    async put(key: string, value: string) { store.set(key, value); },
  } as unknown as KVNamespace;
}

describe("/valuation/current", () => {
  it("returns 404 when nothing persisted yet", async () => {
    const env = { PRICES_CACHE: mockKV() } as unknown as Env;
    const res = await handleValuationCurrent(env);
    expect(res.status).toBe(404);
  });

  it("returns the stored blob with CORS + JSON headers", async () => {
    const kv = mockKV();
    await saveCurrent(kv, {
      z_score: -1.44, zone: "undervalued", multiplier: 2,
      updated_at: "2026-04-17T00:15:00Z", price_usd: 71434,
    });
    const env = { PRICES_CACHE: kv } as unknown as Env;
    const res = await handleValuationCurrent(env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const body = await res.json() as any;
    expect(body.z_score).toBeCloseTo(-1.44, 10);
    expect(body.zone).toBe("undervalued");
  });
});
