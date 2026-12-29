// guards: money
// GET /api/node/balances: a member with one coin who has just opened a
// connection is not told 0; the treasury's answer is the one it always was; and
// a total LND can't give is null, never a smaller number.

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-on-the-way-route-"));
process.env.DB_DIR = TMP;
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const lnd = vi.hoisted(() => ({ role: "member", pending: vi.fn() }));
vi.mock("./read", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./read")>()),
  getNodeInfo: () => ({ pubkey: "02aa", node_role: lnd.role, membership_status: "active" }),
}));
vi.mock("../lightning/lnd", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lightning/lnd")>()),
  getLndChainBalance: async () => ({ chain_balance: 0 }),
  getLndPendingChainBalance: async () => ({ pending_chain_balance: 1_999_000 }),
  getLndChannels: async () => ({ channels: [] }),
  getLndPendingChannels: lnd.pending,
}));

const { handleRequest } = await import("../index");
(await import("../db/migrate")).runMigrations();

const OLD = { onchain_sats: 0, lightning_sats: 0, lightning_inactive_sats: 0, total_sats: 0 };

async function balances() {
  let status = 0;
  let body = "";
  const res: any = { setHeader() {}, writeHead(s: number) { status = s; return res; }, end(c?: string) { if (c) body += c; return res; } };
  await handleRequest({ method: "GET", url: "/api/node/balances", headers: {} } as any, res);
  expect(status).toBe(200);
  return JSON.parse(body);
}

beforeEach(() => {
  lnd.role = "member";
  lnd.pending.mockReset().mockResolvedValue({
    pending_channels: [{ is_opening: true, is_partner_initiated: false, is_timelocked: false, local_balance: 996_000, transaction_id: "f", transaction_vout: 0 }],
  });
});

// "external": a member's node with no open connection, so one that is opening or closing its only one.
it.each(["external", "member"])("%s: the total holds the change and the opening connection", async (role) => {
  lnd.role = role;
  expect(await balances()).toEqual({
    ...OLD,
    member_total_sats: 2_995_000,
    on_the_way_sats: 2_995_000,
    on_the_way: { unconfirmed: 1_999_000, opening: 996_000, closing: 0, top_up: 0, withdrawal: 0 },
  });
});

it("the treasury: the same four figures as before", async () => {
  lnd.role = "treasury";
  expect(await balances()).toEqual(OLD);
  expect(lnd.pending).not.toHaveBeenCalled();
});

it("a read fails: the total is unknown, and the rest still answers", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  lnd.pending.mockRejectedValue([503, "UnexpectedPendingChannelsErr"]);
  expect(await balances()).toEqual({ ...OLD, member_total_sats: null, on_the_way_sats: null, on_the_way: null });
});
