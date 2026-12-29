// guards: trust, protocol
// Catches: a member told that they aren't one because the key on the wallet's
// server is missing or wrong; a member whom the treasury turned down not told so;
// and each ask then fetching a new token from the treasury, which any device on the
// member's network could keep doing, one after another or many at once.
//
// Through handleRequest and the real workerFetch: the wallet's server is a stubbed
// fetch, the treasury a stubbed subscription/tokenRefresh.

import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";
import { afterAll, beforeEach, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-ticket-why-"));
process.env.DB_DIR = path.join(TMP, "db");
process.env.SECRETS_DIR = path.join(TMP, "secrets");
process.env.TREASURY_PUBKEY = "03" + "ee".repeat(32);
process.env.BITCORN_WALLET_URL = "https://wallet.test";

const token = vi.hoisted(() => ({ getCachedTokenIfFresh: vi.fn(), refreshLocalToken: vi.fn() }));
vi.mock("../subscription/tokenRefresh", async (importOriginal) => ({ ...(await importOriginal<typeof import("../subscription/tokenRefresh")>()), ...token }));

const { handleRequest } = await import("../index");
const { runMigrations } = await import("../db/migrate");
runMigrations();
const { db } = await import("../db");
db.prepare("INSERT INTO lnd_node_info (id, pubkey, network, node_role, updated_at) VALUES (1, ?, 'regtest', 'node', 0)").run("02" + "ab".repeat(32));

let hour = 0;
vi.useFakeTimers({ toFake: ["Date"] });
afterAll(() => { vi.useRealTimers(); vi.unstubAllGlobals(); fs.rmSync(TMP, { recursive: true, force: true }); });
beforeEach(() => {
  // Each test is past the limits of the one before.
  vi.setSystemTime(1_800_000_000_000 + ++hour * 3_600_000);
  token.getCachedTokenIfFresh.mockReset().mockReturnValue({ jwt: "jwt" });
  token.refreshLocalToken.mockReset().mockResolvedValue({ ok: true });
  for (const how of ["log", "warn", "error"] as const) vi.spyOn(console, how).mockImplementation(() => {});
});
const server = (status: number, error: string) => vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error }, { status })));
function why(): Promise<unknown> {
  const req: any = new PassThrough();
  Object.assign(req, { method: "POST", url: "/api/stablecoin/wallet/ticket", headers: { "content-type": "application/json" }, socket: { remoteAddress: "127.0.0.1" } });
  req.end(JSON.stringify({ for: "new_wallet" }));
  return new Promise((resolve, reject) => {
    const res: any = { setHeader() {}, getHeader() {}, writeHead() { return res; }, end(raw: string) { resolve(JSON.parse(raw).why); return res; } };
    handleRequest(req, res).catch(reject);
  });
}

it.each([
  [503, "service_unconfigured", "not_set_up"], [401, "bad_signature", "not_set_up"], [401, "malformed", "not_set_up"],
  [403, "scope_insufficient", "not_a_member"], [403, "nodes_only", "unreachable"], [500, "internal", "unreachable"], [429, "limit_member", "limit"],
])("the wallet's server says %i %s to a token the treasury gave: %s", async (status, error, said) => {
  server(status, error);
  expect(await why()).toBe(said);
  expect(vi.mocked(console.error).mock.calls.some(([line]) => String(line).includes("SUBSCRIPTION_PUBLIC_KEY"))).toBe(said === "not_set_up");
});

it("no token: only the treasury's own no is about the member", async () => {
  token.getCachedTokenIfFresh.mockReturnValue(null);
  server(401, "missing");
  token.refreshLocalToken.mockResolvedValue({ ok: false, reason: "denied", status: 402 });
  expect(await why()).toBe("not_a_member");
  vi.setSystemTime(Date.now() + 60_000);
  token.refreshLocalToken.mockResolvedValue({ ok: false, reason: "transport_error" });
  expect(await why()).toBe("unreachable");
});

it("a key that refuses every token costs the treasury one new token, and the log one line, not one for each ask", async () => {
  server(401, "bad_signature");
  for (let i = 0; i < 20; i++) await why();
  expect(token.refreshLocalToken).toHaveBeenCalledTimes(1);
  expect(vi.mocked(console.error)).toHaveBeenCalledTimes(1); // nor does it fill the log
  // Later the treasury may have a new key of its own: then a new token helps.
  vi.setSystemTime(Date.now() + 11 * 60_000);
  await why();
  expect(token.refreshLocalToken).toHaveBeenCalledTimes(2);
});

it.each([[true, "not_set_up"], [false, "unreachable"]])("many asks at once are one new token too, whether or not it can be had (%s), and none more for 10 minutes", async (ok, said) => {
  server(401, "bad_signature");
  token.refreshLocalToken.mockImplementation(async () => { await new Promise((r) => setTimeout(r, 20)); return ok ? { ok } : { ok, reason: "transport_error" }; });
  expect(new Set(await Promise.all(Array.from({ length: 50 }, why)))).toEqual(new Set([said]));
  vi.setSystemTime(Date.now() + 9 * 60_000);
  await why();
  expect(token.refreshLocalToken).toHaveBeenCalledTimes(1);
});

it("a node that had no token doesn't fetch a second one because the first is refused", async () => {
  token.getCachedTokenIfFresh.mockReturnValueOnce(null);
  server(401, "bad_signature");
  await why();
  expect(token.refreshLocalToken).toHaveBeenCalledTimes(1);
});
