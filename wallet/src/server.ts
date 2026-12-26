// The page's own server, and nothing else (connect-src 'self' holds it to that).
import type { Server } from "./account.ts";
import { Failure, type FailureCode } from "./failure.ts";
import type { NoTicket } from "./conversation.ts";
import type { Asking, Offer, ServerCode } from "./protocol.ts";
import { FAILURES } from "./words.ts";

async function post<T>(path: string, body: unknown): Promise<T> {
  let r: Response;
  let answer: { error?: ServerCode };
  try {
    r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    answer = await r.json();
  } catch (err) {
    throw new Failure("offline", { cause: err });
  }
  if (r.ok) return answer as T;
  const code = answer?.error as FailureCode;
  throw new Failure(code === "members_only" ? noTicket() : Object.hasOwn(FAILURES, code) ? code : "sponsor_down");
}

let ticket: string | undefined;
let why: NoTicket | undefined;
/** This page, for our server. */
const page = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
/** Our server has said that no other page came with this ticket first; and whom to tell when it doesn't say so. */
let first = false;
let tellNotFirst: (() => void) | undefined;
/**
 * The ticket the node page's request came with, for what is prepared from here on. None: only getting back in and sending out are
 * paid for. `none`: why there is none, when that says nothing about the member. `notFirst`: called when another page had used the ticket already, or nobody can
 * tell any more. A ticket is for one request, so that request was open there before.
 */
export const payWith = (given: string | undefined, none?: NoTicket, notFirst?: () => void): void => {
  if (given !== ticket) first = false;
  [ticket, why, tellNotFirst] = [given, none, notFirst];
};
export const hasTicket = (): boolean => ticket !== undefined;
/** Why BitCorn doesn't pay for a request that came without one. */
export const noTicket = (): FailureCode => (why === "unchecked" ? "membership_unchecked" : why === "other_wallet" ? "not_linked_now" : "members_only");

export const server: Server = {
  prepare: async (op) => {
    const offer = await post<Offer>("/sponsor/prepare", { ...op, ticket, page } satisfies Asking);
    if (offer.before === false) first = true;
    else if (ticket !== undefined && !first) tellNotFirst?.();
    return offer;
  },
  send: (op) => post("/sponsor/send", op),
  status: ({ hash, sender, nonce, block, until }) => post("/sponsor/status", { hash, sender, nonce, block, until }),
};
