// Local entitlement-token cache + refresh scheduler.
//
// Source of truth:
//   - bitcorn-research/specs/2026-05-08-member-subscription.md §6.4
//   - bitcorn-research/specs/2026-05-11-subscription-stage-5a-jwt-fix-
//     and-member-ui.md §4.2, §8 (cache the treasury public key, boot
//     exp-backoff retry)
//
// Every node (treasury or member) keeps a single JWT in
// `subscription_local_token`. The refresh loop runs every ~12h —
// overlapping the 24h token validity halfway, so a temporary
// treasury-unreachable window does not immediately invalidate the
// node's cached token.
//
// On member nodes, every successful /treasury-info fetch also caches
// the treasury's Ed25519 public-key JWK alongside the token. The cache
// is the source of truth for member-side JWT validation (jwtVerify.ts
// reads it). Treasury nodes never write the JWK columns — they have
// the local keypair file and don't need a cache.
//
// After a failed try, at a start or later, the node tries again until one works:
// after a start at 30 s and 2 min, then about every 10 minutes. The 12h wait only
// ever follows a success. Self-heal-driven refreshes
// (jwtVerify.ts on bad_signature) and operator-driven force-refreshes
// route through the same forceTreasuryInfoFetch() entry point, which
// is rate-limited to ≤1/30s.

import { db } from "../db";
import { ENV } from "../config/env";
import { PORTS } from "../config/ports";
import { getLndInfo, lndSignMessage } from "../lightning/lnd";
import { getNodeInfo } from "../api/read";
import { getMemberProfile } from "../profile/profileStore";
import { CHALLENGE_PREFIX, buildNameSignedString } from "./challengeGrammar";
import { recordMemberNameStatus } from "./memberName";
import { SIGN_UPS_FULL } from "./signUpLimit";

const REFRESH_INTERVAL_MS = 12 * 60 * 60 * 1000;
const INITIAL_DELAY_MS = 10 * 1000;
const WORKER_DISCOVERY_TIMEOUT_MS = 3000;
// The treasury's side of POST /api/subscription/token makes at most three LND
// calls of 3 s each (LND_FAST_CALL_TIMEOUT_MS), so this outlasts them. A refresh
// can run inside a member's click (lib/workerFetch.ts), which must not hang.
const TOKEN_REQUEST_TIMEOUT_MS = 10_000;

// The first two waits after a failed try at a start; every later one is about ten
// minutes. "About": up to a minute either way, so that nodes which lost BitCorn at
// the same moment don't all come back at the same moment.
const BOOT_RETRY_DELAYS_MS = [
  30 * 1000,         // +30s
  2 * 60 * 1000,     // +2min
];
const RETRY_INTERVAL_MS = 10 * 60 * 1000;
const RETRY_SPREAD_MS = 60 * 1000;

// Rate-limit window for forceTreasuryInfoFetch() (spec §4.4: ≤1
// self-heal-driven fetch per 30 seconds, to prevent stampede if many
// requests with the same stale token hit member-side validation in
// close succession).
const TREASURY_INFO_FETCH_MIN_INTERVAL_MS = 30 * 1000;

let pendingTimer: ReturnType<typeof setTimeout> | null = null;
let schedulerRunning = false;
let bootRetryIdx = 0;
// Set while the treasury's last answer was that this hour's places for new
// members are used up (its signUpLimit.ts).
let waitingForAPlace = false;
let lastTreasuryInfoFetchAt = 0;
let inFlightTreasuryInfoFetch: Promise<TreasuryInfo | null> | null = null;
// Module-level cache of the most-recent successful api_url discovery
// (member nodes only — treasury hits localhost). Populated by refresh
// ticks and self-heal fetches. The member-side status proxy reads
// this synchronously so it doesn't need to fire its own /treasury-info
// per status poll (15s cadence vs 12h refresh + on-demand self-heal).
//
// Cache staleness: if the refresh scheduler has been failing for
// multiple cycles, the cached URL may be silently wrong (treasury
// moved, env-var changed on the operator side, etc.). After
// CACHED_BASE_STALE_THRESHOLD_MS without a successful re-validation,
// getResolvedTreasuryBaseUrl falls back to the last address where the
// treasury proved itself (treasury_api_url), or to null, so the proxy
// surfaces a clean 503 instead of forwarding to a possibly-defunct endpoint.
let cachedResolvedTreasuryBase: string | null = null;
let cachedResolvedTreasuryBaseAt = 0;
const CACHED_BASE_STALE_THRESHOLD_MS = 24 * 60 * 60 * 1000; // 2 refresh cycles

