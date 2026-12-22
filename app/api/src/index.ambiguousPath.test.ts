// guards: trust
// Ambiguous paths are refused before dispatch (security swarm 2026-12-21,
// routes-1). Dispatch matches the raw req.url by prefix; the Cloudflare WAF rule
// that keeps the treasury's routes off its public tunnel matches the normalized
// path. Before the fix `GET /api/network/payments/../../subscription/status`
// passed the edge as the allowlisted /api/subscription/status and returned the
// whole payment ledger here.

import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";
import type http from "http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-ambiguous-path-test-"));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
process.env.DB_DIR = path.join(TMP, "db");
process.env.SECRETS_DIR = path.join(TMP, "secrets");

const HASH = "ab".repeat(32);

let handleRequest: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  ({ handleRequest } = await import("./index"));
  const { runMigrations } = await import("./db/migrate");
  runMigrations();
  const { db } = await import("./db");
  db.prepare(
    `INSERT INTO network_payments (payment_hash, direction, status, amount_sats, created_at)
     VALUES (?, 'send', 'succeeded', 1000, ?)`,
  ).run(HASH, Date.now());
});

function get(url: string): Promise<{ status: number; raw: string }> {
  const req: any = new PassThrough();
  Object.assign(req, { method: "GET", url, headers: {}, socket: { remoteAddress: "127.0.0.1" } });
  req.end();
  return new Promise((resolve) => {
    let status = 0;
    let raw = "";
    const res = {
      setHeader() {},
      getHeader() {},
      writeHead(s: number) { status = s; return res; },
      end(c?: any) { if (c) raw += c.toString(); resolve({ status, raw }); },
      write(c: any) { if (c) raw += c.toString(); return true; },
    } as unknown as http.ServerResponse;
    void handleRequest(req, res);
  });
}

describe("a path the edge would normalize differently is refused", () => {
  it("a dot-segment path to an allowlisted route is refused 400 and the ledger is not returned (refuse)", async () => {
    const r = await get("/api/network/payments/../../subscription/status");
    expect(r.raw).not.toContain(HASH);
    expect(r.status).toBe(400);
    expect(JSON.parse(r.raw)).toEqual({ error: "ambiguous_path" });
  });

  it("encoded slashes and dots in the QUERY string are left to the route (permit)", async () => {
    const r = await get("/api/network/payments?direction=send&note=%2F..%2E");
    expect(r.status).toBe(200);
    expect(r.raw).toContain(HASH);
  });
});
