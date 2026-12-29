// guards: trust
// A member's node keeps a membership token only when the treasury signed it for
// this node, and an old treasury key on the node never costs it its membership.

import fs from "fs";
import os from "os";
import path from "path";
import { exportJWK, generateKeyPair, type KeyLike } from "jose";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { makeToken } from "./__fixtures__/token";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-token-check-"));
afterAll(() => { vi.unstubAllGlobals(); fs.rmSync(TMP, { recursive: true, force: true }); });
process.env.DB_DIR = TMP;
process.env.TREASURY_PUBKEY = "02" + "11".repeat(32);
process.env.COINBASE_WORKER_URL = "https://worker.test";
delete process.env.TREASURY_API_URL;
const MEMBER = "03" + "aa".repeat(32);

const net = { info: null as object | null, token: {} as object };
vi.mock("../lightning/lnd", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lightning/lnd")>()),
  getLndInfo: async () => ({ public_key: MEMBER }) as any,
  lndSignMessage: async () => "sig",
}));

let refresh: typeof import("./tokenRefresh");
let current: { privateKey: KeyLike; publicKey: KeyLike };
let old: typeof current;
let publish: (key: KeyLike | null) => Promise<void>;

beforeAll(async () => {
  for (const m of ["log", "warn"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/treasury-info")) {
      return net.info ? new Response(JSON.stringify(net.info)) : new Response("away", { status: 503 });
    }
    if (url.endsWith("/api/subscription/token")) return new Response(JSON.stringify(net.token));
    throw new Error("not in this test");
  });
  (await import("../db/migrate")).runMigrations();
  refresh = await import("./tokenRefresh");
  current = (await generateKeyPair("EdDSA")) as typeof current;
  old = (await generateKeyPair("EdDSA")) as typeof current;
  publish = async (key) => {
    net.info = { api_url: "https://treasury.test", subscription_public_key: key && (await exportJWK(key)) };
  };
});
beforeEach(async () => {
  const { db } = await import("../db");
  db.prepare("DELETE FROM subscription_local_token").run();
});

const kept = () => refresh.getCachedToken()?.jwt;

it("a token the treasury signed for this node is kept; one for another node, signed by another key, or run out is not", async () => {
  await publish(current.publicKey);
  const good = await makeToken({ sub: MEMBER, key: current.privateKey });
  net.token = good;
  expect((await refresh.refreshLocalToken()).ok).toBe(true);

  for (const bad of [
    await makeToken({ sub: "03" + "bb".repeat(32), key: current.privateKey }),
    await makeToken({ sub: MEMBER, key: old.privateKey, scope: "full" }),
    await makeToken({ sub: MEMBER, key: current.privateKey, exp: 1_000 }),
    { ...good, jwt: "h.p.s" },
  ]) {
    net.token = bad;
    expect(await refresh.refreshLocalToken()).toMatchObject({ ok: false, reason: "transport_error" });
    expect(kept()).toBe(good.jwt);
  }

  // What is kept is what the token says, not what was said beside it.
  net.token = { ...good, scope: "full", expires_at_sec: 4_000_000_000 };
  await refresh.refreshLocalToken();
  expect(refresh.getCachedToken()).toMatchObject({ scope: "payment", expires_at: good.expires_at_sec * 1000 });
});

it("the treasury has a new key and the node only the old one: no lockout", async () => {
  await publish(old.publicKey);
  net.token = await makeToken({ sub: MEMBER, key: old.privateKey });
  await refresh.refreshLocalToken();
  (await import("./tokenRefresh")).keepTreasuryUrl("https://treasury.test");
  const renewed = await makeToken({ sub: MEMBER, key: current.privateKey });
  net.token = renewed;

  // The Worker is away: the old key says nothing about the new token.
  net.info = null;
  expect((await refresh.refreshLocalToken()).ok).toBe(true);
  expect(kept()).toBe(renewed.jwt);
  // Not even then one made for another node.
  net.token = await makeToken({ sub: "03" + "bb".repeat(32) });
  expect((await refresh.refreshLocalToken()).ok).toBe(false);

  // The Worker is back and names the new key.
  await publish(current.publicKey);
  net.token = renewed;
  expect((await refresh.refreshLocalToken()).ok).toBe(true);
});
