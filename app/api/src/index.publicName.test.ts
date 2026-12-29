// guards: trust
// Catches: a caller on a public name reaching more than the three member paths.
// Port 3101 has no caller authentication, so this check is what keeps the
// treasury's admin and contact routes off its public tunnel (membership-02) and
// a DNS-rebound web page off every node's reads (routes-2; security swarm
// 2026-12-21). And a member's node answering such a caller with its own token.

import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";
import type http from "http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-public-name-test-"));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
process.env.DB_DIR = path.join(TMP, "db");
process.env.SECRETS_DIR = path.join(TMP, "secrets");

// /subscription/status knows the treasury by this pubkey, not by node_role.
const TREASURY = "03" + "cd".repeat(32);
process.env.TREASURY_PUBKEY = TREASURY;
const PEER = "02" + "ab".repeat(32);
const NOT_SERVED = { status: 421, body: { error: "host_not_served" } };

let handleRequest: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
let contactCount: () => number;
let nodeIs: (pubkey: string, role: "member" | "treasury") => void;

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  ({ handleRequest } = await import("./index"));
  const { runMigrations } = await import("./db/migrate");
  runMigrations();
  const { db } = await import("./db");
  nodeIs = (pubkey, role) =>
    void db.prepare(
      `INSERT OR REPLACE INTO lnd_node_info (id, pubkey, network, node_role, updated_at)
       VALUES (1, ?, 'regtest', ?, 0)`,
    ).run(pubkey, role);
  nodeIs(TREASURY, "treasury");
  db.prepare(
    `INSERT INTO subscription_local_token (id, member_pubkey, jwt, scope, issued_at, expires_at, fetched_at, updated_at)
     VALUES (1, ?, 'own-token', 'full', 0, 0, 0, 0)`,
  ).run(PEER);
  contactCount = () => (db.prepare("SELECT COUNT(*) AS n FROM contacts").get() as { n: number }).n;
});

function call(
  method: string,
  url: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const req: any = new PassThrough();
  Object.assign(req, {
    method,
    url,
    headers: { ...(method !== "GET" && { "content-type": "application/json" }), ...headers },
    socket: { remoteAddress: "127.0.0.1" },
  });
  req.end(body === undefined ? undefined : JSON.stringify(body));
  return new Promise((resolve) => {
    let status = 0;
    let raw = "";
    const res = {
      setHeader() {},
      getHeader() {},
      writeHead(s: number) { status = s; return res; },
      end(c?: any) { if (c) raw += c.toString(); resolve({ status, body: raw ? JSON.parse(raw) : null }); },
      write(c: any) { if (c) raw += c.toString(); return true; },
    } as unknown as http.ServerResponse;
    void handleRequest(req, res);
  });
}

describe("a request by a public name reaches only the three member paths", () => {
  it("a rebound page's read, a tunnel write, and a tunnel read whose Host was rewritten are refused (refuse)", async () => {
    expect(await call("GET", "/api/admin/members", { host: "rb.attacker.example:3101" })).toEqual(NOT_SERVED);

    expect(
      await call("POST", "/api/contacts", { host: "treasury.example.com" }, { pubkey: PEER, name: "x", tags: ["external"] }),
    ).toEqual(NOT_SERVED);
    expect(contactCount()).toBe(0);

    expect(
      await call("GET", "/api/admin/members", { host: "localhost:3101", "cf-connecting-ip": "203.0.113.9" }),
    ).toEqual(NOT_SERVED);
  });

  it("the tunnel's member paths reach their routes, and a private Host reaches everything (permit)", async () => {
    // Each answer is the route's own refusal: the request got past the door.
    const tunnel = { host: "treasury.example.com", "cf-ray": "abc-DFW" };
    expect(await call("POST", "/api/subscription/token", tunnel, {})).toEqual({
      status: 400,
      body: { error: "missing_challenge_or_signature" },
    });
    expect((await call("GET", "/api/subscription/status", tunnel)).status).toBe(401);
    expect((await call("GET", "/api/subscription/payments", tunnel)).status).toBe(401);

    for (const host of ["192.168.1.5:3101", "[fd7a:115c:a1e0::1]:3101", "localhost:3101", "umbrel.local:3101"]) {
      expect((await call("GET", "/api/admin/members", { host })).status, host).toBe(200);
    }
  });
});

describe("a member's node uses its own membership token for its own page only", () => {
  it.each(["/api/subscription/status", "/api/subscription/payments"])("%s", async (path) => {
    nodeIs(PEER, "member");
    try {
      expect((await call("GET", path, { host: "rb.attacker.example:3101" })).status).toBe(401);
      // Its own page gets past that: the answer is about reaching the treasury.
      expect(await call("GET", path, { host: "umbrel.local:3101" })).toMatchObject({ status: 503, body: { error: "treasury_unreachable" } });
    } finally {
      nodeIs(TREASURY, "treasury");
    }
  });
});
