// guards: trust
// Catches: /prices or /prices/corn-history moved to full scope, which would hide
// prices from the members who need them to size a renewal; or left open to a
// caller with no token.
//
// Through `worker.fetch`, so withJwtGate is in the path. "Reached the route" is
// proven by the handler's own answer, a value planted under the KV key only that
// route reads; "refused" by KV never being read. Nothing here uses the network.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/lib/types";
import {
  createEntitlementSigner,
  withAuth,
  type EntitlementSigner,
} from "./helpers/entitlementToken";

const ROUTES = [
  { path: "/prices", kvKey: "commodity_prices" },
  { path: "/prices/corn-history", kvKey: "corn_price_history" },
];

let signer: EntitlementSigner;

beforeAll(async () => {
  signer = await createEntitlementSigner();
});

beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network in this test"));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(ROUTES)("GET $path: any member token, never no token", ({ path, kvKey }) => {
  const planted = JSON.stringify({ planted: kvKey });
  const request = () => new Request(`https://w${path}`);

  function makeEnv() {
    const get = vi.fn(async (key: string) => (key === kvKey ? planted : null));
    const env = {
      SUBSCRIPTION_PUBLIC_KEY: signer.publicKeyX,
      PRICES_CACHE: { get },
    } as unknown as Env;
    return { env, get };
  }

  it("a payment-scope token (prepay or any lapsed tier) gets the prices", async () => {
    const res = await worker.fetch(
      withAuth(request(), await signer.token("payment")),
      makeEnv().env,
      {} as any,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(planted);
  });

  it("no token is refused 401, and the prices are never read", async () => {
    const { env, get } = makeEnv();
    const res = await worker.fetch(request(), env, {} as any);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error?: string }).error).toBe("missing");
    expect(get).not.toHaveBeenCalled();
  });
});
