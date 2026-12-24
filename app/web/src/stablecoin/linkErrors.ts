// What went wrong when connecting or linking a wallet, in plain words.

import { LIST_UNAVAILABLE, OWN_WALLET_LISTED } from "./sanctionsCopy";
import { plainWalletError } from "./walletPrompt";

/**
 * The API's link errors a member can hit, in plain words. The code stays as a
 * small secondary detail. Other errors keep their own message.
 */
export function plainLinkApiError(err: unknown): string | null {
  const code = (err as { code?: unknown })?.code;
  switch (code) {
    case "no_outstanding_challenge":
    case "expired":
      return "The sign-in request expired. Click Try again to get a new one.";
    case "nonce_mismatch":
      return "A newer sign-in request replaced this one. Click Try again.";
    case "wallet_sanctioned":
      return OWN_WALLET_LISTED;
    case "sanctions_list_unavailable":
      return LIST_UNAVAILABLE;
    case "node_not_ready":
      return "Your node is still starting. Try again in a minute.";
    default:
      return null;
  }
}

/** The message for a failed wallet or API step. */
export function linkErrorMessage(err: unknown, walletName: string, fallback: string): string {
  const e = err as { message?: string; shortMessage?: string; detail?: string };
  return (
    plainWalletError(err, walletName) ??
    plainLinkApiError(err) ??
    e.detail ??
    e.shortMessage ??
    e.message ??
    fallback
  );
}
