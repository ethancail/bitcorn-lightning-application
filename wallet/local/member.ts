// A pretend treasury: membership tokens like the app's own (app/api/src/subscription/tokenIssuance.ts), signed with a key made for this run.
import { generateKeyPairSync, sign } from "node:crypto";

export const MEMBER = `02${"ab".repeat(32)}`;
export function treasury() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const part = (x: object) => Buffer.from(JSON.stringify(x)).toString("base64url");
  return {
    publicKey: publicKey.export({ format: "jwk" }).x!,
    token(sub = MEMBER, claims: object = {}, head: object = {}): string {
      const now = Math.floor(Date.now() / 1000);
      const body = `${part({ alg: "EdDSA", typ: "JWT", ...head })}.${part({ iss: "bitcorn-treasury", sub, scope: "full", iat: now, exp: now + 86_400, ...claims })}`;
      return `${body}.${sign(null, Buffer.from(body), privateKey).toString("base64url")}`;
    },
  };
}
/** What a member's node does before a request: its token in, a ticket out. */
export async function askTicket(fetch: (url: string, init: object) => Promise<Response>, wallet: string | null, token: string): Promise<{ status: number; ticket?: string; error?: string; until?: number }> {
  const r = await fetch("https://wallet.test/ticket", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ wallet }) });
  return { status: r.status, ...(await r.json() as object) };
}
