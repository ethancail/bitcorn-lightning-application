// The server behind the wallet window: the page's own files with strict headers, a
// read-only way to the chain, and the sponsor relay. The page talks to nothing else.
import { isAddress, isHex, size, toFunctionSelector } from "viem";
import { routerAbi, usdcAbi, walletAbi } from "../src/config.ts";
import { withAsk } from "../src/conversation.ts";
import { memberOf } from "./membership.ts";
import { No, prepare, send, status, type Services } from "./relay.ts";
import type { Ledger, Source } from "./ledger.ts";
import { LIMITS } from "./limits.ts";
import type { Sanctions } from "./sanctions.ts";
import { baseNode, isSponsorFor, Unreachable, UpstreamError } from "./upstream.ts";

export { Ledger } from "./ledger.ts";
export { Sanctions } from "./sanctions.ts";

export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  LEDGER: DurableObjectNamespace<Ledger>;
  SANCTIONS: DurableObjectNamespace<Sanctions>;
  /** Secret. Coinbase's sponsor for this network. Unset: wallets can be opened and linked, nothing can be sent. */
  SPONSOR_URL?: string;
  /** Secret when it holds a key. Unset: Base's public one, which on the main network doesn't answer what record.ts asks (SECURITY.md, "The mainnet switch"). */
  RPC_URL?: string;
  /** The treasury's public key, the same value as on the rail's Worker. Unset: no member can be told from a stranger, so nobody gets a ticket. */
  SUBSCRIPTION_PUBLIC_KEY?: string;
  /** Secret, and only for whoever runs this server: takes a wallet off a member's list. 32 characters at least. Unset, or shorter: there is no such way in. */
  OPERATOR_KEY?: string;
}

const HEADERS: Record<string, string> = {
  "content-security-policy": [
    "default-src 'none'", "script-src 'self'", "style-src 'self'", "font-src 'self'", "img-src 'self'", "connect-src 'self'",
    "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'", "require-trusted-types-for 'script'", "trusted-types 'none'",
  ].join("; "),
  // Must stay unsafe-none: anything stricter cuts the line to the page that opened the window.
  "cross-origin-opener-policy": "unsafe-none",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "publickey-credentials-create=(self), publickey-credentials-get=(self), camera=(), microphone=(), geolocation=(), payment=(), usb=(), clipboard-read=()",
  "referrer-policy": "no-referrer",
  // The whole form browsers ask for before they build a name in ("preload"). See SECURITY.md for what that still needs.
  "strict-transport-security": "max-age=63072000; includeSubDomains; preload",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "cache-control": "no-store",
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...HEADERS, "content-type": "application/json" } });

/** The only questions the window may ask the chain: the reading functions it knows, by the first four bytes of a call. */
const READS = new Set(
  [...usdcAbi, ...routerAbi, ...walletAbi].filter((f) => f.stateMutability === "view").map((f) => toFunctionSelector(f)),
);

async function chainRead(body: unknown, chain: Services["chain"]): Promise<unknown> {
  const { id = null, method, params } = (body ?? {}) as { id?: unknown; method?: unknown; params?: unknown };
  const p = Array.isArray(params) ? params : [];
  const answer = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  if (method === "eth_chainId") return answer(await chain(method, []));
  if (method === "eth_getCode" && isAddress(p[0], { strict: false })) return answer(await chain(method, [p[0], "latest"]));
  // For its time.
  if (method === "eth_getBlockByNumber" && p[0] === "latest") return answer(await chain(method, ["latest", false]));
  const { to, data } = (p[0] ?? {}) as { to?: unknown; data?: unknown };
  if (method === "eth_call" && isAddress(String(to), { strict: false }) && isHex(data) && size(data) <= 100 && READS.has(data.slice(0, 10) as `0x${string}`)) {
    return answer(await chain(method, [{ to, data }, "latest"]));
  }
  throw new No(403, "not_allowed");
}

