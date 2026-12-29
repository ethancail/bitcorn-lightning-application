// guards: trust
// SIWE sign-in domain = the PAGE's origin, not the API's host (code-audit-2).
//
// THE DEFECT THIS PINS: the challenge named the Host header the API was
// reached under (`<host>:3101`, dev `localhost:3102`) while the wallet compares
// the message's domain with the page that asked for the signature
// (`<host>:3200`, dev `localhost:5174`). MetaMask's isValidSIWEOrigin
// (@metamask/controller-utils siwe.ts) compares the port whenever the domain
// carries one, so every genuine registration raised its Danger-severity
// "Suspicious sign-in request" alert — which teaches members to click through
// the one warning that would flag a foreign page. The uri also claimed
// `https://` on a plain-http page.
//
// Ruling (Ethan, 2026-11-30): domain = new URL(Origin).host and uri = Origin,
// derived the same way at issue and at verify; Origin REQUIRED on both
// endpoints (400 origin_required, no fallback to Host); no EIP-4361 `scheme`
// field in this slice.
//
// Driven through the real exported handleRequest, as index.crossSite.test.ts
// does, so the cross-site guard runs in front of the handlers exactly as in
// production. Every row sets Host to the API's address and Origin to the page's,
// because that pair is the production shape; a row where they agree could not
// tell the two derivations apart.

import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";
import type http from "http";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { parseSiweMessage } from "viem/siwe";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-siwe-origin-test-"));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
process.env.DB_DIR = path.join(TMP, "db");
process.env.SECRETS_DIR = path.join(TMP, "secrets");

const MEMBER_PUBKEY = "02" + "cd".repeat(32);
const account = privateKeyToAccount(generatePrivateKey());
const WALLET = account.address.toLowerCase();

// Umbrel shape: the page on :3200 calls the API on :3101, same host.
const LAN_API_HOST = "192.168.1.5:3101";
const LAN_PAGE = "http://192.168.1.5:3200";
// Dev shape (harness slot 1, member-A): page :5174, API :3102.
const DEV_API_HOST = "localhost:3102";
const DEV_PAGE = "http://localhost:5174";

const JSON_CT = { "content-type": "application/json" };

let handleRequest: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
let db: import("better-sqlite3").Database;

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  ({ handleRequest } = await import("./index"));
  const { runMigrations } = await import("./db/migrate");
  runMigrations();
  ({ db } = await import("./db"));
  db.prepare(
    `INSERT OR REPLACE INTO lnd_node_info (id, pubkey, network, node_role, updated_at)
     VALUES (1, ?, 'regtest', 'member', 0)`,
  ).run(MEMBER_PUBKEY);
  // A challenge needs a current sanctions list; this one lists nobody here.
  const { storeSanctionsList } = await import("./stablecoin/sanctions");
  storeSanctionsList({ addresses: ["0x" + "1".repeat(40)], publishDate: "12/18/2026" }, Date.now());
});

afterAll(() => {
  db.prepare("DELETE FROM lnd_node_info").run();
});

beforeEach(() => {
  db.prepare("DELETE FROM siwe_challenge_nonce").run();
  db.prepare("DELETE FROM member_base_wallet").run();
});

type Captured = { status: number; body: any };

/** Drive handleRequest with exactly these headers (same shape as index.crossSite.test.ts). */
function call(
  method: string,
  url: string,
  headers: Record<string, string>,
  rawBody = "",
): Promise<Captured> {
  const stream = new PassThrough();
  const req = stream as unknown as http.IncomingMessage;
  (req as any).method = method;
  (req as any).url = url;
  (req as any).headers = headers;
  (req as any).socket = { remoteAddress: "127.0.0.1" };
  return new Promise((resolve) => {
    let status = 0;
    let chunks = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      let parsed: any = null;
      try { parsed = chunks ? JSON.parse(chunks) : null; } catch { parsed = chunks; }
      resolve({ status, body: parsed });
    };
    const res = {
      setHeader() {},
      getHeader() {},
      writeHead(s: number) { status = s; return res; },
      end(c?: any) { if (c) chunks += c.toString(); finish(); },
      write(c: any) { if (c) chunks += c.toString(); return true; },
    } as unknown as http.ServerResponse;
    void handleRequest(req, res);
    setImmediate(() => stream.end(rawBody));
    setTimeout(() => { if (!done) { status = -1; finish(); } }, 4000);
  });
}

/** Request headers: Host always (it is always present in production), Origin when given. */
const headersFor = (host: string, origin?: string): Record<string, string> =>
  origin === undefined ? { host, ...JSON_CT } : { host, origin, ...JSON_CT };

const challenge = (host: string, origin?: string) =>
  call(
    "POST",
    "/api/stablecoin/wallet/challenge",
    headersFor(host, origin),
    JSON.stringify({ wallet_address: WALLET }),
  );

