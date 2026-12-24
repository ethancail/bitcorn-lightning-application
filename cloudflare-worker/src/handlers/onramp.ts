import { SignJWT, importPKCS8 } from "jose";
import { sec1ToPkcs8Pem } from "../lib/sec1ToPkcs8";
import type { Env } from "../lib/types";

// Every answer that is not a session token is JSON `{ error: <code> }`, plus
// `upstream_status` when Coinbase answered. The node decides from the code
// whether trying again can help (app/api/src/api/coinbase-onramp.ts), so a new
// code goes there too. Never 401 or 403: the node reads those as the
// membership gate's (lib/jwt.ts).
//   400 invalid_json / invalid_address / invalid_asset   the node's request
//   502 coinbase_unavailable   Coinbase timed out, was unreachable, 5xx or 429
//   502 coinbase_refused       Coinbase said no; the same request fails again
//   503 cdp_key_unusable       CDP_KEY_NAME / CDP_PRIVATE_KEY missing or not ECDSA

/** The innermost limit of the chain: the node waits longer than this for the
 *  Worker, and the page longer than that for the node. */
const COINBASE_TIMEOUT_MS = 10_000;

// POST / — bitcoin to the node's own on-chain address. Bitcoin only.
export async function handleOnramp(request: Request, env: Env): Promise<Response> {
  let body: { address?: unknown } | null;
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }
  const address = body?.address;
  if (typeof address !== "string" || !address) {
    return Response.json({ error: "invalid_address" }, { status: 400 });
  }

  return mintSessionToken(env, {
    addresses: [{ address, blockchains: ["bitcoin"] }],
    assets: ["BTC"],
  });
}

/** What the Base route may sell: USDC, and ETH for the network fee. */
const BASE_ONRAMP_ASSETS = ["USDC", "ETH"];

// POST /base/onramp-session — USDC or ETH, on Base only, to a 0x address (the
// member's linked wallet; the node's API reads it from its own database).
//
// Its own path, not a field on POST /: a Worker that predates this route
// answers 404, while POST / would ignore the field and sell bitcoin.
export async function handleBaseOnramp(request: Request, env: Env): Promise<Response> {
  let body: { address?: unknown; asset?: unknown } | null;
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }
  const address = body?.address;
  const asset = body?.asset;
  if (typeof address !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    return Response.json({ error: "invalid_address" }, { status: 400 });
  }
  if (typeof asset !== "string" || !BASE_ONRAMP_ASSETS.includes(asset)) {
    return Response.json({ error: "invalid_asset" }, { status: 400 });
  }
  // `assets` narrows what `addresses` allows; without it Coinbase offers every
  // asset on the network.
  return mintSessionToken(env, {
    addresses: [{ address, blockchains: ["base"] }],
    assets: [asset],
  });
}

/** Null when the stored key can't sign for Coinbase. A key made with the CDP
 *  portal's default type, Ed25519, is not a PEM and lands here. */
async function loadCdpKey(env: Env): Promise<{ keyName: string; privateKey: CryptoKey } | null> {
  try {
    const keyName = env.CDP_KEY_NAME.replace(/^["']|["']$/g, "");
    if (!keyName) throw new Error("CDP_KEY_NAME is empty");
    const pem = env.CDP_PRIVATE_KEY
      .replace(/^["']|["']$/g, "") // strip surrounding quotes if copied from JSON
      .replace(/\\n/g, "\n");
    const pkcs8Pem = pem.includes("BEGIN EC PRIVATE KEY")
      ? sec1ToPkcs8Pem(pem)
      : pem; // already PKCS#8, use as-is
    return { keyName, privateKey: (await importPKCS8(pkcs8Pem, "ES256")) as CryptoKey };
  } catch (err) {
    console.error("CDP key unusable:", err instanceof Error ? err.message : err);
    return null;
  }
}

/** The request itself was fine but Coinbase couldn't take it just now. */
const isPassingStatus = (status: number) => status >= 500 || status === 429 || status === 408;

async function mintSessionToken(env: Env, sessionRequest: object): Promise<Response> {
  const key = await loadCdpKey(env);
  if (!key) return Response.json({ error: "cdp_key_unusable" }, { status: 503 });

  const now = Math.floor(Date.now() / 1000);
  const jwt = await new SignJWT({
    sub: key.keyName,
    iss: "cdp",
    nbf: now,
    exp: now + 120,
    uri: "POST api.developer.coinbase.com/onramp/v1/token",
  })
    .setProtectedHeader({ alg: "ES256", kid: key.keyName })
    .sign(key.privateKey);

  try {
    const tokenRes = await fetch(
      "https://api.developer.coinbase.com/onramp/v1/token",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify(sessionRequest),
        signal: AbortSignal.timeout(COINBASE_TIMEOUT_MS),
      }
    );

    if (!tokenRes.ok) {
      const error = isPassingStatus(tokenRes.status) ? "coinbase_unavailable" : "coinbase_refused";
      const text = await tokenRes.text().catch(() => "");
      console.error(`Coinbase token API error: ${tokenRes.status} ${text}`);
      return Response.json({ error, upstream_status: tokenRes.status }, { status: 502 });
    }

    const { token } = (await tokenRes.json()) as { token?: unknown };
    if (typeof token !== "string" || !token) throw new Error("Coinbase answered without a token");
    return Response.json({ sessionToken: token });
  } catch (err) {
    // The timeout, a network failure, or an answer that isn't a token.
    console.error("Coinbase token API unavailable:", err instanceof Error ? err.message : err);
    return Response.json({ error: "coinbase_unavailable" }, { status: 502 });
  }
}
