import { SignJWT, importPKCS8 } from "jose";
import { sec1ToPkcs8Pem } from "../lib/sec1ToPkcs8";
import type { Env } from "../lib/types";

// POST / — bitcoin to the node's own on-chain address. Bitcoin only.
export async function handleOnramp(request: Request, env: Env): Promise<Response> {
  let address: string;
  try {
    const body = (await request.json()) as { address?: string };
    address = body.address ?? "";
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  if (!address) {
    return new Response("Missing address", { status: 400 });
  }

  return mintSessionToken(env, {
    destination_wallets: [{ address, blockchains: ["bitcoin"] }],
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

async function mintSessionToken(env: Env, sessionRequest: object): Promise<Response> {
  try {
    const keyName = env.CDP_KEY_NAME.replace(/^["']|["']$/g, "");
    const sec1Pem = env.CDP_PRIVATE_KEY
      .replace(/^["']|["']$/g, "") // strip surrounding quotes if copied from JSON
      .replace(/\\n/g, "\n");
    const pkcs8Pem = sec1Pem.includes("BEGIN EC PRIVATE KEY")
      ? sec1ToPkcs8Pem(sec1Pem)
      : sec1Pem; // already PKCS#8, use as-is
    const privateKey = await importPKCS8(pkcs8Pem, "ES256");

    const now = Math.floor(Date.now() / 1000);
    const jwt = await new SignJWT({
      sub: keyName,
      iss: "cdp",
      nbf: now,
      exp: now + 120,
      uri: "POST api.developer.coinbase.com/onramp/v1/token",
    })
      .setProtectedHeader({ alg: "ES256", kid: keyName })
      .sign(privateKey);

    const tokenRes = await fetch(
      "https://api.developer.coinbase.com/onramp/v1/token",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify(sessionRequest),
      }
    );

    if (!tokenRes.ok) {
      const text = await tokenRes.text();
      console.error(`Coinbase token API error: ${tokenRes.status} ${text}`);
      return new Response("Failed to get session token", { status: 502 });
    }

    const { token } = (await tokenRes.json()) as { token: string };
    return Response.json({ sessionToken: token });
  } catch (err) {
    console.error("Worker error:", err instanceof Error ? err.message : err);
    return new Response("Internal error", { status: 500 });
  }
}