interface TreasuryInfo {
  api_url: string | null;
  subscription_public_key: object | null;
}

/**
 * Fetches the Worker's /treasury-info endpoint and returns both
 * publishable fields. Returns null on any failure (Worker unreachable,
 * malformed response, etc.). The caller decides what to do with the
 * absence — typically use cached values if any, error otherwise.
 *
 * The Worker URL is the existing COINBASE_WORKER_URL — same Worker the
 * rest of the app already targets. If COINBASE_WORKER_URL is unset the
 * member can't discover anything; in practice every deployed install
 * has it set (it's required for the Coinbase Onramp feature).
 */
async function fetchTreasuryInfoFromWorker(): Promise<TreasuryInfo | null> {
  if (!ENV.coinbaseWorkerUrl) return null;
  const url = `${ENV.coinbaseWorkerUrl.replace(/\/+$/, "")}/treasury-info`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WORKER_DISCOVERY_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      api_url?: string | null;
      subscription_public_key?: object | null;
    };
    // HTTPS only when the WORKER supplies the URL (treasury-price-trust spec
    // §3.5, ruling 2). An operator-set TREASURY_API_URL stays unrestricted —
    // development and the treasury's own loopback use http:// — and never
    // reaches this function.
    const apiUrlCandidate = body?.api_url;
    const apiUrl =
      typeof apiUrlCandidate === "string" && /^https:\/\//i.test(apiUrlCandidate)
        ? apiUrlCandidate
        : null;
    const subKey =
      body?.subscription_public_key && typeof body.subscription_public_key === "object"
        ? body.subscription_public_key
        : null;
    return { api_url: apiUrl, subscription_public_key: subKey };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Forces a /treasury-info re-fetch and updates the cache columns on
 * the `subscription_local_token` singleton row. Used by jwtVerify.ts
 * on bad_signature (self-heal) and could be called from operator-
 * driven "refresh now" flows in Stage 5a.2.
 *
 * Rate-limited to ≤1 fetch per 30s. Coalesces concurrent callers onto
 * a single in-flight Promise so a burst of bad_signature errors does
 * not produce a burst of Worker requests.
 *
 * Returns the fetched info on success, or null if rate-limited /
 * Worker unreachable. Members fall back to cached values; never
 * throws.
 */
export async function forceTreasuryInfoFetch(): Promise<TreasuryInfo | null> {
  if (inFlightTreasuryInfoFetch) return inFlightTreasuryInfoFetch;
  const now = Date.now();
  if (now - lastTreasuryInfoFetchAt < TREASURY_INFO_FETCH_MIN_INTERVAL_MS) {
    return null;
  }
  lastTreasuryInfoFetchAt = now;
  const promise = (async () => {
    try {
      const info = await fetchTreasuryInfoFromWorker();
      if (info?.subscription_public_key) {
        persistTreasuryPublicKey(JSON.stringify(info.subscription_public_key));
      }
      return info;
    } finally {
      inFlightTreasuryInfoFetch = null;
    }
  })();
  inFlightTreasuryInfoFetch = promise;
  return promise;
}

/**
 * Writes the treasury public-key JWK string to the cache columns. The
 * row may not exist yet on a member node that hasn't completed its
 * first /token refresh; in that case we lazily insert a placeholder
 * with the JWK only. tokenRefresh's mint path will replace this row's
 * jwt/scope/etc. fields when it next succeeds.
 *
 * subscription_local_token has NOT NULL constraints on jwt/scope/etc.
 * For the JWK-only placeholder we use sentinel values that the cache-
 * fresh check (getCachedTokenIfFresh) rejects — `expires_at: 0` makes
 * the placeholder appear expired so no caller treats it as a usable
 * token.
 */
