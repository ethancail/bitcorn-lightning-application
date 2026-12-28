// Single entry point for all API → Cloudflare Worker HTTP calls.
//
// Source of truth:
//   - bitcorn-research/specs/2026-05-11-subscription-stage-5a-jwt-fix-
//     and-member-ui.md §7
//   - bitcorn-research/decisions/2026-05-11-subscription-stage-5a-
//     architectural-deltas.md (three-category Worker auth model)
//
// Attaches the cached Bearer token (if any) to outgoing requests so
// the Worker can validate per the three-category auth model:
//
//   public         (no Bearer required)
//     /treasury-info, /recommended-peers
//   subscriber-base (any valid Bearer — payment or full)
//     POST /, /prices, /prices/corn-history, /daybreak/edition
//   tier-gated      (scope=full required)
//     /valuation/{current,history,inputs,manual/*}, /base/onramp-session
//
// The wrapper attaches the cached JWT unconditionally when one is
// available; the Worker enforces scope per-endpoint. Public endpoints
// accept a Bearer they don't need (no-op on their side); scoped
// endpoints reject if missing or under-scoped.
//
// On 401 with reason `bad_signature` or `expired`, triggers a token
// refresh and retries once with the fresh JWT. Other 401 reasons
// (bad_subject, bad_scope) don't retry — the token is structurally
// wrong, not stale. 403 (scope_insufficient) doesn't retry either —
// the member's tier doesn't have access; refreshing won't change that.
//
// Spec §7.3: "the only path Worker calls take is through this
// wrapper." Direct fetches to COINBASE_WORKER_URL elsewhere in the
// codebase should be migrated. The one intentional exception is
// tokenRefresh's bootstrap /treasury-info discovery: that call runs
// BEFORE there's a cached token to attach and would create a
// circular dependency if it routed through here.

import { ENV } from "../config/env";
import {
  getCachedTokenIfFresh,
  refreshLocalToken,
  type RefreshResult,
} from "../subscription/tokenRefresh";

export class WorkerFetchError extends Error {
  constructor(
    message: string,
    public readonly reason: "not_configured" | "transport_error",
  ) {
    super(message);
    this.name = "WorkerFetchError";
  }
}

// Rate-limit the "no cached token → trigger refresh inline" path so a
// burst of Worker calls from a token-less node doesn't hammer the
// treasury. Members in this state should hit refresh at most once per
// 30s; subsequent Worker calls within that window proceed without a
// Bearer (public endpoints succeed; gated endpoints return 401 to the
// caller, which is more informative than a generic 500).
const NO_TOKEN_REFRESH_MIN_INTERVAL_MS = 30 * 1000;
let lastNoTokenRefreshAt = 0;

// The BitCorn wallet's server checks the same tokens with a key of its own. When that key is set wrong it refuses every token,
// a new one too, and any device on the member's network can ask again and again, many at once too. So for that server a refused token is
// renewed at most this often, counted from when the refresh starts and whether or not it works. Whoever asks while it runs waits for that one.
const OTHER_WORKER_REFRESH_MIN_INTERVAL_MS = 10 * 60 * 1000;
let otherWorkerRefreshNotBefore = 0;
let otherWorkerRefresh: Promise<RefreshResult> | null = null;

/** The one refresh for that server that is running, or a new one; null when it isn't time for one. */
function refreshForOtherWorker(): Promise<RefreshResult> | null {
  if (otherWorkerRefresh) return otherWorkerRefresh;
  if (Date.now() < otherWorkerRefreshNotBefore) return null;
  otherWorkerRefreshNotBefore = Date.now() + OTHER_WORKER_REFRESH_MIN_INTERVAL_MS;
  otherWorkerRefresh = refreshInline().finally(() => { otherWorkerRefresh = null; });
  return otherWorkerRefresh;
}

// Why the last inline refresh failed; null after one that worked. Kept between
// calls because of the limit above: the next call may not try again.
let lastRefreshFailure: Extract<RefreshResult, { ok: false }> | null = null;
// Inline refreshes still waiting for an answer: until one ends, nothing says the
// treasury refused this node.
let refreshesInFlight = 0;

async function refreshInline(): Promise<RefreshResult> {
  refreshesInFlight++;
  try {
    const refresh = await refreshLocalToken();
    lastRefreshFailure = refresh.ok ? null : refresh;
    // A server that refuses the token the treasury gave just now won't take the next one either.
    if (refresh.ok) otherWorkerRefreshNotBefore = Date.now() + OTHER_WORKER_REFRESH_MIN_INTERVAL_MS;
    return refresh;
  } finally {
    refreshesInFlight--;
  }
}

