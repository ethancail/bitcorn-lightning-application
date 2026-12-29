// guards: protocol, consent-text
// POST /api/network/pay's status for its deliberate refusals, which answered
// 500 like a fault: a send the hub channel cannot carry (lightning-tx low
// gates, 2a) is 422, and a node that is not an active member is 403 (the
// route's own mapping matched words nothing throws). A real fault stays 500.
//
// Harness: capacity.sites.test.ts's — real migrations on a temp-dir DB; only
// the LND boundary is stubbed. Driven through handleRequest, confirmation
// header included, as the page sends it.

import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { PassThrough } from "stream";
import type http from "http";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIRMATION_HEADER } from "../utils/action-confirmation";

const TMP_DB = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-pay-refusal-status-"));
process.env.DB_DIR = TMP_DB;
const HUB = "02b759b1552f6471599420c9aa8b7fb52c0a343ecc8a06157b452b5a3b107a1bca";
process.env.TREASURY_PUBKEY = HUB;
const OTHER = "03" + "cd".repeat(32);

const ln = vi.hoisted(() => ({
  membership: "active_member",
  decode: null as null | (() => Promise<any>),
  payViaPaymentRequest: vi.fn(async (_args: any) => ({ id: "bb".repeat(32), tokens: 0, fee: 0, confirmed_at: "" })),
}));

vi.mock("ln-service", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    decodePaymentRequest: vi.fn(async () => ln.decode!()),
    payViaPaymentRequest: ln.payViaPaymentRequest,
  };
});
vi.mock("./lnd", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lnd")>();
  return {
    ...actual,
    getLndClient: () => ({ lnd: {} }),
    getLndPeers: async () => ({ peers: [{ public_key: HUB }] }),
    isKeysendEnabled: async () => true,
  };
});
vi.mock("../api/read", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/read")>();
  return { ...actual, getNodeInfo: () => ({ node_role: "member", membership_status: ln.membership }) };
});
vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline in test"); }));

const { handleRequest } = await import("../index");
const { runMigrations } = await import("../db/migrate");
runMigrations();
const { db } = await import("../db");

afterAll(() => fs.rmSync(TMP_DB, { recursive: true, force: true }));

// Hub channel: room to send = local − local reserve = 570,000 (non-funder).
const ROOM = 600_000 - 30_000;

beforeEach(() => {
  db.prepare("DELETE FROM lnd_channels").run();
  db.prepare("DELETE FROM network_payments").run();
  db.prepare(`
    INSERT INTO lnd_channels
      (channel_id, peer_pubkey, capacity_sat, local_balance_sat, remote_balance_sat,
       active, private, updated_at, local_reserve_sat, remote_reserve_sat,
       commit_fee_sat, commitment_type, pending_outgoing_sat, pending_incoming_sat, is_initiator)
    VALUES ('800000x1x0', ?, 1000000, 600000, 389000, 1, 0, ?, 30000, 25000, 2810, 'anchor', 0, 0, 0)
  `).run(HUB, Date.now());
  ln.payViaPaymentRequest.mockClear();
  ln.membership = "active_member";
});

const sha = (s: string) => crypto.createHash("sha256").update(s, "utf8").digest("hex");

const pay = (bolt11: string) => send("/api/network/pay", { payment_request: bolt11 });

function send(url: string, body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as any).method = "POST";
  (req as any).url = url;
  (req as any).headers = {
    "content-type": "application/json",
    [CONFIRMATION_HEADER]: sha(Object.entries(body).map(([k, v]) => `${k}=${v}`).join("&")),
  };
  (req as any).socket = { remoteAddress: "127.0.0.1" };
  return new Promise((resolve) => {
    let status = 0;
    let chunks = "";
    const res = {
      setHeader() {},
      getHeader() {},
      writeHead(s: number) { status = s; return res; },
      write(c: any) { if (c) chunks += c.toString(); return true; },
      end(c?: any) {
        if (c) chunks += c.toString();
        resolve({ status, body: chunks ? JSON.parse(chunks) : null });
      },
    } as unknown as http.ServerResponse;
    void handleRequest(req, res);
    setImmediate(() => (req as unknown as PassThrough).end(JSON.stringify(body)));
  });
}

describe("POST /api/network/pay — over the hub's room is 422, a non-member 403; a fault stays 500", () => {
  it("refuses with 422: the pre-check's words unchanged, nothing sent, no row", async () => {
    const tokens = ROOM + 1;
    ln.decode = async () => ({ id: "aa".repeat(32), destination: OTHER, tokens, mtokens: `${tokens}000`, description: "t" });
    const r = await pay("lnbcrt1over");
    expect(r.status).toBe(422);
    expect(r.body).toEqual({
      error:
        `Insufficient outbound on treasury channel to send ${tokens.toLocaleString()} sats. ` +
        `You have ${ROOM.toLocaleString()} sats available on the hub channel.`,
    });
    expect(ln.payViaPaymentRequest).not.toHaveBeenCalled();
    expect(db.prepare("SELECT COUNT(*) AS n FROM network_payments").get()).toEqual({ n: 0 });
  });

  // Catches: a member told that they aren't one because LND was stopping or starting; and a payment let through then.
  it.each([
    ["treasury_channel_inactive", /isn't connected to BitCorn right now/],
    ["no_treasury_channel", /isn't connected to BitCorn right now/],
    ["unsynced", /still catching up/],
  ])("refuses with 403, and says nothing about who is a member: %s", async (membership, words) => {
    ln.membership = membership;
    ln.decode = async () => ({ id: "aa".repeat(32), destination: OTHER, tokens: 1_000, mtokens: "1000000", description: "t" });
    const r = await pay("lnbcrt1member");
    expect(r.status).toBe(403);
    expect(r.body.error).toMatch(words);
    expect(r.body.error).toMatch(/^Nothing was sent/);
    expect(ln.payViaPaymentRequest).not.toHaveBeenCalled();
  });

  it("the withdrawal routes answer it 403 too, not as a fault", async () => {
    ln.membership = "treasury_channel_inactive";
    for (const url of ["/api/swaps/loop-out/quote", "/api/swaps/loop-in/quote"]) {
      const r = await send(url, { amount_sat: 250_000 });
      expect(r.status, url).toBe(403);
      expect(r.body.error).toMatch(/^Nothing was sent/);
    }
  });

  it("keeps 500: the node failing to read the invoice is a fault, not a refusal", async () => {
    ln.decode = async () => { throw new Error("lnd unreachable"); };
    const r = await pay("lnbcrt1fault");
    expect(r.status).toBe(500);
    expect(r.body).toEqual({ error: "lnd unreachable" });
  });
});