function persistTreasuryPublicKey(jwkString: string): void {
  const now = Date.now();
  const existing = db
    .prepare(`SELECT id FROM subscription_local_token WHERE id = 1`)
    .get();
  if (existing) {
    db.prepare(
      `UPDATE subscription_local_token
       SET treasury_public_key_jwk = ?,
           treasury_info_fetched_at = ?,
           updated_at = ?
       WHERE id = 1`,
    ).run(jwkString, now, now);
  } else {
    db.prepare(
      `INSERT INTO subscription_local_token
         (id, member_pubkey, jwt, scope, issued_at, expires_at,
          fetched_at, updated_at, treasury_public_key_jwk,
          treasury_info_fetched_at)
       VALUES (1, '', '', 'payment', 0, 0, 0, ?, ?, ?)`,
    ).run(now, jwkString, now);
  }
}

/** The last address where the treasury proved itself, or null. */
function getKeptTreasuryUrl(): string | null {
  const row = db.prepare("SELECT treasury_api_url FROM subscription_local_token WHERE id = 1").get() as
    | { treasury_api_url: string | null }
    | undefined;
  return row?.treasury_api_url ?? null;
}

/**
 * Keeps an address the Worker named, for when it gives no answer. The one caller is the
 * verifying fetch (memberStatusClient.ts), after an answer from that address passed
 * the check against the treasury key in the release: an address where the treasury
 * doesn't answer never replaces one where it did. That is all it shows, so whatever
 * is read from a kept address is checked like the rest.
 */
export function keepTreasuryUrl(url: string): void {
  if (ENV.treasuryApiUrl || url === getKeptTreasuryUrl()) return;
  db.prepare("UPDATE subscription_local_token SET treasury_api_url = ? WHERE id = 1").run(url);
}

/** True while this node, which has no membership yet, waits for one of the treasury's hourly places. */
export function isWaitingForAPlace(): boolean {
  return waitingForAPlace;
}

/**
 * Synchronous read of the resolved treasury base URL. Precedence
 * mirrors refreshLocalToken():
 *   1. ENV.treasuryApiUrl (operator override; never goes stale)
 *   2. cached value from the most-recent successful /treasury-info
 *      discovery (member nodes), invalidated after 24h of no
 *      re-validation
 *   3. the kept address (getKeptTreasuryUrl): after a start, before the
 *      first refresh, and while the Worker is away. Whoever reads a status
 *      from it still checks the signature.
 *
 * Returns null on member nodes that have neither.
 *
 * Used by the member-side status proxy (statusHandler.ts).
 */
export function getResolvedTreasuryBaseUrl(): string | null {
  if (ENV.treasuryApiUrl) return ENV.treasuryApiUrl;
  if (cachedResolvedTreasuryBase && Date.now() - cachedResolvedTreasuryBaseAt <= CACHED_BASE_STALE_THRESHOLD_MS) {
    return cachedResolvedTreasuryBase;
  }
  return getKeptTreasuryUrl();
}

export interface CachedToken {
  member_pubkey: string;
  jwt: string;
  scope: "full" | "payment";
  issued_at: number;
  expires_at: number;
  fetched_at: number;
}

export function getCachedToken(): CachedToken | null {
  const row = db
    .prepare(
      `SELECT member_pubkey, jwt, scope, issued_at, expires_at, fetched_at
       FROM subscription_local_token WHERE id = 1`,
    )
    .get() as CachedToken | undefined;
  if (!row) return null;
  // Placeholder rows (JWK-only) have empty jwt — skip them.
  if (!row.jwt) return null;
  return row;
}

/**
 * Returns the cached JWT if it's present and not yet expired. The
 * `validityBufferSec` gives the caller room to detect imminent
 * expiry and refuse to send a stale token mid-flight; default 60s.
 *
 * Unit note: `expires_at` is stored in milliseconds (see persist site
 * around line 394: `payload.expires_at_sec * 1000`), so the comparison
 * works in ms and the seconds-denominated buffer is multiplied. This
 * matches the convention used by the refresh-loop callback below
 * (line ~508), which also reads `expires_at` as ms.
 */
