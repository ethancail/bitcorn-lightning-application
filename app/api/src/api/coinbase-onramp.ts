// Opens a Coinbase page (hosted Onramp) for one asset delivered to one address.
//
// The Cloudflare Worker holds the CDP credentials and mints the single-use
// session token; this file asks it for one, builds the page's URL, and turns
// every failure into one answer, for bitcoin and for the stablecoin rail alike.
//
// Worker-side scopes: bitcoin takes any valid Bearer (payment or full), because
// buying BTC is how a lapsed member renews. USDC and ETH on Base take FULL.
//
// Every call goes through workerFetch() (spec §7.3), which attaches the cached
// Bearer and retries once on 401 bad_signature/expired.

import type { IncomingMessage, ServerResponse } from "http";
import { ENV } from "../config/env";
import { createLndChainAddress } from "../lightning/lnd";
import { WorkerFetchError, tokenRefreshMayRecover, workerFetch } from "../lib/workerFetch";

export type BaseOnrampAsset = "USDC" | "ETH";

export function isBaseOnrampAsset(value: unknown): value is BaseOnrampAsset {
  return value === "USDC" || value === "ETH";
}

/** Where the asset is delivered. Each order has its own Worker route: POST /
 *  only ever sells bitcoin, so the Base route is never a field on it. */
export type OnrampOrder = { asset: "BTC" | BaseOnrampAsset; address: string };

/** `detail` is the sentence the page shows; `error` is for code and logs. */
export type OnrampFailure = { status: number; error: string; detail: string };

export type OnrampSession = { ok: true; url: string } | { ok: false; failure: OnrampFailure };

/**
 * The whole wait: a token refresh if one is needed (subscription/tokenRefresh.ts,
 * about 22 s at worst) and the Worker's own 10 s limit on Coinbase. The page
 * waits longer than this (app/web/src/onramp/onrampSession.ts).
 */
export const ONRAMP_SESSION_TIMEOUT_MS = 35_000;

// PASSING: the only failure text here that says to try again.
const UNAVAILABLE: OnrampFailure = {
  status: 502,
  error: "onramp_unavailable",
  detail: "Couldn't open Coinbase just now. Nothing was bought. Try again in a minute.",
};

// LASTING: the same click fails again until somebody changes something.
export const COINBASE_NOT_CONFIGURED: OnrampFailure = {
  status: 503,
  error: "coinbase_not_configured",
  detail: "Buying through Coinbase isn't set up on this node. Nothing was bought.",
};
const MEMBERSHIP_REQUIRED: OnrampFailure = {
  status: 403,
  error: "membership_required",
  detail: "Buying here needs an active BitCorn membership. Nothing was bought.",
};
const MEMBERSHIP_TOKEN_MISSING: OnrampFailure = {
  status: 503,
  error: "membership_token_missing",
  detail:
    "BitCorn hasn't confirmed this node's membership, so Coinbase can't open. Nothing was bought. " +
    "Contact support to get this fixed.",
};
const REFUSED: OnrampFailure = {
  status: 502,
  error: "onramp_refused",
  detail:
    "Coinbase turned down BitCorn's request, and trying again won't change that. Nothing was bought. " +
    "Contact support to get this fixed.",
};
const NOT_SET_UP: OnrampFailure = {
  status: 503,
  error: "onramp_not_set_up",
  detail:
    "Buying through Coinbase isn't working on BitCorn's side. Nothing was bought. " +
    "Contact support to get this fixed.",
};

export function onrampConfigured(): boolean {
  return !!ENV.coinbaseAppId && !!ENV.coinbaseWorkerUrl;
}

/**
 * The one map from the Worker's answer to ours. `code` is null for a Worker
 * that predates the codes (its two Coinbase failures are plain text), for its
 * 404, and for an error page from Cloudflare itself. With nothing to say a
 * failure is lasting, it is a passing one.
 */
export function onrampFailureFor(
  status: number,
  code: string | null,
  refreshMayRecover = false,
): OnrampFailure {
  switch (code) {
    case "scope_insufficient":
      return MEMBERSHIP_REQUIRED;
    case "coinbase_refused":
      return REFUSED;
    case "cdp_key_unusable":
    case "service_unconfigured":
      return NOT_SET_UP;
  }
  // The gate's 401s: no Bearer, or one it won't take. If the node only failed to
  // reach the treasury for a new one, that is a passing problem.
  if (status === 401) return refreshMayRecover ? UNAVAILABLE : MEMBERSHIP_TOKEN_MISSING;
  if (status >= 500 || status === 429 || status === 408) return UNAVAILABLE;
  // 404: a Worker without the route. Any other 4xx: it won't take our request.
  return NOT_SET_UP;
}

