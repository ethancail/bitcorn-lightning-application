// guards: money, integrity
// A channel opening left unfinished for an hour is written off only when LND
// says it has no such channel: a wrong write-off loosens the daily limits.

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-stale-open-"));
process.env.DB_DIR = TMP;
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const lnd = vi.hoisted(() => ({ pending: [] as any[], transactions: [] as any[], down: false }));
vi.mock("../lightning/lnd", () => ({
  getLndPendingChannels: async () => {
    if (lnd.down) throw new Error("ETIMEDOUT");
    return { pending_channels: lnd.pending };
  },
  getLndChainTransactions: async () => ({ transactions: lnd.transactions }),
}));

(await import("../db/migrate")).runMigrations();
const { db } = await import("../db");
const { settleStaleExpansions } = await import("./treasury-expansion");

const HOUR = 3_600_000;
const PEER = "02" + "ab".repeat(32);
const START = Date.now() - 2 * HOUR;
const stuck = (at = START) =>
  db.prepare("INSERT INTO treasury_expansion_executions (peer_pubkey, requested_capacity_sats, status, created_at) VALUES (?, 1000000, 'requested', ?)").run(PEER, at);
const channel = (transaction_id: string, more: object = {}) =>
  ({ partner_public_key: PEER, capacity: 1_000_000, is_partner_initiated: false, transaction_id, ...more }) as any;
const sent = (id: string, at: number) => ({ id, created_at: new Date(at).toISOString() });
const rows = () => db.prepare("SELECT status, funding_txid FROM treasury_expansion_executions ORDER BY id").all();

beforeEach(() => {
  db.prepare("DELETE FROM treasury_expansion_executions").run();
  Object.assign(lnd, { pending: [], transactions: [], down: false });
});

it("is recorded as opened when LND has the channel, open or still opening, each transaction once", async () => {
  stuck();
  stuck();
  lnd.pending = [channel("new-1", { is_opening: true })];
  lnd.transactions = [sent("new-1", START + 1_000), sent("new-2", START + 2_000)];
  await settleStaleExpansions([channel("new-2")]);
  expect(rows()).toEqual([
    { status: "succeeded", funding_txid: "new-1" },
    { status: "succeeded", funding_txid: "new-2" },
  ]);
});

it("is written off when LND has no such channel: an older one, or the peer's own, is not it", async () => {
  stuck();
  lnd.transactions = [sent("old", START - 30 * 24 * HOUR)];
  await settleStaleExpansions([channel("old"), channel("theirs", { is_partner_initiated: true })]);
  expect(rows()).toEqual([{ status: "failed", funding_txid: null }]);
});

it("stays as it is while LND doesn't answer, or before the hour is over", async () => {
  stuck();
  lnd.down = true;
  await expect(settleStaleExpansions([])).rejects.toThrow("ETIMEDOUT");
  expect(rows()).toEqual([{ status: "requested", funding_txid: null }]);
  lnd.down = false;
  db.prepare("DELETE FROM treasury_expansion_executions").run();
  stuck(Date.now() - HOUR / 2);
  await settleStaleExpansions([]);
  expect(rows()).toEqual([{ status: "requested", funding_txid: null }]);
});
