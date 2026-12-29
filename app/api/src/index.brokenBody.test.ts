// guards: logic
// catches: a broken request answered 500 with JavaScript's own error text, as if the node had failed (it bit on POST /api/profile/name)
//
// POST /api/contacts stands for every write that reads a body: the check is one
// site in gateRequest, ahead of all of them.

import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";
import type http from "http";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-broken-body-test-"));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
process.env.DB_DIR = path.join(TMP, "db");
process.env.SECRETS_DIR = path.join(TMP, "secrets");

let handleRequest: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  ({ handleRequest } = await import("./index"));
  (await import("./db/migrate")).runMigrations();
});

function post(url: string, body: string): Promise<{ status: number; body: any }> {
  const req = Object.assign(new PassThrough(), {
    method: "POST", url, headers: { "content-type": "application/json" }, socket: { remoteAddress: "127.0.0.1" },
  }) as unknown as http.IncomingMessage;
  return new Promise((resolve) => {
    let status = 0;
    const res = {
      setHeader() {}, getHeader() {},
      writeHead(s: number) { status = s; return res; },
      end(c?: any) { resolve({ status, body: c ? JSON.parse(c.toString()) : null }); },
    } as unknown as http.ServerResponse;
    void handleRequest(req, res);
    (req as unknown as PassThrough).end(body);
  });
}

it.each(['{"name": "Al', "null"])("a body that is not a JSON object (%s) is the sender's fault: 400", async (body) => {
  const r = await post("/api/contacts", body);
  expect(r.status).toBe(400);
  expect(r.body.error).toBe("invalid_json");
});

it("a whole body still reaches its route, and an empty one its route's own check", async () => {
  expect((await post("/api/contacts", JSON.stringify({ pubkey: "02" + "ab".repeat(32), name: "Al" }))).status).toBe(200);
  expect((await post("/api/contacts", "")).body).toEqual({ error: "pubkey is required" });
});
