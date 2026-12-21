// app-update-notice B2: does a newer BitCorn Lightning release exist than the
// one this node runs?
//
// ─── WHERE "THE LATEST" COMES FROM ──────────────────────────────────────────
//
// The Worker's public GET /app-release (cloudflare-worker/src/handlers/
// appRelease.ts), which reads the manifest on GitHub `main` and reports a
// version only after a 2-hour hold. A plain fetch, no bearer token — the same
// as tokenRefresh.ts's /treasury-info read — so it never triggers a token
// refresh. The node sends nothing about itself; it compares locally.
//
// ─── HELD IN MEMORY ─────────────────────────────────────────────────────────
//
// Read at boot and every 12 h. No migration. A 404 (a Worker without the
// route), any failure, or { version: null } means nothing to say: the value
// becomes null and neither surface mentions an update.
//
// This node's own version is ENV.appVersion, baked in by CI (null on a local
// build, which also means nothing to say).

import { ENV } from "./config/env";
import { isBelowMinimum, parseLndVersion } from "./lightning/lndVersion";

const REFRESH_INTERVAL_MS = 12 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 3000;

let latest: string | null = null;
let intervalHandle: ReturnType<typeof setInterval> | null = null;

/** The newest release the Worker reported, or null. */
export function getLatestAppRelease(): string | null {
  return latest;
}

export function resetLatestAppReleaseForTests(): void {
  latest = null;
}

/** One read of {COINBASE_WORKER_URL}/app-release. Never throws. */
export async function refreshLatestAppRelease(): Promise<void> {
  latest = await fetchLatestAppRelease();
}

async function fetchLatestAppRelease(): Promise<string | null> {
  if (!ENV.coinbaseWorkerUrl) return null;
  const url = `${ENV.coinbaseWorkerUrl.replace(/\/+$/, "")}/app-release`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    const body = (await res.json()) as { version?: unknown };
    return typeof body?.version === "string" && parseLndVersion(body.version) ? body.version : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Boot read, then every 12 h. */
export function startAppReleaseCheck(): void {
  if (intervalHandle) return;
  void refreshLatestAppRelease();
  intervalHandle = setInterval(() => void refreshLatestAppRelease(), REFRESH_INTERVAL_MS);
  intervalHandle.unref?.();
}

/**
 * The newer release's version ("1.18.51") when `latest` is above `local`, else
 * null: equal, older, or either unknown or unparseable. A whole-tuple compare
 * (lndVersion.ts), so 1.18.9 is below 1.18.10.
 */
export function newerAppRelease(local: string | null, latestRaw: string | null): string | null {
  const l = parseLndVersion(local);
  const n = parseLndVersion(latestRaw);
  if (!l || !n || !isBelowMinimum(l, n)) return null;
  return n.join(".");
}

/**
 * The member dashboard's notice body for /api/member/stats, or null when there
 * is nothing to say. The heading is the page's. ⚠ Member words: no
 * "operator", "treasury", "hub" or "channel".
 */
export function appUpdateNoticeText(local: string | null, latestRaw: string | null): string | null {
  const newer = newerAppRelease(local, latestRaw);
  if (!newer) return null;
  const runs = (parseLndVersion(local) as readonly number[]).join(".");
  return `Version ${newer} is out; this node runs ${runs}. Update BitCorn Lightning in your Umbrel's App Store.`;
}
