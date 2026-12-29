// Everything that can go wrong, as a short code. Each has plain words in words.ts: what
// happened, whether anything was sent, and what to do.
import type { ServerCode } from "./protocol.ts";

export type FailureCode =
  | ServerCode
  // Passkeys and recovery
  | "no_passkeys_here" | "passkey_cancelled" | "passkey_not_opened" | "passkey_no_check" | "passkey_same_device" | "passkey_wrong_type" | "passkey_unknown"
  | "wallet_unfinished" | "wallet_not_shown" | "wrong_wallet" | "recovery_missing" | "wrong_word" | "words_typo" | "words_unknown"
  // Money
  | "not_an_address" | "address_typo" | "cannot_receive" | "not_an_amount" | "too_little_usdc" | "router_paused" | "over_payment_cap" | "over_daily_cap"
  | "fee_changed" | "fee_unknown" | "reverted" | "never_ran" | "unsure" | "already_sent" | "withdrawn" | "not_noted" | "no_reference" | "reference_used"
  // MetaMask, when its USDC is brought over
  | "no_metamask" | "metamask_cancelled" | "metamask_network" | "metamask_empty" | "metamask_signature"
  // Making or recovering a wallet
  | "setup_failed" | "setup_unsure" | "keys_left"
  // No ticket, and not because of the membership
  | "membership_unchecked" | "not_linked_now"
  // The rest
  | "link_refused" | "link_expired" | "offline" | "wrong_network" | "bug";

/** What is wrong with 12 words as they were typed: how many there are, or which aren't recovery words, by their place. For the screen alone: it goes in no log, store or answer. */
export type WordsFound = { count: number } | { wrong: { place: number; word: string }[] };

export class Failure extends Error {
  readonly code: FailureCode;
  readonly found?: WordsFound;
  constructor(code: FailureCode, options?: ErrorOptions & { found?: WordsFound }) { super(code, options); this.code = code; this.found = options?.found; }
}

/** Answers to a send that mean it was turned away before it could run. Any other answer, or none, says nothing about whether it went. */
const TURNED_AWAY = new Set<FailureCode>(["would_fail", "sponsor_refused", "sponsor_off", "not_allowed", "bad_request", "own_page_only", "limit_source", "limit_wallet"]);
export const wasTurnedAway = (f: Failure): boolean => TURNED_AWAY.has(f.code);

/** A read of the chain that got no answer: it says nothing about what was read. */
export const unanswered = (f: Failure): boolean => f.code === "offline" || f.code === "limit_source";

/** What went wrong, whoever threw it. `offline` is only for answers that never came. */
export function asFailure(err: unknown): Failure {
  if (err instanceof Failure) return err;
  for (let e = err as { name?: string; cause?: unknown } | undefined; e; e = e.cause as typeof e) {
    // The browser gives one answer for "cancelled", "timed out" and "no passkey here".
    if (e.name === "NotAllowedError" || e.name === "AbortError") return new Failure("passkey_cancelled", { cause: err });
    if (e.name === "InvalidStateError") return new Failure("passkey_same_device", { cause: err });
    if (e.name === "NotSupportedError") return new Failure("passkey_wrong_type", { cause: err });
    if (e.name === "SecurityError") return new Failure("no_passkeys_here", { cause: err });
    // Our server says so of a plain read when this connection has made too many. It is about the connection, and nothing that was asked.
    if (e.name === "HttpRequestError" && (e as { status?: number }).status === 429) return new Failure("limit_source", { cause: err });
    if (e.name === "HttpRequestError" || e.name === "TimeoutError") return new Failure("offline", { cause: err });
  }
  // The passkey step failed and the browser gave no reason.
  if (/CreateFailedError|SignFailedError/.test((err as Error | undefined)?.name ?? "")) return new Failure("passkey_cancelled", { cause: err });
  return new Failure("bug", { cause: err });
}
