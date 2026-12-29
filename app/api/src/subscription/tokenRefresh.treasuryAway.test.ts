// guards: trust, logic
// What a member's node does while the Worker or the treasury can't be reached.
// catches: a membership that runs out in a Worker outage, an address kept where the
// treasury never proved itself, and a node that stops asking for half a day.

import fs from "fs";
import os from "os";
import path from "path";
import type Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { makeToken } from "./__fixtures__/token";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-treasury-away-"));
const TREASURY = "02" + "11".repeat(32);
const MEMBER = "03" + "aa".repeat(32);
process.env.DB_DIR = TMP;
process.env.TREASURY_PUBKEY = TREASURY;
process.env.COINBASE_WORKER_URL = "https://worker.test";
delete process.env.TREASURY_API_URL;

const net = vi.hoisted(() => ({
  signer: "",
  /** What the Worker names, or null when it doesn't answer. */
  named: null as string | null,
  /** The treasury's answer to a token request, or null when it doesn't answer. */
  token: null as { status: number; body: object } | null,
  tokenAsks: [] as Array<{ base: string; at: number }>,
}));
vi.mock("../lightning/lnd", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lightning/lnd")>()),
  getLndInfo: async () => ({ public_key: MEMBER }) as any,
  lndSignMessage: async () => "sig",
  lndVerifyMessage: async () => net.signer,
}));

let refresh: typeof import("./tokenRefresh");
let status: typeof import("./memberStatusClient");
let db: Database.Database;

const GOOD = { status: 200, body: await makeToken({ sub: MEMBER, exp: 4_000_000_000 }) };
const DAY = 24 * 60 * 60 * 1000;

beforeAll(async () => {
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "https://worker.test/treasury-info") {
      if (!net.named) return new Response("error code: 1027", { status: 429 });
      return new Response(JSON.stringify({ api_url: net.named, subscription_public_key: null }));
    }
    if (url.endsWith("/api/subscription/status")) {
      return new Response(JSON.stringify({ applicable: false, reason: "no_channel" }), {
        headers: { "X-Bitcorn-Status-Signature": "y".repeat(104) },
      });
    }
    net.tokenAsks.push({ base: new URL(url).origin, at: Date.now() });
    if (!net.token) throw new Error("connect ECONNREFUSED");
    return new Response(JSON.stringify(net.token.body), { status: net.token.status });
  });
  (await import("../db/migrate")).runMigrations();
  ({ db } = await import("../db"));
  refresh = await import("./tokenRefresh");
  status = await import("./memberStatusClient");
  db.prepare("INSERT INTO lnd_node_info (id, pubkey, network, node_role, updated_at) VALUES (1, ?, 'regtest', 'member', 0)").run(MEMBER);
});
afterAll(() => {
  vi.unstubAllGlobals();
  fs.rmSync(TMP, { recursive: true, force: true });
});
beforeEach(() => {
  db.prepare("DELETE FROM subscription_local_token").run();
  Object.assign(net, { signer: TREASURY, named: "https://treasury.test", token: GOOD, tokenAsks: [] });
});
afterEach(() => {
  refresh.stopTokenRefreshScheduler();
  vi.useRealTimers();
});

const kept = () =>
  (db.prepare("SELECT treasury_api_url AS url FROM subscription_local_token").get() as { url: string | null } | undefined)?.url;
const lastAsked = () => net.tokenAsks[net.tokenAsks.length - 1]?.base;

it("the Worker is away: the token comes from the address where the treasury last proved itself", async () => {
  await refresh.refreshLocalToken();
  await vi.waitFor(() => expect(kept()).toBe("https://treasury.test"));

  // Another address, where the answers aren't signed by the treasury.
  Object.assign(net, { named: "https://other.test", signer: "02" + "ee".repeat(32) });
  await refresh.refreshLocalToken();
  expect((await status.fetchLocalSubscriptionStatus()).ok).toBe(false);
  expect(kept()).toBe("https://treasury.test");

  // The Worker answers and names no address it may: that isn't being away.
  net.named = "http://plain.test";
  expect(await refresh.refreshLocalToken()).toMatchObject({ ok: false, no_treasury_url: true });

  net.named = null;
  expect((await refresh.refreshLocalToken()).ok).toBe(true);
  expect(lastAsked()).toBe("https://treasury.test");
});

it("long after the Worker last answered, the membership is still read from the kept address", async () => {
  await refresh.refreshLocalToken();
  await vi.waitFor(() => expect(kept()).toBe("https://treasury.test"));
  vi.useFakeTimers({ now: Date.now() + 3 * DAY, toFake: ["Date"] });
  expect(refresh.getResolvedTreasuryBaseUrl()).toBe("https://treasury.test");
});

it("after a failed try, at a start and later, it asks about every 10 minutes until one works", async () => {
  vi.useFakeTimers();
  const MIN = 60_000;
  net.token = null;
  refresh.startTokenRefreshScheduler();
  await vi.advanceTimersByTimeAsync(3 * 60 * MIN);
  const gaps = net.tokenAsks.slice(1).map((a, i) => a.at - net.tokenAsks[i].at).slice(2);
  expect(gaps.length).toBeGreaterThan(12);
  expect(Math.max(...gaps)).toBeLessThanOrEqual(11 * MIN);
  expect(Math.min(...gaps)).toBeGreaterThanOrEqual(9 * MIN);

  // One works: the next is 12 hours on. That one fails, and the next is soon again.
  net.token = GOOD;
  await vi.advanceTimersByTimeAsync(11 * MIN);
  net.tokenAsks = [];
  net.token = null;
  await vi.advanceTimersByTimeAsync(11.7 * 60 * MIN);
  expect(net.tokenAsks).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(40 * MIN);
  expect(net.tokenAsks.length).toBeGreaterThanOrEqual(2);
});

it("a new node told to wait for a place says so, until it is let in", async () => {
  net.token = { status: 429, body: { error: "sign_ups_full" } };
  await refresh.refreshLocalToken();
  expect(refresh.isWaitingForAPlace()).toBe(true);
  net.token = GOOD;
  await refresh.refreshLocalToken();
  expect(refresh.isWaitingForAPlace()).toBe(false);
});
