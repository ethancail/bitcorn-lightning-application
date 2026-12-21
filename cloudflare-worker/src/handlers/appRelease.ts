// ─── /app-release handler ───────────────────────────────────────────────
//
// The newest BitCorn Lightning release, for the app's "a newer version is
// available" notice (app-update-notice B2, design D1). Public: it says nothing
// about the caller, and every node already calls this Worker. No node calls
// GitHub; this Worker does, at most once per check window.
//
// The source is the manifest on `main` — the file the Umbrel app store clones
// (docs/RELEASE.md) — read on raw.githubusercontent.com. Its `version:` line is
// the release Umbrel offers.
//
// ─── THE 2-HOUR HOLD ────────────────────────────────────────────────────────
//
// CI pushes the release tag before the images build, so `main` can name a
// version whose images never reached ghcr.io (a red build). A node sent to it
// fails to install at 0%. So a version is reported only once this Worker has
// seen it on `main` for HOLD_MS; until then the previous reportable version
// (or nothing) is served. The hold runs from the first read that saw the
// version, not from the merge: it can only be longer than 2 hours, never shorter.
//
// Unknown or unreadable: { version: null }, and the node says nothing. The
// state key expires STATE_TTL after the last successful read, so a long GitHub
// outage ends in nothing to say rather than a stale answer forever.

import type { Env } from "../lib/types";
import { CORS_HEADERS } from "../lib/cors";

export const APP_MANIFEST_URL =
  "https://raw.githubusercontent.com/ethancail/bitcorn-lightning-application/main/bitcorn-lightning-node/umbrel-app.yml";

export const APP_RELEASE_STATE_KV_KEY = "app_release_state";
// Set after every attempt, success or failure: GitHub is read at most once per
// window, however many nodes ask.
export const APP_RELEASE_CHECKED_KV_KEY = "app_release_checked";
export const APP_RELEASE_CHECK_TTL = 1800; // 30 min
export const APP_RELEASE_STATE_TTL = 7 * 24 * 60 * 60; // 7 days after the last good read
export const APP_RELEASE_HOLD_MS = 2 * 60 * 60 * 1000; // 2 hours (design D1)
export const APP_RELEASE_FETCH_TIMEOUT_MS = 4_000;

/** What the Worker remembers between reads. */
export type AppReleaseState = {
  /** The version last read on `main`. */
  seen: string;
  /** When this Worker first read `seen` (ms since epoch). */
  first_seen_at: number;
  /** The version that had passed the hold before `seen` replaced it, if any. */
  ready: string | null;
};

/**
 * The manifest's top-level `version: "x.y.z"` line, or null when there is no
 * such line or its value is not three dot-separated numbers.
 */
export function parseManifestVersion(text: string): string | null {
  const m = /^version:\s*["']?(\d+\.\d+\.\d+)["']?\s*(?:#.*)?$/m.exec(text);
  return m ? m[1] : null;
}

/** The version to report now: `seen` once held HOLD_MS, else the last ready one. */
export function reportableVersion(state: AppReleaseState | null, nowMs: number): string | null {
  if (!state) return null;
  if (nowMs - state.first_seen_at >= APP_RELEASE_HOLD_MS) return state.seen;
  return state.ready;
}

/** The state after a successful read of `version` at `nowMs`. */
export function nextAppReleaseState(
  prev: AppReleaseState | null,
  version: string,
  nowMs: number,
): AppReleaseState {
  if (prev && prev.seen === version) return prev;
  return { seen: version, first_seen_at: nowMs, ready: reportableVersion(prev, nowMs) };
}

function parseState(raw: string | null): AppReleaseState | null {
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as Partial<AppReleaseState>;
    if (typeof s.seen !== "string" || typeof s.first_seen_at !== "number") return null;
    return { seen: s.seen, first_seen_at: s.first_seen_at, ready: typeof s.ready === "string" ? s.ready : null };
  } catch {
    return null;
  }
}

async function fetchMainVersion(): Promise<string | null> {
  try {
    const res = await fetch(APP_MANIFEST_URL, { signal: AbortSignal.timeout(APP_RELEASE_FETCH_TIMEOUT_MS) });
    if (!res.ok) {
      console.error(`[app-release] manifest read returned HTTP ${res.status}`);
      return null;
    }
    const version = parseManifestVersion(await res.text());
    if (!version) console.error("[app-release] manifest has no readable version line");
    return version;
  } catch (err) {
    console.error("[app-release] manifest read failed:", err instanceof Error ? err.message : err);
    return null;
  }
}

export async function handleAppRelease(env: Env, nowMs: number = Date.now()): Promise<Response> {
  let state = parseState(await env.PRICES_CACHE.get(APP_RELEASE_STATE_KV_KEY));

  if (!(await env.PRICES_CACHE.get(APP_RELEASE_CHECKED_KV_KEY))) {
    const version = await fetchMainVersion();
    await env.PRICES_CACHE.put(APP_RELEASE_CHECKED_KV_KEY, "1", { expirationTtl: APP_RELEASE_CHECK_TTL });
    if (version) {
      state = nextAppReleaseState(state, version, nowMs);
      // Written on every good read, so the TTL counts from the last one.
      await env.PRICES_CACHE.put(APP_RELEASE_STATE_KV_KEY, JSON.stringify(state), {
        expirationTtl: APP_RELEASE_STATE_TTL,
      });
    }
  }

  return new Response(JSON.stringify({ version: reportableVersion(state, nowMs) }), {
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}
