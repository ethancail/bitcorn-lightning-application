// What a request gets when its handler throws and nothing inside caught it.
//
// Without this the throw reached Node as an unhandled rejection and stopped the
// whole API: one GET /api/profile/name on a node that had not read its Lightning
// identity yet did it (backlog 39838d47d9).

import type http from "http";

/**
 * Log the throw and answer 500 with a code and nothing else: the error's own
 * text can name a file, a table or an address, so it goes to the log only.
 *
 * Headers already written cannot be taken back, so an unfinished reply is cut
 * off and the caller sees a failed request instead of waiting for the rest.
 * A finished one is left alone. Never throws.
 */
export function answerThrown(req: http.IncomingMessage, res: http.ServerResponse, err: unknown): void {
  // The path only: a query string can carry a pubkey or an address.
  console.error(`[api] ${req.method} ${(req.url ?? "").split("?")[0]} failed, nothing caught it:`, err);
  if (res.writableEnded) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(500, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "internal_error" }));
}
