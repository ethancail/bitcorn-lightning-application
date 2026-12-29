// guards: trust
// The body cap in handleRequest (security swarm 2026-12-21, inputs-1): every
// classified mutation's body is read once through readRawBody's 1 MiB cap
// before dispatch, exempt routes included. Before the fix only confirmed routes
// were capped, and the exempt handlers' `body += chunk` read without limit, so
// one unauthenticated POST of a few hundred MB crashed the API (the treasury's
// through its public tunnel). POST /api/contacts stands for the exempt routes:
// the cap is one site, ahead of every one of them.

import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";
import http from "http";
import type { AddressInfo } from "net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-body-cap-test-"));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
process.env.DB_DIR = path.join(TMP, "db");
process.env.SECRETS_DIR = path.join(TMP, "secrets");

const CAP = 1_048_576;
const CONTACT = JSON.stringify({ pubkey: "02" + "cd".repeat(32), name: "cap" });

let handleRequest: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
let db: import("better-sqlite3").Database;

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  ({ handleRequest } = await import("./index"));
  const { runMigrations } = await import("./db/migrate");
  runMigrations();
  ({ db } = await import("./db"));
});

beforeEach(() => {
  db.prepare("DELETE FROM contacts").run();
});

const contactCount = () => (db.prepare("SELECT COUNT(*) AS n FROM contacts").get() as { n: number }).n;

/** POST /api/contacts with this exact body, streamed in 64 KiB chunks. */
function post(body: string): Promise<{ status: number; body: any }> {
  const stream = new PassThrough();
  const req = stream as unknown as http.IncomingMessage;
  (req as any).method = "POST";
  (req as any).url = "/api/contacts";
  (req as any).headers = { "content-type": "application/json" };
  (req as any).socket = { remoteAddress: "127.0.0.1" };
  return new Promise((resolve) => {
    let status = 0;
    let chunks = "";
    const res = {
      setHeader() {},
      getHeader() {},
      writeHead(s: number) { status = s; return res; },
      end(c?: any) {
        if (c) chunks += c.toString();
        resolve({ status, body: chunks ? JSON.parse(chunks) : null });
      },
      write(c: any) { if (c) chunks += c.toString(); return true; },
    } as unknown as http.ServerResponse;
    void handleRequest(req, res);
    setImmediate(() => {
      const buf = Buffer.from(body, "utf8");
      for (let i = 0; i < buf.length && !stream.destroyed; i += 65_536) stream.write(buf.subarray(i, i + 65_536));
      if (!stream.destroyed) stream.end();
    });
  });
}

describe("an exempt route's body is capped at 1 MiB before dispatch", () => {
  it("a body one byte over the cap is refused 413 and the handler never runs (refuse)", async () => {
    const r = await post(CONTACT + " ".repeat(CAP + 1 - CONTACT.length));
    expect(contactCount()).toBe(0);
    expect(r).toEqual({ status: 413, body: { error: "body_too_large" } });
  });

  it("a body exactly at the cap reaches the handler intact (permit)", async () => {
    const r = await post(CONTACT + " ".repeat(CAP - CONTACT.length));
    expect(r.status).toBe(200);
    expect(contactCount()).toBe(1);
  });
});

// Catches: the refusal lost with the connection. The fake request above cannot
// see that: its reply does not travel over the socket the body came in on.
it("over a real connection, a sender far past the cap still reads the 413", async () => {
  const server = http.createServer(handleRequest);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const got = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1", port: (server.address() as AddressInfo).port,
        method: "POST", path: "/api/contacts", headers: { "content-type": "application/json" },
      }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode, body }));
      });
      req.on("error", reject);
      req.end(Buffer.alloc(8 * CAP, " "));
    });
    expect(got).toEqual({ status: 413, body: JSON.stringify({ error: "body_too_large" }) });
    expect(contactCount()).toBe(0);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