export function getCachedTokenIfFresh(
  validityBufferSec = 60,
): CachedToken | null {
  const tok = getCachedToken();
  if (!tok) return null;
  const nowMs = Date.now();
  if (tok.expires_at - nowMs <= validityBufferSec * 1000) return null;
  return tok;
}

interface RefreshOk {
  ok: true;
  cached: CachedToken;
  scope: "full" | "payment";
}

interface RefreshDenied {
  ok: false;
  reason: "denied" | "transport_error" | "lnd_unavailable";
  status?: number;
  body?: unknown;
  error?: string;
  /** A transport_error with no treasury URL to ask, which only a configuration
   *  change ends. The others can clear by themselves. */
  no_treasury_url?: true;
}

export type RefreshResult = RefreshOk | RefreshDenied;

/**
 * Runs a single refresh attempt: builds a signed challenge, posts to the
 * treasury's /api/subscription/token (on the treasury itself, to this node's
 * own), persists the JWT on success.
 * Never throws — failures return a structured `RefreshDenied`.
 *
 * Also caches the treasury public-key JWK when /treasury-info is
 * fetched as part of resolving the base URL (member-node path).
 */
export async function refreshLocalToken(): Promise<RefreshResult> {
  let info: Awaited<ReturnType<typeof getLndInfo>>;
  try {
    info = await getLndInfo();
  } catch (err: any) {
    return { ok: false, reason: "lnd_unavailable", error: err?.message ?? String(err) };
  }
  const localPubkey = (info.public_key ?? "").toLowerCase();
  if (!localPubkey || !/^[0-9a-f]{66}$/.test(localPubkey)) {
    return { ok: false, reason: "lnd_unavailable", error: "local pubkey unavailable" };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const challenge = `${CHALLENGE_PREFIX}${localPubkey}:${nowSec}`;

  let signature: string;
  try {
    signature = await lndSignMessage(challenge);
  } catch (err: any) {
    return { ok: false, reason: "lnd_unavailable", error: err?.message ?? String(err) };
  }

  // This node's own Bitcorn-level name, under a SECOND signature bound to this
  // challenge (D8; spec 2026-09-25-member-name-signed-transport §4). Read
  // through getNodeInfo().pubkey — member_profile's key, as LND returned it —
  // not the lowercased localPubkey (§2 Q2). On the treasury signOwnName returns
  // null, so its self-refresh sends no name.
  // Sent as stored: the name route already normalized it. ⚠ If reading or
  // signing fails, the token is still requested — without the name.
  const named = await signOwnName(challenge);

  // Resolve the base URL for the /token endpoint. Precedence:
  //  1. Operator-set TREASURY_API_URL env on this node (operator
  //     override always wins; useful for non-standard topologies).
  //  2. If this IS the treasury node (localPubkey === treasuryPubkey),
  //     hit localhost — the /token endpoint's self-mint carve-out
  //     issues a full-scope token without a network roundtrip.
  //  3. Otherwise (member node, env unset), discover via the Worker's
  //     /treasury-info endpoint. This is the production distribution
  //     path: the treasury operator sets the URL once via `wrangler
  //     secret put TREASURY_API_URL`, all members discover it without
  //     per-node SSH. The same fetch also returns the treasury Ed25519
  //     public-key JWK, which we cache for member-side JWT validation.
  //  4. If the Worker gives no answer, the last address where the treasury proved
  //     itself (getKeptTreasuryUrl).
  //  5. Otherwise return a transport_error and let the next try retry.
  let baseUrl: string | null = null;
  let discoveryAnswered = false;
  // The treasury's key as the Worker names it now, for the check of the token below.
  let namedKey: object | null = null;
  const onTreasury =
    !!ENV.treasuryPubkey && localPubkey === ENV.treasuryPubkey.toLowerCase();
  if (ENV.treasuryApiUrl) {
    baseUrl = ENV.treasuryApiUrl;
  } else if (onTreasury) {
    baseUrl = `http://127.0.0.1:${PORTS.userApi}`;
  } else {
    const treasuryInfo = await fetchTreasuryInfoFromWorker();
    if (treasuryInfo) {
      discoveryAnswered = true;
      lastTreasuryInfoFetchAt = Date.now();
      if (treasuryInfo.subscription_public_key) {
        persistTreasuryPublicKey(JSON.stringify(treasuryInfo.subscription_public_key));
        namedKey = treasuryInfo.subscription_public_key;
      }
      if (treasuryInfo.api_url) {
        baseUrl = treasuryInfo.api_url;
      }
    } else {
      baseUrl = getKeptTreasuryUrl();
    }
  }
  // Cache the resolved URL for synchronous reads by the member-side
  // status proxy (statusHandler.ts). Members poll status every 15s;
  // re-running /treasury-info per poll would be wasteful when refresh
  // already discovers it on its 12h cadence. We also stamp the cache
  // timestamp so getResolvedTreasuryBaseUrl can invalidate stale
  // entries (refreshes failing for 2+ cycles).
  if (baseUrl && !onTreasury) {
    cachedResolvedTreasuryBase = baseUrl;
    cachedResolvedTreasuryBaseAt = Date.now();
  }
  if (!baseUrl) {
    return {
      ok: false,
      reason: "transport_error",
      error:
        "treasury API URL not configured. Set TREASURY_API_URL on this node, " +
        "or have the treasury operator publish it via `wrangler secret put " +
        "TREASURY_API_URL` so members can discover it via /treasury-info.",
      ...(discoveryAnswered || !ENV.coinbaseWorkerUrl ? { no_treasury_url: true as const } : {}),
    };
  }
  const url = `${baseUrl.replace(/\/+$/, "")}/api/subscription/token`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        named
          ? { challenge, signature, name: named.name, name_signature: named.name_signature }
          : { challenge, signature },
      ),
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    });
  } catch (err: any) {
    return { ok: false, reason: "transport_error", error: err?.message ?? String(err) };
  }

  const body = await res.json().catch(() => null);
  waitingForAPlace = res.status === 429 && (body as { error?: unknown } | null)?.error === SIGN_UPS_FULL;
  if (!res.ok) {
    return { ok: false, reason: "denied", status: res.status, body };
  }
  // A 200 whose body was cut off, by the limit above or by the network.
  if (body === null) {
    return { ok: false, reason: "transport_error", error: "the treasury's answer was cut off" };
  }
  // Kept only if it is the treasury's word for this node; what is kept is what the
  // token itself says. The treasury asks itself, so it has nothing to check.
  // Refused, the token held so far stays, and the next try is minutes away.
  const payload = body as {
    jwt: string;
    scope: "full" | "payment";
    issued_at_sec: number;
    expires_at_sec: number;
  };
  if (!onTreasury) {
    try {
      const { checkIssuedToken } = await import("./jwtVerify");
      const claims = await checkIssuedToken(payload.jwt, localPubkey, namedKey);
      payload.scope = claims.scope;
      payload.issued_at_sec = claims.iat;
      payload.expires_at_sec = claims.exp;
    } catch (err: any) {
      return {
        ok: false,
        reason: "transport_error",
        error: `the token in the treasury's answer was not kept: ${err?.message ?? String(err)}`,
      };
    }
  }

  const fetchedAt = Date.now();
  const upsert = db.prepare(
    `INSERT INTO subscription_local_token
       (id, member_pubkey, jwt, scope, issued_at, expires_at, fetched_at, updated_at)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       member_pubkey = excluded.member_pubkey,
       jwt = excluded.jwt,
       scope = excluded.scope,
       issued_at = excluded.issued_at,
       expires_at = excluded.expires_at,
       fetched_at = excluded.fetched_at,
       updated_at = excluded.updated_at`,
  );
  upsert.run(
    localPubkey,
    payload.jwt,
    payload.scope,
    payload.issued_at_sec * 1000,
    payload.expires_at_sec * 1000,
    fetchedAt,
    fetchedAt,
  );

  // What the treasury said about the name (D8 call 8), recorded only if a
  // name was sent. The body came through an erased cast, so name_status is
  // validated inside; missing or unknown records nothing. A failure here is
  // logged and dropped — the token above is already stored.
  if (named) {
    try {
      recordMemberNameStatus(named.profilePubkey, named.name, (body as { name_status?: unknown } | null)?.name_status);
    } catch (err: any) {
      console.warn("[subscription-token] name_status not recorded:", err?.code ?? "internal_error");
    }
  }

  // A new address: one checked status read, which keeps it if the treasury is
  // there (keepTreasuryUrl). Nobody waits for it, and it never throws.
  if (!ENV.treasuryApiUrl && !onTreasury && baseUrl !== getKeptTreasuryUrl()) {
    void import("./memberStatusClient").then((m) => m.fetchLocalSubscriptionStatus()).catch(() => {});
  }

  return {
    ok: true,
    scope: payload.scope,
    cached: {
      member_pubkey: localPubkey,
      jwt: payload.jwt,
      scope: payload.scope,
      issued_at: payload.issued_at_sec * 1000,
      expires_at: payload.expires_at_sec * 1000,
      fetched_at: fetchedAt,
    },
  };
}

