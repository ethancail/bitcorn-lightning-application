// Is this a membership token BitCorn pays for? The same checks of a token as the rail's own Worker makes before it does anything
// that costs money (cloudflare-worker/src/lib/jwt.ts, "full" scope): keep the two in step. Of the KEY this one is stricter: the rail
// reads one with quotes round it, here that is a setting to put right. The token comes from the member's node, server to server.
// It never reaches a browser, and nothing here keeps it.
export type Refused = "service_unconfigured" | "malformed" | "bad_signature" | "bad_issuer" | "expired" | "bad_subject" | "scope_insufficient";

/** Clocks differ a little. */
const TOLERANCE_SECONDS = 60;
const bytes = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
const read = (text: string): Record<string, unknown> => JSON.parse(new TextDecoder().decode(bytes(text)));

/** The member's node ID, or why not. `publicKey`: the treasury's, as SUBSCRIPTION_PUBLIC_KEY holds it (32 bytes, base64url). */
export async function memberOf(token: string, publicKey: string | undefined, now = Math.floor(Date.now() / 1000)): Promise<{ member: string } | { refused: Refused }> {
  // The key first, and by itself: a setting that is wrong is ours, and must never read as something wrong with a member's token.
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey("raw", bytes(publicKey ?? ""), "Ed25519", false, ["verify"]);
  } catch {
    return { refused: "service_unconfigured" };
  }
  let claims: Record<string, unknown>;
  try {
    const [head, body, signature, ...more] = token.split(".");
    if (more.length || read(head).alg !== "EdDSA") return { refused: "malformed" };
    if (!(await crypto.subtle.verify("Ed25519", key, bytes(signature), new TextEncoder().encode(`${head}.${body}`)))) return { refused: "bad_signature" };
    claims = read(body);
  } catch {
    return { refused: "malformed" };
  }
  if (claims.iss !== "bitcorn-treasury") return { refused: "bad_issuer" };
  if (typeof claims.exp !== "number" || claims.exp + TOLERANCE_SECONDS <= now) return { refused: "expired" };
  const member = String(claims.sub ?? "").toLowerCase();
  if (!/^[0-9a-f]{66}$/.test(member)) return { refused: "bad_subject" };
  // "payment" scope is a lapsed member's, or one who hasn't paid yet. The rail doesn't take it, and nor do we.
  return claims.scope === "full" ? { member } : { refused: "scope_insufficient" };
}
