// What the page says when Coinbase couldn't be opened. The node's own sentence
// wins, for the codes it words itself (app/api/src/api/coinbase-onramp.ts);
// anything else is told by what happened, never by its code.

/** Codes whose `detail` is a sentence for the member. Another code's detail can
 *  be the code itself, or a note for a developer. */
const WORDED_BY_THE_NODE = new Set([
  "onramp_unavailable",
  "onramp_refused",
  "onramp_not_set_up",
  "membership_required",
  "membership_token_missing",
  "coinbase_not_configured",
  "wallet_unavailable",
  "node_not_ready",
  "no_wallet",
  "test_network",
]);

export function onrampErrorMessage(err: unknown, timedOut: boolean): string {
  if (timedOut) return "Coinbase is taking too long to answer. Nothing was bought. Try again in a minute.";
  const { status, code, detail } = (err ?? {}) as { status?: number; code?: string; detail?: string };
  if (code && detail && WORDED_BY_THE_NODE.has(code)) return detail;
  // A 4xx nobody worded: a node from before this route, or after it.
  if (status !== undefined && status < 500) {
    return "Your node and this page are on different versions of the app. Nothing was bought. Reload the page, and update the app if it offers an update.";
  }
  // No status and no answer that failed to parse: the node never answered.
  if (status === undefined && !(err instanceof SyntaxError)) {
    return "Couldn't reach your node. Nothing was bought. Try again in a minute.";
  }
  return "Your node couldn't open Coinbase just now. Nothing was bought. Try again in a minute.";
}