/** Where a request comes from, three times, each wider: an IPv4 address, its /24 and its /16; or the IPv6 /56 a home line is given, its /48 and its /32. */
export function sourceOf(ip: string): Source {
  if (!ip.includes(":")) return [ip, `${ip.split(".").slice(0, 3).join(".")}.0/24`, `${ip.split(".").slice(0, 2).join(".")}.0.0/16`];
  const [head, tail = ""] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  const n = groups.map((g) => parseInt(g, 16) || 0);
  const block = (count: number, bits: number) => `${n.slice(0, count).map((g, i) => (i === 3 ? g & 0xff00 : g).toString(16)).join(":")}::/${bits}`;
  return [block(4, 56), block(3, 48), block(2, 32)];
}

/**
 * A member's node asks for a ticket, server to server: its membership token in, a ticket out. The page carries only the ticket,
 * so the token is never on a page, or on the farm's own network. The answers are the rail's Worker's, so the node treats them alike.
 */
async function ticket(request: Request, env: Env): Promise<Response> {
  // A browser puts a page's name on a post. No page has any business with this token.
  if (request.method !== "POST" || request.headers.has("origin")) return json(403, { error: "nodes_only" });
  const token = /^bearer (\S{1,2000})$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) return json(401, { error: "missing" });
  const said = await memberOf(token, env.SUBSCRIPTION_PUBLIC_KEY);
  // Both are for whoever runs this server. A member can't tell, and can do nothing about it.
  if ("refused" in said && said.refused === "service_unconfigured") console.error("[ticket] SUBSCRIPTION_PUBLIC_KEY is missing, or isn't a key (32 bytes, base64url, no quotes): NO member gets a ticket until it is put right");
  if ("refused" in said && said.refused === "bad_signature") console.warn("[ticket] a token that SUBSCRIPTION_PUBLIC_KEY didn't sign. One is a forgery; every one means that the key isn't the treasury's");
  if ("refused" in said) return json(said.refused === "service_unconfigured" ? 503 : said.refused === "scope_insufficient" ? 403 : 401, { error: said.refused });
  const text = await request.text();
  let wallet: unknown;
  try { wallet = text.length <= 200 ? (JSON.parse(text) as { wallet?: unknown }).wallet : undefined; } catch { wallet = undefined; }
  if (wallet !== null && !(typeof wallet === "string" && isAddress(wallet, { strict: false }))) return json(400, { error: "bad_request" });
  const given = await env.LEDGER.get(env.LEDGER.idFromName("everyone")).ticket(said.member, wallet?.toLowerCase() ?? null);
  return given ? json(200, given) : json(429, { error: "limit_member" });
}

/**
 * For whoever runs this server, by hand: which wallets a member has among their 20, and one of them taken off. It moves no money and changes no wallet.
 * It answers nobody else, no page ever, and without the secret it isn't there.
 */