/**
 * The local node's stored Bitcorn-level name and its signature over
 * buildNameSignedString(challenge, name), or null when there is no name, this
 * node is the treasury (it never names itself to itself), or anything fails. Never throws: the name must never cost the token.
 */
async function signOwnName(
  challenge: string,
): Promise<{ name: string; name_signature: string; profilePubkey: string } | null> {
  try {
    const profilePubkey = getNodeInfo()?.pubkey;
    if (!profilePubkey) return null;
    if (profilePubkey.toLowerCase() === ENV.treasuryPubkey.toLowerCase()) return null;
    const name = getMemberProfile(profilePubkey)?.bitcorn_name;
    if (!name) return null;
    const name_signature = await lndSignMessage(buildNameSignedString(challenge, name));
    return { name, name_signature, profilePubkey };
  } catch {
    return null;
  }
}

export function startTokenRefreshScheduler(): void {
  if (schedulerRunning) return;
  console.log(
    `[subscription-token] refresh scheduler starting — initial delay ${INITIAL_DELAY_MS}ms, interval ${REFRESH_INTERVAL_MS}ms`,
  );
  schedulerRunning = true;
  bootRetryIdx = 0;
  // Schedule the first attempt; the chain manages itself from there.
  pendingTimer = setTimeout(runScheduledAttempt, INITIAL_DELAY_MS);
}