async function askWorker(order: OnrampOrder, signal: AbortSignal): Promise<OnrampSession> {
  const [path, body] =
    order.asset === "BTC"
      ? ["/", { address: order.address }]
      : ["/base/onramp-session", { address: order.address, asset: order.asset }];
  const response = await workerFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const answer = (await response.json().catch(() => null)) as {
    sessionToken?: unknown;
    error?: unknown;
    upstream_status?: unknown;
  } | null;

  if (!response.ok) {
    const code = typeof answer?.error === "string" ? answer.error : null;
    const upstream = typeof answer?.upstream_status === "number" ? answer.upstream_status : null;
    console.error(
      `[coinbase onramp] ${order.asset}: Worker answered ${response.status} ${code ?? "(no code)"}` +
        (upstream === null ? "" : `, Coinbase ${upstream}`),
    );
    return { ok: false, failure: onrampFailureFor(response.status, code, tokenRefreshMayRecover()) };
  }
  if (typeof answer?.sessionToken !== "string" || !answer.sessionToken) {
    console.error(`[coinbase onramp] ${order.asset}: Worker answered ${response.status} without a token`);
    return { ok: false, failure: UNAVAILABLE };
  }

  const params = new URLSearchParams({
    appId: ENV.coinbaseAppId,
    sessionToken: answer.sessionToken,
    defaultNetwork: order.asset === "BTC" ? "bitcoin" : "base",
    defaultAsset: order.asset,
  });
  // Never logged or stored: the URL carries the single-use session token.
  return { ok: true, url: `https://pay.coinbase.com/buy/select-asset?${params}` };
}

/** Never throws. The caller has checked onrampConfigured(). */
export async function openOnrampSession(order: OnrampOrder): Promise<OnrampSession> {
  // The signal ends the Worker call; the race ends the wait, because a token
  // refresh inside workerFetch doesn't take the signal.
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`no answer in ${ONRAMP_SESSION_TIMEOUT_MS} ms`));
      controller.abort();
    }, ONRAMP_SESSION_TIMEOUT_MS);
  });
  try {
    return await Promise.race([askWorker(order, controller.signal), timedOut]);
  } catch (err: any) {
    console.error(`[coinbase onramp] ${order.asset}:`, err?.message ?? err);
    const notConfigured = err instanceof WorkerFetchError && err.reason === "not_configured";
    return { ok: false, failure: notConfigured ? COINBASE_NOT_CONFIGURED : UNAVAILABLE };
  } finally {
    clearTimeout(timer);
  }
}

function send(res: ServerResponse, status: number, body: object): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

export function sendOnrampFailure(res: ServerResponse, { status, error, detail }: OnrampFailure): void {
  send(res, status, { error, detail });
}

// POST /api/coinbase/onramp-session (no body)
//
// Bitcoin to this node's own on-chain wallet, for both roles: the treasury and
// members alike fund on-chain. A POST because each call makes an LND address
// and a Coinbase session, so the cross-site guard has to cover it.
//
// EVERY CALL MAKES A NEW ADDRESS, FAILED ONES INCLUDED, ON PURPOSE. LND's
// "unused" address type returns the last address handed out that nobody has
// paid yet, and on the treasury that can be a member's subscription deposit
// address (subscription/addressAllocator.ts): the purchase would be credited as
// that member's payment. A skipped address index costs nothing.
export async function handleBitcoinOnrampSession(_req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!onrampConfigured()) return sendOnrampFailure(res, COINBASE_NOT_CONFIGURED);
  let address: string;
  try {
    ({ address } = await createLndChainAddress());
  } catch (err: any) {
    console.error("[coinbase onramp] BTC: no address from LND:", err?.message ?? err);
    return sendOnrampFailure(res, {
      status: 503,
      error: "wallet_unavailable",
      detail: "Your node's Bitcoin wallet isn't answering. Nothing was bought. Try again in a minute.",
    });
  }
  const session = await openOnrampSession({ asset: "BTC", address });
  if (!session.ok) return sendOnrampFailure(res, session.failure);
  send(res, 200, { url: session.url, wallet_address: address });
}
