// guards: money
// R50(4), ruled by R59(1) [RELAYED — drive-mode arc chat, 2026-11-12]: the
// per-transfer fee limit is ONE dollar figure (R48). The percent limit is
// REMOVED from code and API; the fee_limit_pct_bps column (migration 076)
// stays in the table, unread, with no migration.
//   (d) no price: the cards are NOT flagged (R59(2)), and the server says the
//       limit could not be checked; with a price it says it was
//   (f) no fee_limit_pct_bps / feeLimitPct* reference in app/api/src outside
//       the migrations, their tests, and THIS file (which names the column
//       to look for it)
//
// Harness: swapOptions.route.test.ts's (real migrations on a temp-dir DB;
// loopd, lnd's wallet, node info and the cached rate stubbed), with the rate
// a variable.

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP_DB = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-no-fee-percent-"));
process.env.DB_DIR = TMP_DB;
const HUB = "02b759b1552f6471599420c9aa8b7fb52c0a343ecc8a06157b452b5a3b107a1bca";
process.env.TREASURY_PUBKEY = HUB;
const ME = "02" + "11".repeat(32);

const live = vi.hoisted(() => ({ usd: 100_000 as number | null }));
vi.mock("../lightning/loop", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lightning/loop")>();
  return {
    ...actual,
    getLoopOutTerms: vi.fn(async () => ({ min_swap_amount: 250_000, max_swap_amount: 2_000_000 })),
    getLoopInTerms: vi.fn(async () => ({ min_swap_amount: 100_000, max_swap_amount: 3_000_000 })),
    // swapOptions.route.test.ts's quotes: 1% + a 3,000 sweep out; 0.5% + 2,000 in.
    getLoopOutQuote: vi.fn(async (amt: number) => ({ swap_fee_sat: Math.ceil(amt / 100), prepay_amt_sat: 30_000, miner_fee: 3_000, total_cost_sats: 0, conf_target: 6, swap_payment_dest: "" })),
    getLoopInQuote: vi.fn(async (amt: number) => ({ swap_fee_sat: Math.ceil(amt / 200), htlc_publish_fee_sat: 2_000, cltv_delta: 0, conf_target: 6, total_cost_sats: 0 })),
  };
});
vi.mock("../lightning/lnd", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lightning/lnd")>();
  return {
    ...actual,
    getLndChainBalance: vi.fn(async () => ({ chain_balance: 100_000_000 })),
    getLndChainFeeRate: vi.fn(async () => ({ tokens_per_vbyte: 2 })),
  };
});
vi.mock("../api/read", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/read")>();
  return { ...actual, getNodeInfo: () => ({ pubkey: ME, node_role: "member", membership_status: "active_member" }) };
});
vi.mock("../price/btcUsdCache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../price/btcUsdCache")>();
  return {
    ...actual,
    getBtcUsd: () => ({ usd: live.usd, source: "coinbase", fetched_at: 1, age_ms: 0, state: live.usd == null ? "none" : "fresh" }),
  };
});

const { handleRequest } = await import("../index");
const { runMigrations } = await import("../db/migrate");
runMigrations();
const { db } = await import("../db");
const { clearSwapOptionsQuoteCache } = await import("../swaps/swapOptions");

afterAll(() => fs.rmSync(TMP_DB, { recursive: true, force: true }));

/** A non-funder hub channel: room to send = local − 10,000, room to receive =
 *  remote − 10,000. Commit fee 872 on an anchor channel (the golden inputs). */
function hub(local: number, remote: number) {
  db.prepare("DELETE FROM lnd_channels").run();
  db.prepare(`
    INSERT INTO lnd_channels (channel_id, peer_pubkey, capacity_sat, local_balance_sat, remote_balance_sat,
      active, private, updated_at, local_reserve_sat, remote_reserve_sat, commit_fee_sat, commitment_type, is_initiator)
    VALUES ('800000x1x0', ?, 1000000, ?, ?, 1, 0, ?, 10000, 10000, 872, 'anchor', 0)
  `).run(HUB, local, remote, Date.now());
}

function role(r: "farmer" | "merchant" | "unknown") {
  db.prepare("UPDATE member_liquidity_advisor_config SET channel_role = ? WHERE id = 1").run(r);
}

beforeEach(() => {
  clearSwapOptionsQuoteCache();
  live.usd = 100_000;
  db.prepare("DELETE FROM member_transfer_settings").run();
  db.prepare("DELETE FROM fee_estimate_samples").run();
  role("unknown");
});

async function get(url: string): Promise<{ status: number; body: any }> {
  let status = 0;
  let out = "";
  const res: any = { setHeader() {}, writeHead(s: number) { status = s; return res; }, end(c?: string) { if (c) out += c; return res; } };
  await handleRequest({ method: "GET", url, headers: {} } as any, res);
  return { status, body: JSON.parse(out) };
}

const nowCard = (b: any) => b.cards.find((c: any) => c.key === "now");

describe("(d) no price (R59(2)): not flagged, and said to be unchecked", () => {
  it("Top Up with no rate: the card carries its fee in sats and is not flagged; the limit is unchecked", async () => {
    live.usd = null;
    hub(500_000, 490_000);
    const { body } = await get("/api/swaps/options?direction=loop_in");
    expect(nowCard(body).fee_sats).toBe(2_500);
    expect(nowCard(body).over_fee_limit).toBe(false);
    expect(body.reason).not.toBe("over_fee_limit");
    expect(body.fee_limit_checked).toBe(false);
  });

  it("with a rate the limit is checked", async () => {
    hub(500_000, 490_000);
    const { body } = await get("/api/swaps/options?direction=loop_in");
    expect(body.fee_limit_checked).toBe(true);
  });
});

describe("(f) static: nothing in app/api/src reads the percent", () => {
  const SRC = path.resolve(__dirname, "..");
  const PATTERN = /fee_limit_pct_bps|feeLimitPct/;
  const SELF = path.relative(SRC, __filename);
  const allowed = (rel: string) =>
    rel.startsWith(`db${path.sep}migrations${path.sep}`) || /^db[\\/]migrate\.[^\\/]+\.test\.ts$/.test(rel) || rel === SELF;

  function walk(dir: string, out: string[] = []): string[] {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      if (fs.statSync(p).isDirectory()) walk(p, out);
      else if (/\.(ts|tsx|sql)$/.test(name)) out.push(p);
    }
    return out;
  }

  it("no reference outside the migrations, their tests and this file", () => {
    const files = walk(SRC);
    const hits = files
      .map((p) => path.relative(SRC, p))
      .filter((rel) => !allowed(rel) && PATTERN.test(fs.readFileSync(path.join(SRC, rel), "utf8")));
    expect(hits).toEqual([]);
  });

  it("anti-vacuity: the scan reads the tree and would find the column (076 names it)", () => {
    const files = walk(SRC).map((p) => path.relative(SRC, p));
    expect(files.length).toBeGreaterThan(100);
    const m076 = files.find((f) => /076_.*\.sql$/.test(f));
    expect(m076).toBeDefined();
    expect(PATTERN.test(fs.readFileSync(path.join(SRC, m076!), "utf8"))).toBe(true);
  });
});
