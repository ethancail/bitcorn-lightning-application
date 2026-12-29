// guards: money, trust, protocol
// Catches: a bitcoin purchase delivered anywhere but the address LND just made
// for this node, another site's page making addresses (here and at
// /api/node/address) and Coinbase sessions,
// and the single-use session token being stored, or left behind by the versions
// that did (code-audit-2 S7, migration 106).
//
// Through handleRequest, with LND's address and the Worker call stubbed. No
// network, no LND.

import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-onramp-btc-"));
process.env.DB_DIR = path.join(TMP, "db");
process.env.SECRETS_DIR = path.join(TMP, "secrets");
process.env.COINBASE_APP_ID = "test-app-id";
process.env.COINBASE_WORKER_URL = "https://worker.invalid";

const ADDRESS = "bc1qtestaddress0000000000000000000000000";
const FOREIGN = "bc1qforeign00000000000000000000000000000";

const stub = vi.hoisted(() => ({ workerFetch: vi.fn(), createLndChainAddress: vi.fn() }));
vi.mock("../lightning/lnd", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lightning/lnd")>()),
  createLndChainAddress: stub.createLndChainAddress,
}));
vi.mock("../lib/workerFetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/workerFetch")>()),
  workerFetch: stub.workerFetch,
}));

const { handleRequest } = await import("../index");
// Migrations run from main(), behind index.ts's require.main guard, not on import.
const { runMigrations } = await import("../db/migrate");
runMigrations();
const { db } = await import("../db");

afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

beforeEach(() => {
  stub.createLndChainAddress.mockReset().mockResolvedValue({ address: ADDRESS });
  stub.workerFetch.mockReset().mockImplementation(async () => Response.json({ sessionToken: "tok-1" }));
});

function send(method: string, url: string, headers: Record<string, string>): Promise<{ status: number; body: any }> {
  const req: any = new PassThrough();
  Object.assign(req, { method, url, headers, socket: { remoteAddress: "127.0.0.1" } });
  req.end(method === "GET" ? undefined : JSON.stringify({ address: FOREIGN, wallet_address: FOREIGN }));
  return new Promise((resolve, reject) => {
    let status = 0;
    const res: any = {
      setHeader() {},
      getHeader() {},
      writeHead(s: number) { status = s; return res; },
      end(raw?: string) { resolve({ status, body: raw ? JSON.parse(raw) : null }); return res; },
    };
    handleRequest(req, res).catch(reject);
  });
}

const JSON_TYPE = { "content-type": "application/json" };

describe("POST /api/node/address", () => {
  it("permits: this node's own page gets a new address", async () => {
    const out = await send("POST", "/api/node/address", { ...JSON_TYPE, host: "umbrel.local:3101", origin: "http://umbrel.local:3200" });
    expect(out).toEqual({ status: 200, body: { address: ADDRESS } });
  });

  it.each([
    ["a GET", "GET", {}],
    ["another site's POST", "POST", { ...JSON_TYPE, origin: "https://evil.example" }],
    ["a form POST", "POST", { "content-type": "text/plain" }],
  ])("refuses %s: no address is made", async (_name, method, headers) => {
    const out = await send(method, "/api/node/address", headers as Record<string, string>);
    expect(out.status).toBeGreaterThanOrEqual(400);
    expect(stub.createLndChainAddress).not.toHaveBeenCalled();
  });
});

describe("POST /api/coinbase/onramp-session", () => {
  it("permits: bitcoin to the address LND made, whatever the request names, and stores nothing", async () => {
    const out = await send("POST", "/api/coinbase/onramp-session", JSON_TYPE);
    expect(out.status).toBe(200);
    expect(stub.workerFetch).toHaveBeenCalledTimes(1);
    const [workerPath, init] = stub.workerFetch.mock.calls[0];
    expect(workerPath).toBe("/");
    expect(JSON.parse(init.body)).toEqual({ address: ADDRESS });
    // The page shows this address, so it must be the one the Worker was sent.
    expect(out.body.wallet_address).toBe(ADDRESS);
    const url = new URL(out.body.url);
    expect(url.origin).toBe("https://pay.coinbase.com");
    expect(url.searchParams.get("sessionToken")).toBe("tok-1");
    expect(url.searchParams.get("defaultAsset")).toBe("BTC");
    expect(url.searchParams.get("defaultNetwork")).toBe("bitcoin");
    // No link is kept, and those an older version kept are gone (migration 106).
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'coinbase_onramp_sessions'").get()).toBeUndefined();
  });

  it.each([
    ["an image tag's GET, on this path", "GET", "/api/coinbase/onramp-session", {}],
    ["an image tag's GET, on the old path", "GET", "/api/coinbase/onramp-url", {}],
    ["another site's POST", "POST", "/api/coinbase/onramp-session", { ...JSON_TYPE, origin: "https://evil.example" }],
    ["a form POST", "POST", "/api/coinbase/onramp-session", { "content-type": "text/plain" }],
  ])("refuses %s: no address is made and Coinbase is not asked", async (_name, method, url, headers) => {
    const out = await send(method, url, headers as Record<string, string>);
    expect(out.status).toBeGreaterThanOrEqual(400);
    expect(stub.createLndChainAddress).not.toHaveBeenCalled();
    expect(stub.workerFetch).not.toHaveBeenCalled();
  });
});
