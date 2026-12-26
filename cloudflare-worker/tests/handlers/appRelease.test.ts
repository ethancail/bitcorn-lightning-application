// guards: logic
// catches: a release reported before its 2-hour hold ends, or the manifest's version line misread
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  APP_MANIFEST_URL,
  APP_RELEASE_CHECKED_KV_KEY,
  APP_RELEASE_HOLD_MS,
  APP_RELEASE_STATE_KV_KEY,
  handleAppRelease,
  parseManifestVersion,
} from "../../src/handlers/appRelease";
import type { Env } from "../../src/lib/types";

// The head of bitcorn-lightning-node/umbrel-app.yml as it stands at 1.18.50,
// with the version swapped in.
function manifest(version: string): string {
  return [
    "manifestVersion: 1",
    "",
    "id: bitcorn-lightning-node",
    "name: BitCorn Lightning",
    `version: "${version}"`,
    "port: 3200",
    "releaseNotes: >",
    // An indented line in a note that looks like a version line: never read.
    "  version: 9.9.9",
  ].join("\n");
}

function mockKV(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    store,
    async get(key: string) { return store.get(key) ?? null; },
    async put(key: string, value: string) { store.set(key, value); },
  };
}

function envWith(kv: ReturnType<typeof mockKV>): Env {
  return { PRICES_CACHE: kv as unknown as KVNamespace } as unknown as Env;
}

const T0 = Date.UTC(2026, 11, 21, 15, 0, 0);
let fetchSpy: MockInstance<typeof fetch>;

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch");
  fetchSpy.mockImplementation(async () => new Response(manifest("1.18.51"), { status: 200 }));
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function versionAt(kv: ReturnType<typeof mockKV>, nowMs: number): Promise<string | null> {
  // A new check window each time, so every call reads main.
  kv.store.delete(APP_RELEASE_CHECKED_KV_KEY);
  const body = (await (await handleAppRelease(envWith(kv), nowMs)).json()) as { version: string | null };
  return body.version;
}

describe("/app-release — the 2-hour hold", () => {
  it("refuse: a version new on main is not reported inside the hold; the previous release is", async () => {
    // 1.18.50 was first read a day ago and has long passed its hold.
    const kv = mockKV({
      [APP_RELEASE_STATE_KV_KEY]: JSON.stringify({ seen: "1.18.50", first_seen_at: T0 - 86_400_000, ready: null }),
    });

    expect(await versionAt(kv, T0)).toBe("1.18.50");
    expect(String(fetchSpy.mock.calls[0][0])).toBe(APP_MANIFEST_URL);
    expect(await versionAt(kv, T0 + APP_RELEASE_HOLD_MS - 1)).toBe("1.18.50");
  });

  it("permit: once the new version has been on main for 2 hours, it is reported", async () => {
    const kv = mockKV();

    expect(await versionAt(kv, T0)).toBeNull();
    expect(await versionAt(kv, T0 + APP_RELEASE_HOLD_MS)).toBe("1.18.51");
  });
});

describe("parseManifestVersion", () => {
  it("permit: reads the top-level version line, not manifestVersion or an indented mention", () => {
    expect(parseManifestVersion(manifest("1.18.50"))).toBe("1.18.50");
  });

  it("refuse: a version that is not three numbers, or no version line, reads as nothing", () => {
    expect(parseManifestVersion(manifest("1.18"))).toBeNull();
    expect(parseManifestVersion("manifestVersion: 1\nname: BitCorn Lightning\n")).toBeNull();
  });
});
