// Waiting on a wallet prompt, and saying what went wrong in plain words.
//
// Shared by WalletRegistrationPanel (connect, network switch, signature) and
// settleFlow.ts (network switch, approve, settle).
//
// WHY: a wallet request resolves only when the wallet answers. MetaMask in a
// browser side panel can park a request behind its toolbar badge, and the page
// then waited forever under a label that named the wrong thing ("Requesting
// challenge from Bitcorn…" while it was really waiting on a network switch),
// with Cancel disabled. Every wait on a wallet now:
//   - can be abandoned by the page's Cancel (an AbortSignal), and
//   - gives up after WALLET_TIMEOUT_MS, so the page can offer a retry.
// Abandoning a wait cannot withdraw the request inside the wallet: the member
// may still answer it later. Callers must say so, and must not lose anything a
// late answer does (settleFlow.ts records a late settle hash).

/** When the page adds "Don't see it? Open MetaMask from your toolbar". */
export const WALLET_HINT_AFTER_MS = 15_000;
/** When the page stops waiting on an unanswered wallet prompt. */
export const WALLET_TIMEOUT_MS = 120_000;

export type AbandonReason = "timeout" | "cancelled";

/** Thrown by waitForWallet when the page stopped waiting. */
export class WalletWaitAbandoned extends Error {
  readonly reason: AbandonReason;
  constructor(reason: AbandonReason) {
    super(reason === "timeout" ? "The wallet did not answer in time." : "Stopped waiting for the wallet.");
    this.name = "WalletWaitAbandoned";
    this.reason = reason;
  }
}

export function isWalletWaitAbandoned(err: unknown): err is WalletWaitAbandoned {
  return err instanceof WalletWaitAbandoned;
}

/**
 * The wallet's answer, or WalletWaitAbandoned when `signal` aborts first or
 * `timeoutMs` passes first (no timeout when it is undefined). A late answer
 * after that is dropped here; a late rejection is swallowed so it is not
 * reported as unhandled.
 */
export function waitForWallet<T>(
  request: Promise<T>,
  { signal, timeoutMs }: { signal?: AbortSignal; timeoutMs?: number },
): Promise<T> {
  request.catch(() => {});
  if (signal?.aborted) return Promise.reject(new WalletWaitAbandoned("cancelled"));
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => finish(() => reject(new WalletWaitAbandoned("cancelled")));
    function finish(settle: () => void) {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      settle();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => finish(() => reject(new WalletWaitAbandoned("timeout"))), timeoutMs);
    }
    request.then(
      (value) => finish(() => resolve(value)),
      (err) => finish(() => reject(err)),
    );
  });
}

// ─── Wallet errors in plain words ─────────────────────────────────────────

/** EIP-1193 4001: the member said no in the wallet. */
const USER_REJECTED = 4001;
/** MetaMask's "a request of this type is already pending" (-32002). */
const REQUEST_PENDING = -32002;

export type WalletErrorKind = "rejected" | "pending" | "other";

/**
 * What a wallet error means, looking through viem's and wagmi's wrapping (the
 * code sits on an error in the `cause` chain, not on the error thrown).
 */
export function walletErrorKind(err: unknown): WalletErrorKind {
  let current: unknown = err;
  for (let depth = 0; depth < 10 && current != null; depth++) {
    const { code, name } = current as { code?: unknown; name?: unknown };
    if (code === USER_REJECTED || name === "UserRejectedRequestError") return "rejected";
    if (code === REQUEST_PENDING || name === "ResourceUnavailableRpcError") return "pending";
    current = (current as { cause?: unknown }).cause;
  }
  return "other";
}

/**
 * The sentence a member sees for a failed wallet request, or `null` when the
 * error is not one of the wallet's own refusals (the caller then shows its
 * own message).
 */
export function plainWalletError(err: unknown, walletName: string): string | null {
  switch (walletErrorKind(err)) {
    case "rejected":
      return `You cancelled this in ${walletName}.`;
    case "pending":
      return `${walletName} has a request waiting; open ${walletName} to answer it.`;
    default:
      return null;
  }
}

/** The text for an abandoned wait on a wallet prompt that moves nothing. */
export function abandonedPromptMessage(reason: AbandonReason, walletName: string): string {
  return reason === "cancelled"
    ? `Stopped waiting for ${walletName}. If it still shows the request, reject it there.`
    : `${walletName} didn't answer. Open ${walletName} from your browser toolbar to check for a waiting request, then try again.`;
}

/** The hint shown once a wallet prompt has waited WALLET_HINT_AFTER_MS. */
export function walletHint(walletName: string): string {
  return `Don't see it? Click the ${walletName} icon in your browser toolbar or side panel.`;
}
