// Fetches a Coinbase Onramp session token from the Bitcorn onramp Cloudflare
// Worker. The Worker holds the CDP credentials; this function just calls it.
//
// Worker-side: subscriber-base scope per the Stage 5a deltas. Any valid
// Bearer (payment or full) authorizes Onramp — the recovery-path
// rationale for lapsed members needing to buy BTC to renew.
//
// Routes through workerFetch() per spec §7.3 ("the only path Worker
// calls take"). workerFetch attaches the cached Bearer automatically
// and retries once on 401 bad_signature/expired.

import { workerFetch } from "../lib/workerFetch";

export async function getCoinbaseSessionToken(address: string): Promise<string> {
  const response = await workerFetch("/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Session token worker error ${response.status}: ${text}`);
  }

  const data = (await response.json()) as { sessionToken: string };
  return data.sessionToken;
}

export type BaseOnrampAsset = "USDC" | "ETH";

export function isBaseOnrampAsset(value: unknown): value is BaseOnrampAsset {
  return value === "USDC" || value === "ETH";
}

export type BaseOnrampToken =
  | { ok: true; sessionToken: string }
  /** The Worker's HTTP status: 403 is a lapsed membership, 404 a Worker that
   *  predates the route. */
  | { ok: false; status: number };

/**
 * A session token for buying `asset` on Base, delivered to `address`. Worker
 * side: FULL scope, like the rest of the stablecoin rail. Its own route, never
 * POST / above, which only ever sells bitcoin.
 */
export async function getBaseOnrampSessionToken(
  address: string,
  asset: BaseOnrampAsset,
): Promise<BaseOnrampToken> {
  const response = await workerFetch("/base/onramp-session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address, asset }),
  });
  if (!response.ok) return { ok: false, status: response.status };
  const data = (await response.json()) as { sessionToken?: unknown };
  if (typeof data.sessionToken !== "string" || !data.sessionToken) return { ok: false, status: 502 };
  return { ok: true, sessionToken: data.sessionToken };
}
