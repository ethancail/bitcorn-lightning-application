// The window's side of the conversation with a node page: who may ask, for what, and
// where the answer goes. Two ways in: a window the node page opened, or the same tab.
import { isAddress, isHex, size, type Address, type Hex } from "viem";
import { isName } from "./names.ts";
import { isPrivateOrigin } from "./origin.ts";

export const VERSION = "bitcorn-wallet/1";

/** Why there is no ticket, when that isn't about the membership: nobody could be asked, or this wallet isn't the one linked to the node any more. */
export type NoTicket = "unchecked" | "other_wallet";
/**
 * A payment like this one that the member's node has in its list, made in another browser perhaps. It is the node's word, and any device on the member's network can put words in its
 * mouth: so it is only ever one more warning, it has no text of the node's own, and what this browser remembers itself comes before it. `read`: the node has read it from the network, and
 * wasn't only told of it. `at`: Unix ms.
 */
export interface Alike { amount: string; at: number; read: boolean }
/** Money that left from this browser before, and that the network has confirmed: a payment by its `tradeRef`, a send or a collect by the `id` it was asked with. */
export interface Went { ref: string; txHash?: Hex }
export type Request =
  | { type: "open"; id: string; address?: Address; ticket?: string; noTicket?: NoTicket }
  | { type: "link"; id: string; address: Address; message: string; linked?: Address }
  | { type: "pay"; id: string; address: Address; recipient: Address; amount: string; tradeRef: Hex; /** The how-manieth time this page asks for this very payment: 1, 2 and so on. */ nth?: number; name?: string; alike?: Alike; ticket?: string; noTicket?: NoTicket }
  /** A send and a collect are told by their `id`: asked for again with the same one, it is the same money, and `nth` counts that. `name`: what the member's node calls the recipient. Only shown, as the node's word, and compared with what this browser remembers. */
  | { type: "send"; id: string; address: Address; recipient: Address; amount: string; nth?: number; name?: string; ticket?: string; noTicket?: NoTicket }
  /** Bring the member's own USDC over from MetaMask. How much, and from which account, is between the member and this window: MetaMask is asked here, never on the node's page. */
  | { type: "collect"; id: string; address: Address; nth?: number; ticket?: string; noTicket?: NoTicket };

export type Answer = (
  | { type: "wallet"; address: Address }
  | { type: "linked"; message: string; signature: Hex }
  /** For a payment, a send or a collect, first of all: nothing of it has left from this browser so far. Until this comes, nobody knows. Another window can still send the same payment later. */
  | { type: "unsent" }
  /** About to go out, or already gone. If nothing follows, the outcome is unknown: check before paying again. */
  | { type: "sending"; userOpHash: Hex }
  | { type: "sent"; txHash: Hex; userOpHash: Hex }
  /** For a collect: the money is in the wallet, by USDC's own word. In which transaction isn't known yet. */
  | { type: "arrived"; userOpHash: Hex }
  /**
   * It may have gone, or still go through. Never treat this as "not paid". `noMemory`: this very request was open here before, and this browser doesn't know what came of
   * that, so there is no hash. Asking again gives no better answer.
   */
  | { type: "unsure"; userOpHash?: Hex; noMemory?: true }
  /**
   * For `failed` and `cancelled`: nothing was sent, or it was refused by the network and moved nothing. For a payment that holds for every request
   * up to `upTo` (its `nth`): none of them sends it any more, one whose window is still loading included. A later request can.
   * `all`: this browser knows what became of every one of those requests, from the first on: nothing left by any of them. Without it one of them may have sent the payment unnoticed here.
   * `noMemory`: the page had asked for this before, and this browser doesn't know what came of that; or its data was cleared while this window was open. Then it speaks
   * for this request alone: another one may have gone.
   */
  | { type: "failed"; code: string; upTo?: number; all?: true; noMemory?: true }
  | { type: "cancelled"; upTo?: number; all?: true; noMemory?: true }
  /** News, and no end of anything: the member has just been told in this window that these went. Only in a window. In one tab they come with the answer (`went`, below). */
  | { type: "went" }
  | { type: "busy" }
) & {
  /**
   * What the member was told here of earlier payments from this wallet: they went. The page may be in doubt about one of them, and would say so right after the window has said
   * otherwise. It says nothing about the request that this answers.
   */
  went?: Went[];
};

