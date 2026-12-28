// guards: money, trust
// Catches: a Coinbase purchase delivered anywhere but this node's linked
// wallet; a purchase started with no wallet linked or no membership; and real
// USDC bought for a wallet that may only exist on the test network.
//
// Through handleRequest, with the Worker call stubbed at workerFetch (the only
// path to it), so the address the Worker is really sent is what is asserted.

import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-onramp-session-"));
process.env.DB_DIR = path.join(TMP, "db");
process.env.SECRETS_DIR = path.join(TMP, "secrets");
process.env.COINBASE_APP_ID = "test-app-id";
process.env.BASE_CHAIN_ID = "8453";
process.env.COINBASE_WORKER_URL = "https://worker.invalid";

const workerFetch = vi.hoisted(() => vi.fn());
vi.mock("../lib/workerFetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/workerFetch")>()),
  workerFetch,
}));

const MEMBER = "02" + "ab".repeat(32);
const OTHER_MEMBER = "03" + "cd".repeat(32);
const LINKED = "0x" + "a1".repeat(20);
const FOREIGN = "0x" + "ee".repeat(20);

const { handleRequest } = await import("../index");
const { ENV } = await import("../config/env");
const { runMigrations } = await import("../db/migrate");
runMigrations();
const { db } = await import("../db");
const { upsertMemberBaseWallet } = await import("../base/store");
db.prepare(
  `INSERT OR REPLACE INTO lnd_node_info (id, pubkey, network, node_role, updated_at)
   VALUES (1, ?, 'regtest', 'node', 0)`,
).run(MEMBER);

afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

beforeEach(() => {
  db.prepare("DELETE FROM member_base_wallet").run();
  workerFetch.mockReset().mockImplementation(async () => Response.json({ sessionToken: "tok-1" }));
  vi.spyOn(console, "error").mockImplementation(() => {});
});

function post(body: unknown): Promise<{ status: number; body: any }> {
  const req: any = new PassThrough();
  Object.assign(req, {
    method: "POST",
    url: "/api/stablecoin/onramp-session",
    headers: { "content-type": "application/json" },
    socket: { remoteAddress: "127.0.0.1" },
  });
  req.end(JSON.stringify(body));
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

describe("POST /api/stablecoin/onramp-session", () => {
  it("permits: delivers to the linked wallet, whatever address the request names", async () => {
    upsertMemberBaseWallet(OTHER_MEMBER, FOREIGN, 1);
    upsertMemberBaseWallet(MEMBER, LINKED, 2);
    const out = await post({ asset: "USDC", address: FOREIGN, wallet_address: FOREIGN });
    expect(out.status).toBe(200);
    expect(workerFetch).toHaveBeenCalledTimes(1);
    const [workerPath, init] = workerFetch.mock.calls[0];
    expect(workerPath).toBe("/base/onramp-session");
    expect(JSON.parse(init.body)).toEqual({ address: LINKED, asset: "USDC" });
    // The page shows this address, so it must be the one the Worker was sent.
    expect(out.body.wallet_address).toBe(LINKED);
    const url = new URL(out.body.url);
    expect(url.origin).toBe("https://pay.coinbase.com");
    expect(url.searchParams.get("sessionToken")).toBe("tok-1");
  });

  it("refuses: no linked wallet, and never asks the Worker for a session", async () => {
    upsertMemberBaseWallet(OTHER_MEMBER, FOREIGN, 1);
    upsertMemberBaseWallet(MEMBER, LINKED, 2);
    db.prepare("UPDATE member_base_wallet SET is_active = 0 WHERE member_pubkey = ?").run(MEMBER);
    const out = await post({ asset: "USDC", address: FOREIGN });
    expect(out.status).toBe(404);
    expect(out.body.error).toBe("no_wallet");
    expect(workerFetch).not.toHaveBeenCalled();
  });

  it("refuses: any network but Base's main one, for any wallet, and never asks the Worker for a session", async () => {
    upsertMemberBaseWallet(MEMBER, LINKED, 2);
    const main = ENV.baseChainId;
    try {
      ENV.baseChainId = 84532;
      for (const asset of ["USDC", "ETH"]) {
        const out = await post({ asset });
        expect([out.status, out.body.error, out.body.url]).toEqual([409, "test_network", undefined]);
      }
      expect(workerFetch).not.toHaveBeenCalled();
    } finally {
      ENV.baseChainId = main;
    }
  });

  it("refuses: a membership the Worker turns away gets no Coinbase page", async () => {
    upsertMemberBaseWallet(MEMBER, LINKED, 2);
    workerFetch.mockImplementation(async () => Response.json({ error: "scope_insufficient" }, { status: 403 }));
    const out = await post({ asset: "USDC" });
    expect(out.status).toBe(403);
    expect(out.body.error).toBe("membership_required");
    expect(out.body.url).toBeUndefined();
  });
});
