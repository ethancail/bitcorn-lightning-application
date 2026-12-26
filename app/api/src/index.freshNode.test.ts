// guards: logic
// catches: one request stopping the whole API, on a node with no identity row yet or in a route that throws

import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import type { AddressInfo } from "net";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const TMP_DB = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-fresh-node-test-"));
process.env.DB_DIR = TMP_DB;

// Dynamic imports: a static one would open the database before DB_DIR is set.
let db: typeof import("./db").db;
let withReplayableBody: typeof import("./utils/request-replay").withReplayableBody;
let server: http.Server;
let base: string;

beforeAll(async () => {
  const { handleRequest } = await import("./index");
  ({ db } = await import("./db"));
  ({ withReplayableBody } = await import("./utils/request-replay"));
  (await import("./db/migrate")).runMigrations();
  server = http.createServer(handleRequest);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
  db.close();
  fs.rmSync(TMP_DB, { recursive: true, force: true });
});

async function call(method: string, url: string, body?: unknown) {
  const res = await fetch(base + url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(3000),
  });
  return { status: res.status, body: await res.json() };
}

it("answers 503 node_not_ready on every member route that needs this node's pubkey, before the first LND read", async () => {
  for (const [method, url, body] of [
    ["GET", "/api/profile/name"],
    ["POST", "/api/profile/name", { name: "Farm" }],
    ["GET", "/api/profile/alias"],
    ["POST", "/api/profile/alias", { alias: "farm" }],
    ["DELETE", "/api/profile/alias", {}],
    ["GET", "/api/profile/auto-pay"],
    ["POST", "/api/profile/auto-pay", { enabled: true }],
    ["GET", "/api/profile/auto-pay/history"],
    ["POST", "/api/profile/auto-pay/alerts/1/dismiss", {}],
    ["POST", "/api/profile/acknowledge-price-change", { price_sats: 1000 }],
    ["GET", "/api/subscription/pay-from-node/pending"],
    ["GET", "/api/subscription/pay-from-node/quote"],
  ] as const) {
    const r = await call(method, url, body);
    expect({ url, status: r.status, error: r.body.error }).toEqual({ url, status: 503, error: "node_not_ready" });
  }
});

it("answers a throw no route caught with a bare 500, logs it, and keeps serving", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  db.exec("ALTER TABLE lnd_node_info RENAME TO lnd_node_info_away");
  try {
    expect(await call("GET", "/api/profile/name")).toEqual({ status: 500, body: { error: "internal_error" } });
    expect(log.mock.calls[0]?.[1]).toMatchObject({ code: "SQLITE_ERROR" });
  } finally {
    db.exec("ALTER TABLE lnd_node_info_away RENAME TO lnd_node_info");
    log.mockRestore();
  }
  expect((await call("GET", "/health")).status).toBe(200);
});

it("hands over what a route throws while reading its body, outside the promise the server awaits", async () => {
  const thrown = await new Promise((resolve) => {
    const req = withReplayableBody({} as http.IncomingMessage, Buffer.from("{}"), resolve);
    req.on("data", () => {});
    req.on("end", async () => { throw new Error("late"); });
  });
  expect(String(thrown)).toContain("late");
});
