// guards: trust
// GET /api/member/stats must not launder an unreadable LND TLS cert into `ok`.
// "The cert is fine" and "we could not read the cert" are different claims;
// an unknown value must not read as a success (Ethan's A5 ruling 1,
// 2026-12-14). The classification itself is lightning/certExpiry.test.ts's;
// this pins the route's carriage of it.
//
// Harness: a scratch DB, a scratch LND dir with no readable tls.cert, and the
// route's two live LND reads mocked. No LND contact.

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, describe, expect, it, vi } from "vitest";

const TMP_DB = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-memberstats-cert-db-"));
process.env.DB_DIR = TMP_DB;
const TMP_LND = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-memberstats-cert-lnd-"));
process.env.LND_DIR = TMP_LND;

const HUB = "02b759b1552f6471599420c9aa8b7fb52c0a343ecc8a06157b452b5a3b107a1bca";
process.env.TREASURY_PUBKEY = HUB;

vi.mock("../lightning/lnd", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lightning/lnd")>();
  return {
    ...actual,
    getLndPeers: async () => ({ peers: [{ public_key: HUB }] }),
    isKeysendEnabled: async () => true,
  };
});

const { handleRequest } = await import("../index");
const { runMigrations } = await import("../db/migrate");
runMigrations();

async function certExpiry(): Promise<any> {
  let status: number | null = null;
  let raw = "";
  const res: any = {
    setHeader() {},
    writeHead(s: number) { status = s; return res; },
    end(chunk?: string) { if (chunk) raw += chunk; return res; },
  };
  await handleRequest({ method: "GET", url: "/api/member/stats", headers: {} } as any, res);
  expect(status).toBe(200);
  return JSON.parse(raw).cert_expiry;
}

afterAll(() => {
  fs.rmSync(TMP_LND, { recursive: true, force: true });
  fs.rmSync(TMP_DB, { recursive: true, force: true });
});

describe("GET /api/member/stats: an unreadable tls.cert is unknown, not ok", () => {
  it("absent, then unparseable bytes: cert_expiry.level is unknown both times", async () => {
    const absent = await certExpiry();
    expect(absent).not.toBeNull();
    expect(absent.level).toBe("unknown");

    fs.writeFileSync(path.join(TMP_LND, "tls.cert"), "not a certificate");
    const unparseable = await certExpiry();
    expect(unparseable).not.toBeNull();
    expect(unparseable.level).toBe("unknown");
  });
});
