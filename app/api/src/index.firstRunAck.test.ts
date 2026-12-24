// guards: trust, money
// POST /api/admin/subscription/acknowledge-first-run, through handleRequest
// (security swarm 2026-12-21, membership-01). The route has no caller check
// and is exempt from confirmation ("local flag"). The acknowledgement that
// first sets the flag grandfathers the in-scope peers already in
// lnd_channels (tier 'current' plus a founding-member credit). A repeat
// acknowledgement returns the stored timestamp and grants nothing: before the
// fix it re-ran the backfill, so anyone who could reach 3101 could get a
// row-less in-scope peer a free 'current' membership and an admin_override
// credit the operator never approved.

import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";
import type http from "http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-first-run-ack-test-"));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
process.env.DB_DIR = path.join(TMP, "db");
process.env.SECRETS_DIR = path.join(TMP, "secrets");
const TREASURY = "02" + "11".repeat(32);
process.env.TREASURY_PUBKEY = TREASURY;

// The only LND call on this path (allocation) is replaced with a counter.
vi.mock("./lightning/lnd", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lightning/lnd")>();
  let n = 0;
  return { ...actual, createLndChainAddress: async () => ({ address: `bcrt1qack${n++}` }) };
});

const URL = "/api/admin/subscription/acknowledge-first-run";
const FLIP_DAY = "03" + "a1".repeat(32);
const LATER = "03" + "b2".repeat(32);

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
     VALUES (1, ?, 'regtest', 'treasury', 0)`,
  ).run(TREASURY);
  db.prepare("UPDATE subscription_policy SET first_run_acknowledged_at = NULL WHERE id = 1").run();
});

/** An in-scope peer with a channel to the hub and no subscription row. */
function seedPeer(pubkey: string, scid: string): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO lnd_channels (channel_id, peer_pubkey, capacity_sat, local_balance_sat,
                               remote_balance_sat, active, private, updated_at)
     VALUES (?, ?, 1000000, 500000, 500000, 1, 0, ?)`,
  ).run(scid, pubkey, now);
  db.prepare(
    `INSERT INTO contacts (pubkey, name, tags, created_at, updated_at)
     VALUES (?, 'm', 'farmer', ?, ?)`,
  ).run(pubkey, now, now);
}

function grants(pubkey: string) {
  const sub = db.prepare("SELECT current_tier FROM subscription WHERE member_pubkey = ?").get(pubkey) as
    | { current_tier: string }
    | undefined;
  const credits = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM subscription_payment
          WHERE member_pubkey = ? AND kind = 'admin_override' AND period_extension_days > 0`,
      )
      .get(pubkey) as { n: number }
  ).n;
  return { tier: sub?.current_tier ?? null, credits };
}

function post(): Promise<{ status: number; body: any }> {
  const stream = new PassThrough();
  const req = stream as unknown as http.IncomingMessage;
  (req as any).method = "POST";
  (req as any).url = URL;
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
    setImmediate(() => stream.end());
  });
}

describe("acknowledge-first-run grandfathers once", () => {
  // Order matters: the second case is the repeat of the first.
  let firstAt = 0;

  it("the first acknowledgement grandfathers the flip-day peer (permit)", async () => {
    seedPeer(FLIP_DAY, "1x1x1");
    const r = await post();
    expect(r.status).toBe(200);
    expect(r.body.backfill.newly_allocated).toBe(1);
    expect(grants(FLIP_DAY)).toEqual({ tier: "current", credits: 1 });
    firstAt = r.body.acknowledged_at;
    expect(firstAt).toBeGreaterThan(0);
  });

  it("a repeat acknowledgement returns the stored timestamp and grants a later row-less peer nothing (refuse)", async () => {
    seedPeer(LATER, "2x2x2");
    const r = await post();
    expect(r.status).toBe(200);
    expect(grants(LATER)).toEqual({ tier: null, credits: 0 });
    expect(r.body).toEqual({ acknowledged_at: firstAt, backfill: null });
    expect(grants(FLIP_DAY)).toEqual({ tier: "current", credits: 1 });
  });
});
