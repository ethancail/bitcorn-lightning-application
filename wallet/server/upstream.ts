// The two services behind the server: a Base node, and Coinbase's sponsor. The sponsor's
// address holds an API key, so it never leaves this file: not in an answer, an error or a log.
import { NETWORK, type Network } from "../src/config.ts";

/** The other side answered, and the answer was no. */
export class UpstreamError extends Error {
  readonly code: number;
  constructor(code: number, message: string) { super(message); this.code = code; }
}
/** No usable answer: unreachable, too slow, or not JSON. */
export class Unreachable extends Error {}

export async function rpc(url: string, method: string, params: unknown[], timeoutMs = 15_000): Promise<unknown> {
  let answer: { result?: unknown; error?: { code?: unknown; message?: unknown } };
  try {
    const r = await fetch(url, {
      method: "POST", headers: { "content-type": "application/json" }, redirect: "manual", signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    answer = await r.json();
  } catch {
    // The caught error can name the address it was calling, so it goes no further.
    throw new Unreachable(method);
  }
  if (answer?.error) throw new UpstreamError(Number(answer.error.code) || 0, withoutAddress(String(answer.error.message ?? ""), url));
  if (!answer || !("result" in answer)) throw new Unreachable(method);
  return answer.result;
}

export type Chain = (method: string, params: unknown[]) => Promise<unknown>;
export const baseNode = (env: { RPC_URL?: string }): Chain => (method, params) => rpc(env.RPC_URL || NETWORK.publicRpc, method, params);

/** The other side's words, for our own log, unless they repeat any part of the address we called. */
function withoutAddress(message: string, url: string): string {
  const parts = url.split(/[/?&=]/).filter((p) => p.length >= 8);
  return message.includes("://") || parts.some((p) => message.includes(p)) ? "(withheld: it named the address)" : message.slice(0, 200);
}

/** Only a sponsor for this build's own network. */
export function isSponsorFor(url: string, network: Network = NETWORK): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.pathname.split("/").some((p) => p === network.sponsorName || p === String(network.chain.id));
  } catch {
    return false;
  }
}