/** 12 h after a try that worked, sooner after one that didn't. */
function nextDelayMs(ok: boolean): number {
  if (ok) {
    bootRetryIdx = BOOT_RETRY_DELAYS_MS.length;
    return REFRESH_INTERVAL_MS;
  }
  return BOOT_RETRY_DELAYS_MS[bootRetryIdx++] ?? RETRY_INTERVAL_MS + (Math.random() * 2 - 1) * RETRY_SPREAD_MS;
}

async function runScheduledAttempt(): Promise<void> {
  pendingTimer = null;
  let ok = false;
  try {
    const result = await refreshLocalToken();
    logRefreshResult(result);
    ok = result.ok;
  } catch (err: any) {
    console.warn("[subscription-token] refresh threw:", err?.message ?? err);
  }
  // Stopped while the try was under way.
  if (!schedulerRunning) return;
  const delay = nextDelayMs(ok);
  if (!ok) console.log(`[subscription-token] trying again in ${Math.round(delay / 1000)}s`);
  pendingTimer = setTimeout(runScheduledAttempt, delay);
}

export function stopTokenRefreshScheduler(): void {
  schedulerRunning = false;
  if (pendingTimer != null) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
}

function logRefreshResult(r: RefreshResult): void {
  if (r.ok) {
    console.log(
      `[subscription-token] refresh ok — scope=${r.scope}, expires_in=${Math.floor(
        (r.cached.expires_at - Date.now()) / 1000,
      )}s`,
    );
  } else {
    console.warn(
      `[subscription-token] refresh failed — reason=${r.reason}${
        r.status ? ` status=${r.status}` : ""
      }${r.error ? ` error=${r.error}` : ""}`,
    );
  }
}