/**
 * For a caller that got a 401: true when the node has no usable token only
 * because the treasury or its own LND didn't answer (a timeout, the network, a
 * 5xx) or hasn't yet, so a later try can work. False when the treasury refused
 * this node, or there is no treasury URL to ask.
 */
export function tokenRefreshMayRecover(): boolean {
  if (refreshesInFlight > 0) return true;
  const failure = lastRefreshFailure;
  if (!failure || failure.no_treasury_url) return false;
  if (failure.reason !== "denied") return true;
  const status = failure.status ?? 0;
  return status >= 500 || status === 429 || status === 408;
}

/** For a caller that got a 401: true only when the treasury itself turned this node down when it was last asked for a token. */
export function treasuryTurnedUsDown(): boolean {
  return lastRefreshFailure?.reason === "denied" && !tokenRefreshMayRecover();
}

/**
 * Performs an authenticated request against the Worker. Returns the
 * raw Response — callers handle status codes + parsing.
 *
 * Throws WorkerFetchError on:
 *   - not_configured: COINBASE_WORKER_URL env var unset
 *   - transport_error: network failure (Worker unreachable, etc.)
 *
 * Does NOT throw on HTTP-level failures (4xx, 5xx). Those come back
 * as a normal Response object that the caller inspects.
 */
export async function workerFetch(
  path: string,
  options: RequestInit = {},
  /** Another Worker of BitCorn's that takes the same token: only the BitCorn wallet's (stablecoin/bitcornWallet.ts). */
  worker: string = ENV.coinbaseWorkerUrl,
): Promise<Response> {
  if (!worker) {
    throw new WorkerFetchError(
      "COINBASE_WORKER_URL is not configured on this node",
      "not_configured",
    );
  }
  const baseUrl = worker.replace(/\/+$/, "");
  const url = `${baseUrl}${path.startsWith("/") ? path : `/${path}`}`;

  const sendOnce = async (): Promise<Response> => {
    const cached = getCachedTokenIfFresh();
    const headers: Record<string, string> = {
      ...(options.headers as Record<string, string> | undefined),
    };
    if (cached?.jwt && !headers["Authorization"] && !headers["authorization"]) {
      headers["Authorization"] = `Bearer ${cached.jwt}`;
    }
    try {
      return await fetch(url, { ...options, headers });
    } catch (err: any) {
      throw new WorkerFetchError(
        `Worker unreachable: ${err?.message ?? String(err)}`,
        "transport_error",
      );
    }
  };

  // If there's no cached token at all, try a refresh inline before the
  // first call. This handles the bootstrap case where the panel hasn't
  // yet completed a successful tokenRefresh tick but a Worker call
  // (e.g., Onramp) is happening — without this path, the call sends a
  // Bearer-less request, the Worker rejects with 401 missing, the
  // calling route returns a generic 500. Rate-limited to ≤1 refresh
  // per 30s so a burst of token-less calls doesn't hammer treasury.
  // If refresh fails (treasury unreachable, no subscription row, etc.),
  // the call proceeds without a Bearer — public endpoints succeed,
  // gated endpoints return 401 which is more informative than 500.
  if (!getCachedTokenIfFresh()) {
    const now = Date.now();
    if (now - lastNoTokenRefreshAt >= NO_TOKEN_REFRESH_MIN_INTERVAL_MS) {
      lastNoTokenRefreshAt = now;
      console.log(
        `[workerFetch] no cached token; attempting refresh before ${path}`,
      );
      const refresh = await refreshInline();
      if (!refresh.ok) {
        console.warn(
          `[workerFetch] inline refresh failed — reason=${refresh.reason}` +
            (refresh.error ? ` error=${refresh.error}` : "") +
            `; proceeding without Bearer (gated endpoints will 401)`,
        );
      }
    }
  } else {
    lastRefreshFailure = null;
  }

  let response = await sendOnce();

  // Retry-once on signature-validation failures. Other 401 reasons
  // (bad_subject, bad_scope, missing) don't benefit from a refresh —
  // the token is structurally wrong, not stale.
  if (response.status === 401) {
    const body = (await response
      .clone()
      .json()
      .catch(() => null)) as { error?: string } | null;
    const reason = body?.error ?? "";
    const other = worker !== ENV.coinbaseWorkerUrl;
    const refreshing = reason !== "bad_signature" && reason !== "expired" ? null : other ? refreshForOtherWorker() : refreshInline();
    if (refreshing) {
      console.log(
        `[workerFetch] 401 ${reason} on ${path}; refreshing token + retrying once`,
      );
      const refresh = await refreshing;
      if (refresh.ok) {
        response = await sendOnce();
      } else {
        console.warn(
          `[workerFetch] refresh on 401 ${reason} failed — reason=${refresh.reason}; returning original 401`,
        );
      }
    }
  }
  return response;
}