const KEYS: Record<Request["type"], { need: string[]; may: string[] }> = {
  open: { need: ["id"], may: ["address", "ticket", "noTicket"] },
  link: { need: ["id", "address", "message"], may: ["linked"] },
  pay: { need: ["id", "address", "recipient", "amount", "tradeRef"], may: ["nth", "name", "alike", "ticket", "noTicket"] },
  send: { need: ["id", "address", "recipient", "amount"], may: ["nth", "name", "ticket", "noTicket"] },
  collect: { need: ["id", "address"], may: ["nth", "ticket", "noTicket"] },
};
const address = (x: unknown) => typeof x === "string" && isAddress(x, { strict: false });
const isAmount = (x: unknown) => typeof x === "string" && /^[1-9]\d{0,17}$/.test(x); // millionths of a USDC
const isAlike = (x: unknown): boolean => {
  if (typeof x !== "object" || x === null || Object.keys(x).sort().join() !== "amount,at,read") return false;
  const { amount, at, read } = x as Record<string, unknown>;
  return isAmount(amount) && Number.isSafeInteger(at) && (at as number) > 0 && (at as number) < 8.64e15 && typeof read === "boolean";
};
const VALID: Record<string, (x: unknown) => boolean> = {
  id: (x) => typeof x === "string" && /^[\w-]{1,64}$/.test(x),
  address, recipient: address,
  linked: address, // the wallet the node has linked now, when this one would take its place
  ticket: (x) => typeof x === "string" && /^[0-9a-f]{48}$/.test(x), // from our own server, through the member's node: who BitCorn pays for
  noTicket: (x) => x === "unchecked" || x === "other_wallet", // it only picks what is said
  name: isName,
  message: (x) => typeof x === "string" && x.length <= 2000,
  amount: isAmount,
  alike: isAlike,
  tradeRef: (x) => isHex(x) && size(x) === 32,
  nth: (x) => Number.isSafeInteger(x) && (x as number) > 0,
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
 * Every later message is checked against it, and every answer is addressed to it. `onPage` hears its name before any request is.
 */
export function createChannel(opener: Opener | null, onPage: (origin: string) => void, onRequest: (r: Request, origin: string) => void) {
  let page: string | null = null;
  return {
    receive(event: { source: unknown; origin: string; data: unknown }): void {
      if (!opener || event.source !== opener) return;
      if (page !== null ? event.origin !== page : !isPrivateOrigin(event.origin)) return;
      const d = event.data as { v?: unknown; type?: unknown } | null;
      const hello = d?.v === VERSION && d.type === "hello" && Object.keys(d).length === 2;
      const request = hello ? null : parseRequest(d);
      if (!hello && !request) return;
      if (page === null) onPage(page = event.origin);
      if (request) return onRequest(request, page);
      opener.postMessage({ v: VERSION, type: "ready" }, page);
    },
    answer(id: string, a: Answer): void {
      if (opener && page) opener.postMessage({ v: VERSION, id, ...a }, page);
    },
  };
}

// ── The same tab: a form ───────────────────────────────────────────────────
// The node page posts its request to us. Who asked is what the browser itself writes on a post (its Origin header), and the
// answer can only go back there. A link can't make a post, and a post that another site passes on arrives with no name at
// all, so nobody can ask in that page's name. Our server only copies the two into the page it answers with; nothing is ever
// taken from the address bar.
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

/** For our server: the page, with what was posted and who posted it. Only letters, digits, - and _ are added to it. */
export const withAsk = (html: string, origin: string | null, ask: string | null): string =>
  html.replace("</head>", () => `<meta name="ask" content="${encode({ origin, ask })}">\n</head>`);

export interface TabRequest { request: Request; origin: string; answerUrl(a: Answer): string }

export function fromTab(posted: string): TabRequest | null {
  const { origin, ask } = (decode(posted) ?? {}) as { origin?: unknown; ask?: unknown };
  if (typeof origin !== "string" || typeof ask !== "string" || !isPrivateOrigin(origin)) return null;
  const { back = "/", ...asked } = (decode(ask) ?? {}) as Record<string, unknown>;
  const request = parseRequest(asked);
  // A plain path on that same page's site, so the member lands where they left.
  if (!request || typeof back !== "string" || back.length > 200 || !/^\/(?:[\w-]+\/)*[\w-]*$/.test(back)) return null;
  return { request, origin, answerUrl: (a) => `${origin}${back}#wallet=${encode({ v: VERSION, id: request.id, ...a })}` };
}
