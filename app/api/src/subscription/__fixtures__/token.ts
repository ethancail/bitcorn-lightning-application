// Test-only. A membership token of the treasury's shape, signed with `key`, or with
// a signature that no key made.

import { SignJWT, type KeyLike } from "jose";

export async function makeToken(p: { sub: string; scope?: "full" | "payment"; key?: KeyLike; exp?: number }) {
  const now = Math.floor(Date.now() / 1000);
  const exp = p.exp ?? now + 86_400;
  const scope = p.scope ?? "payment";
  const unsigned = new SignJWT({ scope }).setProtectedHeader({ alg: p.key ? "EdDSA" : "HS256" })
    .setIssuer("bitcorn-treasury").setSubject(p.sub).setIssuedAt(now).setExpirationTime(exp);
  const jwt = await unsigned.sign(p.key ?? new Uint8Array(32));
  return { jwt, scope, issued_at_sec: now, expires_at_sec: exp };
}
