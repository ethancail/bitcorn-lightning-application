// guards: trust
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/lib/types";

function mockKV() {
  const store = new Map<string, string>();
  return {
    store,
    async get(key: string) { return store.get(key) ?? null; },
    async put(key: string, value: string) { store.set(key, value); },
  } as unknown as KVNamespace;
}

// A member needs /recommended-peers before it holds any token
// (docs/ARCHITECTURE.md), so the route must stay public: no Authorization
// header, and it still answers. The /valuation/* dispatch and 404 tests that
// lived here were cut in the app test cull (K1); valuationScope.test.ts
// covers the gated routes at the router.
describe("router", () => {
  it("keeps existing routes working (/recommended-peers)", async () => {
    const env = { PRICES_CACHE: mockKV() } as unknown as Env;
    const res = await worker.fetch(new Request("https://w/recommended-peers"), env, {} as any);
    expect(res.status).toBe(200);
  });
});