async function operator(request: Request, env: Env): Promise<Response> {
  const key = env.OPERATOR_KEY ?? "";
  if (key.length < 32) return json(404, { error: "not_found" });
  if (request.method !== "POST" || request.headers.has("origin")) return json(403, { error: "operator_only" });
  const digest = (text: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const [given, wanted] = await Promise.all([digest(/^bearer (\S{1,500})$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? ""), digest(key)]);
  if (!crypto.subtle.timingSafeEqual(given, wanted)) return json(403, { error: "operator_only" });
  const { member, off } = ((await request.json().catch(() => null)) ?? {}) as { member?: unknown; off?: unknown };
  if (typeof member !== "string" || !/^[0-9a-f]{66}$/i.test(member) || (off !== undefined && !(typeof off === "string" && isAddress(off, { strict: false })))) return json(400, { error: "bad_request" });
  return json(200, await env.LEDGER.get(env.LEDGER.idFromName("everyone")).walletsOf(member.toLowerCase(), off?.toLowerCase()));
}

async function api(path: string, body: unknown, request: Request, env: Env): Promise<unknown> {
  const chain = baseNode(env);
  const source = sourceOf(request.headers.get("cf-connecting-ip") ?? "unknown");
  // What anybody can ask is counted in a book of its own, and hardly written: whoever asks without end is in the way of nobody's payment there.
  const reads = env.LEDGER.get(env.LEDGER.idFromName("reads"));
  if (path === "/rpc") {
    return chainRead(body, async (method, params) => {
      if (!(await reads.count("reads", 1, source.map((x, i) => [x, LIMITS.reads[i]])))) throw new No(429, "limit_source");
      return chain(method, params);
    });
  }
  const sponsorUrl = env.SPONSOR_URL && isSponsorFor(env.SPONSOR_URL) ? env.SPONSOR_URL : null;
  const services: Services = {
    chain, sponsorUrl: sponsorUrl ?? "",
    ledger: env.LEDGER.get(env.LEDGER.idFromName("everyone")), reads, sanctions: env.SANCTIONS.get(env.SANCTIONS.idFromName("ofac")),
    source,
  };
  // What became of a payment is on the chain, whether or not BitCorn is paying for new ones.
  if (path === "/sponsor/status") return status(body, services);
  if (!sponsorUrl) throw new No(503, "sponsor_off");
  return path === "/sponsor/prepare" ? prepare(body, services) : send(body, services);
}

const API = new Set(["/rpc", "/sponsor/prepare", "/sponsor/send", "/sponsor/status"]);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    // Never a page over plain HTTP: whoever is on the way could put their own in its place.
    if (url.protocol === "http:") {
      url.protocol = "https:";
      return new Response(null, { status: 308, headers: { location: url.href } });
    }
    if (url.pathname === "/ticket") return ticket(request, env);
    if (url.pathname === "/operator/wallets") return operator(request, env);
    if (!API.has(url.pathname)) {
      // A node page asking in the same tab (fromTab in conversation.ts). The page gets what was posted, and whom the browser names as posting it.
      const posted = url.pathname === "/" && request.method === "POST" ? await request.text() : null;
      const file = await env.ASSETS.fetch(posted === null ? request : new Request(url));
      const headers = new Headers(file.headers);
      for (const [k, v] of Object.entries(HEADERS)) headers.set(k, v);
      if (posted === null) return new Response(file.body, { status: file.status, headers });
      headers.delete("content-length");
      headers.delete("etag");
      const ask = posted.length <= 10_000 ? new URLSearchParams(posted).get("ask") : null;
      return new Response(withAsk(await file.text(), request.headers.get("origin"), ask), { status: file.status, headers });
    }
    try {
      if (request.method !== "POST" || request.headers.get("origin") !== url.origin) throw new No(403, "own_page_only");
      const text = await request.text();
      let body: unknown;
      try { body = text.length <= 60_000 ? JSON.parse(text) : null; } catch { body = null; }
      if (typeof body !== "object" || body === null) throw new No(400, "bad_request");
      const answer = api(url.pathname, body, request, env);
      // Finished even if the one asking hangs up: a place taken is always written up, or given back.
      ctx.waitUntil(answer.catch(() => {}));
      return json(200, await answer);
    } catch (err) {
      if (err instanceof No) return json(err.status, { error: err.code });
      // The chain said no to a read, or didn't answer.
      if (err instanceof UpstreamError) return json(200, { jsonrpc: "2.0", id: null, error: { code: err.code, message: "refused" } });
      if (err instanceof Unreachable) return json(502, { error: "sponsor_down" });
      console.error(`[server] ${(err as Error)?.name}`);
      return json(500, { error: "sponsor_down" });
    }
  },
  async scheduled(_: unknown, env: Env): Promise<void> {
    await env.SANCTIONS.get(env.SANCTIONS.idFromName("ofac")).refresh();
  },
};