const register = (host: string, origin: string | undefined, message: string, signature: string) =>
  call(
    "POST",
    "/api/stablecoin/wallet",
    headersFor(host, origin),
    JSON.stringify({ message, signature }),
  );

const nonceRows = () =>
  (db.prepare("SELECT COUNT(*) AS n FROM siwe_challenge_nonce").get() as { n: number }).n;
const bindingRows = () =>
  (db.prepare("SELECT COUNT(*) AS n FROM member_base_wallet").get() as { n: number }).n;

/** Issue a challenge from `origin` and sign it with the test wallet. */
async function issueAndSign(host: string, origin: string) {
  const c = await challenge(host, origin);
  expect(c.status, `challenge failed: ${JSON.stringify(c.body)}`).toBe(200);
  const message: string = c.body.message;
  const signature = await account.signMessage({ message });
  return { message, signature };
}

describe("the challenge names the page's origin, not the API's host", () => {
  it("1. Umbrel shape: domain is the page's host:port (192.168.1.5:3200), not the API's (:3101)", async () => {
    const r = await challenge(LAN_API_HOST, LAN_PAGE);
    expect(r.status).toBe(200);
    expect(parseSiweMessage(r.body.message).domain).toBe("192.168.1.5:3200");
  });

  it("2. Umbrel shape: uri is the page's origin, with the page's own scheme (http)", async () => {
    const r = await challenge(LAN_API_HOST, LAN_PAGE);
    expect(r.status).toBe(200);
    expect(parseSiweMessage(r.body.message).uri).toBe("http://192.168.1.5:3200");
  });

  it("3. dev shape: domain is localhost:5174 (the page), not localhost:3102 (the API)", async () => {
    const r = await challenge(DEV_API_HOST, DEV_PAGE);
    expect(r.status).toBe(200);
    expect(parseSiweMessage(r.body.message).domain).toBe("localhost:5174");
  });

  it("4. no Origin → 400 origin_required, and no challenge is stored (no fallback to Host)", async () => {
    const r = await challenge(LAN_API_HOST);
    expect(r.status).toBe(400);
    expect(r.body?.error).toBe("origin_required");
    expect(nonceRows()).toBe(0);
  });

  // Catches: one request from a page at an IPv6 address stopping the whole API.
  // Rows 1 and 3 are the permit case.
  it("4b. a page at an IPv6 address → 400 page_address_unsupported, and no challenge is stored", async () => {
    const r = await challenge("[fd7a::1]:3101", "http://[fd7a::1]:3200");
    expect(r.status).toBe(400);
    expect(r.body?.error).toBe("page_address_unsupported");
    expect(nonceRows()).toBe(0);
  });
});

describe("registration verifies against the same derivation", () => {
  it("5. round trip from one origin → 200 and the binding is written (positive control)", async () => {
    const { message, signature } = await issueAndSign(LAN_API_HOST, LAN_PAGE);
    const r = await register(LAN_API_HOST, LAN_PAGE, message, signature);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.wallet_address).toBe(WALLET);
    expect(bindingRows()).toBe(1);
  });

  it.each([
    ["another port on the same host", "http://192.168.1.5:5174", 400, "domain_mismatch"],
    ["the same page over https", "https://192.168.1.5:3200", 400, "uri_mismatch"],
    ["another device's page (refused at the door)", "http://192.168.1.6:3200", 403, "cross_site_refused"],
  ])("6. registering from %s is refused, nothing bound", async (_label, otherOrigin, status, error) => {
    const { message, signature } = await issueAndSign(LAN_API_HOST, LAN_PAGE);
    const r = await register(LAN_API_HOST, otherOrigin, message, signature);
    expect(r.status).toBe(status);
    expect(r.body?.error).toBe(error);
    expect(bindingRows()).toBe(0);
  });

  it("7. registering with no Origin → 400 origin_required, nothing bound", async () => {
    const { message, signature } = await issueAndSign(LAN_API_HOST, LAN_PAGE);
    const r = await register(LAN_API_HOST, undefined, message, signature);
    expect(r.status).toBe(400);
    expect(r.body?.error).toBe("origin_required");
    expect(bindingRows()).toBe(0);
  });
});

describe("8. a public Origin is refused on both endpoints by the cross-site guard", () => {
  it("challenge: 403 cross_site_refused, no challenge stored", async () => {
    const r = await challenge(LAN_API_HOST, "https://example.com");
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: "cross_site_refused" });
    expect(nonceRows()).toBe(0);
  });

  it("register: 403 cross_site_refused, nothing bound", async () => {
    const { message, signature } = await issueAndSign(LAN_API_HOST, LAN_PAGE);
    const r = await register(LAN_API_HOST, "https://example.com", message, signature);
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: "cross_site_refused" });
    expect(bindingRows()).toBe(0);
  });
});
