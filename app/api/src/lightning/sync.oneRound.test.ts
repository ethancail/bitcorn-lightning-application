// guards: integrity
// catches: two sync rounds writing over each other, LND asked twice for the same thing, or a failed read emptying (or stopping) what the member sees
//
// Real database and real persist steps; only LND's answers are doubles.

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";

const TMP_DB = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-sync-round-"));
process.env.DB_DIR = TMP_DB;
process.env.LND_SYNC_TIMING_LEVEL = "off";
afterAll(() => fs.rmSync(TMP_DB, { recursive: true, force: true }));

const lnd = vi.hoisted(() => ({ height: 100, reads: [] as string[], hold: null as Promise<void> | null, failChannels: false }));
vi.mock("./lnd", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lnd")>()),
  isLndAvailable: () => true,
  getLndInfo: async () => {
    lnd.reads.push("info");
    const block_height = lnd.height;
    await lnd.hold;
    return { public_key: "02" + "11".repeat(32), synced_to_chain: true, block_height };
  },
  getLndPeers: async () => { lnd.reads.push("peers"); return { peers: [] }; },
  getLndChannels: async () => {
    lnd.reads.push("channels");
    if (lnd.failChannels) throw new Error("ETIMEDOUT");
    return { channels: [{ id: "800000x1x0", partner_public_key: "03" + "ab".repeat(32), capacity: 9, local_balance: lnd.height, remote_balance: 1, is_active: true }] };
  },
  getLndInvoices: async () => { lnd.reads.push("invoices"); return { invoices: [] }; },
  getLndForwards: async () => { lnd.reads.push("forwards"); return { forwards: [] }; },
}));

(await import("../db/migrate")).runMigrations();
const { db } = await import("../db");
const { syncLndState, syncLndStateFromNow } = await import("./sync");

const seen = () => ({
  height: (db.prepare("SELECT block_height AS h FROM lnd_node_info WHERE id = 1").get() as { h: number }).h,
  balance: (db.prepare("SELECT local_balance_sat AS b FROM lnd_channels").get() as { b: number }).b,
});
const EACH_ONCE = ["info", "peers", "channels", "invoices", "forwards"];

beforeEach(() => { lnd.reads = []; lnd.hold = null; lnd.failChannels = false; });

it("a round asks LND for each thing once, and stores it", async () => {
  await syncLndState();
  expect(lnd.reads).toEqual(EACH_ONCE);
  expect(seen()).toEqual({ height: 100, balance: 100 });
});

it("a second start joins the round that runs; one asked for from now waits, then reads anew", async () => {
  let release!: () => void;
  lnd.hold = new Promise((r) => { release = r; });
  const first = syncLndState();
  const second = syncLndState();
  const fromNow = syncLndStateFromNow();
  lnd.height = 101;
  release();
  await Promise.all([first, second]);
  expect(seen().height).toBe(100);
  await fromNow;
  expect(seen()).toEqual({ height: 101, balance: 101 });
  expect(lnd.reads).toEqual([...EACH_ONCE, ...EACH_ONCE]);
});

it("a failed channel read keeps what was there, and the next round runs", async () => {
  lnd.height = 102;
  lnd.failChannels = true;
  await expect(syncLndState()).rejects.toThrow("ETIMEDOUT");
  expect(seen()).toEqual({ height: 101, balance: 101 });
  lnd.failChannels = false;
  await syncLndState();
  expect(seen()).toEqual({ height: 102, balance: 102 });
});
