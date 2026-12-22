// The window's side of the conversation with a node page: who may ask, for what, and
// where the answer goes. Two ways in: a window the node page opened, or the same tab.
import { isAddress, isHex, size, type Address, type Hex } from "viem";
import { isPrivateOrigin } from "./origin.ts";

export const VERSION = "bitcorn-wallet/1";

export type Request =
  | { type: "open"; id: string; address?: Address }
  | { type: "link"; id: string; address: Address; message: string }
  | { type: "pay"; id: string; address: Address; recipient: Address; amount: string; tradeRef: Hex }
  | { type: "send"; id: string; address: Address; recipient: Address; amount: string };

export type Answer =
  | { type: "wallet"; address: Address }
  | { type: "linked"; message: string; signature: Hex }
  /** About to go out. If nothing follows, the outcome is unknown: check before paying again. */
  | { type: "sending"; userOpHash: Hex }
  | { type: "sent"; txHash: Hex; userOpHash: Hex }
  /** It may still go through. Never treat this as "not paid". */
  | { type: "unsure"; userOpHash: Hex }
  /** Nothing was sent, or it was refused by the network and moved nothing. */
  | { type: "failed"; code: string }
  | { type: "cancelled" }
  | { type: "busy" };

const KEYS: Record<Request["type"], { need: string[]; may: string[] }> = {
  open: { need: ["id"], may: ["address"] },
  link: { need: ["id", "address", "message"], may: [] },
  pay: { need: ["id", "address", "recipient", "amount", "tradeRef"], may: [] },
  send: { need: ["id", "address", "recipient", "amount"], may: [] },
};
const address = (x: unknown) => typeof x === "string" && isAddress(x, { strict: false });
const VALID: Record<string, (x: unknown) => boolean> = {
  id: (x) => typeof x === "string" && /^[\w-]{1,64}$/.test(x),
  address, recipient: address,
  message: (x) => typeof x === "string" && x.length <= 2000,
  amount: (x) => typeof x === "string" && /^[1-9]\d{0,17}$/.test(x), // millionths of a USDC
  tradeRef: (x) => isHex(x) && size(x) === 32,
};

/** The request, or null when it is not exactly one of ours. */
export function parseRequest(data: unknown): Request | null {
  if (typeof data !== "object" || data === null) return null;
  const { v, type, ...rest } = data as Record<string, unknown>;
  if (v !== VERSION || typeof type !== "string" || !Object.hasOwn(KEYS, type)) return null;
  const { need, may } = KEYS[type as Request["type"]];
  const keys = Object.keys(rest);
  if (!need.every((k) => keys.includes(k)) || !keys.every((k) => (need.includes(k) || may.includes(k)) && VALID[k](rest[k]))) return null;
  return { type, ...rest } as Request;
}

// ── A window: messages ─────────────────────────────────────────────────────
export interface Opener { postMessage(data: unknown, targetOrigin: string): void }

/**
 * The first valid message from the private page that opened us fixes that page for good.
 * Every later message is checked against it, and every answer is addressed to it.
 */
export function createChannel(opener: Opener | null, onHello: (origin: string) => void, onRequest: (r: Request, origin: string) => void) {
  let page: string | null = null;
  return {
    receive(event: { source: unknown; origin: string; data: unknown }): void {
      if (!opener || event.source !== opener) return;
      if (page !== null ? event.origin !== page : !isPrivateOrigin(event.origin)) return;
      const d = event.data as { v?: unknown; type?: unknown } | null;
      const hello = d?.v === VERSION && d.type === "hello" && Object.keys(d).length === 2;
      const request = hello ? null : parseRequest(d);
      if (!hello && !request) return;
      page = event.origin;
      if (request) return onRequest(request, page);
      opener.postMessage({ v: VERSION, type: "ready" }, page);
      onHello(page);
    },
    answer(id: string, a: Answer): void {
      if (opener && page) opener.postMessage({ v: VERSION, id, ...a }, page);
    },
  };
}

// ── The same tab: the address bar ──────────────────────────────────────────
// Who asked is what the browser says (the referrer), never what the request says, and
// the answer can only go back there.
export const encode = (data: unknown): string =>
  btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(data)))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
export function decode(text: string): unknown {
  try {
    const bytes = Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

export interface TabRequest { request: Request; origin: string; answerUrl(a: Answer): string }

export function fromTab(hash: string, referrer: string): TabRequest | null {
  if (!hash.startsWith("#ask=")) return null;
  const data = decode(hash.slice(5)) as Record<string, unknown> | null;
  const { back = "/", ...asked } = data ?? {};
  const request = parseRequest(asked);
  let origin = "";
  try { origin = new URL(referrer).origin; } catch { /* no referrer: refused below */ }
  if (!request || !isPrivateOrigin(origin)) return null;
  // A plain path on that same page's site, so the member lands where they left.
  if (typeof back !== "string" || !/^\/(?:[\w-]+\/?)*$/.test(back)) return null;
  return { request, origin, answerUrl: (a) => `${origin}${back}#wallet=${encode({ v: VERSION, id: request.id, ...a })}` };
}
