// guards: money, trust, integrity, logic
// catches: the count of swaps in flight reading our never-closed rows instead of Loop
// The treasury's Loop Outs (Ethan's rulings, 2026-12-22): the button, POST
// /api/admin/swaps/loop-out, pays the treasury's own wallet and nothing else,
// and both ways in (the button and POST /api/treasury/rebalance/loop-out) obey
// the same limits. One refuse and one permit case per guard;
// every refusal is checked to have started no swap.
//
// Driven through the real handleRequest: the real confirmation gate, handlers,
// swapService, guards and loss record, on a temp-dir database the real
// migration runner builds. Only the node read and the loopd and LND calls are
// stubbed.

import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { PassThrough } from "stream";
import type http from "http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIRMATION_HEADER } from "../utils/action-confirmation";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-treasury-loop-out-test-"));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
process.env.DB_DIR = path.join(TMP, "db");
process.env.SECRETS_DIR = path.join(TMP, "secrets");

const TREASURY = "02" + "11".repeat(32);
const OWN_ADDRESS = "bc1qtreasuryownwallet";
const OTHER_ADDRESS = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";
const BIG = "800000x1x0";
const SMALL = "800000x2x0";

// The quote every case gets: 2,035 sats of fees and a 30,000-sat prepay, which
// is part of the amount and not a fee.
const SWAP_FEE = 835;
const MINER_FEE = 1_200;
const FEES = SWAP_FEE + MINER_FEE;
const PREPAY = 30_000;

const s = vi.hoisted(() => ({
  channels: [] as any[],
  loopOut: vi.fn(),
  address: vi.fn(),
  probe: vi.fn(),
  loopUp: true,
  loopdSwaps: [] as any[],
  payments: [] as any[],
}));

vi.mock("../api/read", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/read")>()),
  getNodeInfo: () => ({ pubkey: TREASURY, node_role: "treasury", membership_status: "unknown" }),
}));
vi.mock("../lightning/loop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lightning/loop")>()),
  isLoopAvailable: async () => (s.loopUp ? { available: true } : { available: false, error: "loopd is down" }),
  getLoopOutTerms: async () => ({ min_swap_amount: 250_000, max_swap_amount: 10_000_000 }),
  getLoopOutQuote: async () => ({
    swap_fee_sat: SWAP_FEE, prepay_amt_sat: PREPAY, miner_fee: MINER_FEE,
    total_cost_sats: FEES + PREPAY, conf_target: 6, swap_payment_dest: "03" + "fb".repeat(32),
  }),
  executeLoopOutSwap: s.loopOut,
  listLoopSwaps: async () => s.loopdSwaps,
}));
vi.mock("../lightning/lnd", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lightning/lnd")>()),
  getLndChannels: async () => ({ channels: s.channels }),
  createLndChainAddress: s.address,
  probeLoopOutPaymentRoute: s.probe,
  getLndPaymentsSince: async () => ({ payments: s.payments }),
}));

let handleRequest: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
let db: import("better-sqlite3").Database;
let ENV: typeof import("../config/env").ENV;
let pollSwapStatuses: typeof import("./swapPoller").pollSwapStatuses;

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  ({ handleRequest } = await import("../index"));
  const { runMigrations } = await import("../db/migrate");
  runMigrations();
  ({ db } = await import("../db"));
  ({ ENV } = await import("../config/env"));
  ({ pollSwapStatuses } = await import("./swapPoller"));
});

const channel = (id: string, capacity: number, local: number) =>
  ({ id, is_active: true, capacity, local_balance: local, remote_balance: capacity - local });

let n = 0;
beforeEach(() => {
  for (const t of ["swap_requests", "swap_executions", "treasury_rebalance_costs", "treasury_rebalance_executions", "lnd_channels"]) {
    db.prepare(`DELETE FROM ${t}`).run();
  }
  setLossCap(5_000);
  ENV.treasuryMaxDailyLoopOutSat = 100_000_000; // out of the way, but for its own cases
  s.channels = [channel(BIG, 4_000_000, 3_500_000)];
  s.loopUp = true;
  s.loopdSwaps = [];
  s.payments = [];
  s.loopOut.mockReset().mockImplementation(async () => ({ swap_hash: `h${++n}`, id: `h${n}`, server_message: "" }));
  s.address.mockReset().mockResolvedValue({ address: OWN_ADDRESS });
  s.probe.mockReset().mockResolvedValue({ routable: true, feeSat: 1 });
});

function setLossCap(sats: number) {
  db.prepare("UPDATE treasury_capital_policy SET max_daily_loss_sats = ?").run(sats);
}

const sha = (v: string) => crypto.createHash("sha256").update(v, "utf8").digest("hex");

function post(url: string, body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  // As the page confirms: every field sent, in the order sent.
  const confirm = sha(Object.entries(body).map(([k, v]) => `${k}=${v}`).join("&"));
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as any).method = "POST";
  (req as any).url = url;
  (req as any).headers = { "content-type": "application/json", [CONFIRMATION_HEADER]: confirm };
  (req as any).socket = { remoteAddress: "127.0.0.1" };
  return new Promise((resolve) => {
    let status = 0;
    let out = "";
    const res = {
      setHeader() {}, getHeader() {},
      writeHead(st: number) { status = st; return res; },
      write(c: any) { out += c; return true; },
      end(c?: any) { if (c) out += c; resolve({ status, body: out ? JSON.parse(out) : null }); },
    } as unknown as http.ServerResponse;
    void handleRequest(req, res);
    setImmediate(() => (req as unknown as PassThrough).end(JSON.stringify(body)));
  });
}

async function quote(amount: number, channelId?: string) {
  const r = await post("/api/admin/swaps/loop-out/quote", { amount_sat: amount, ...(channelId ? { channel_id: channelId } : {}) });
  expect(r.status).toBe(200);
  return r.body as { swap_request: { id: string }; ceilings: Record<string, number>; policy_check: any };
}

const execute = (q: Awaited<ReturnType<typeof quote>>, extra: Record<string, unknown> = {}) =>
  post("/api/admin/swaps/loop-out", { swap_request_id: q.swap_request.id, ...extra, ...q.ceilings });

const row = (id: string) => db.prepare("SELECT * FROM swap_requests WHERE id = ?").get(id) as any;
const losses = () =>
  db.prepare("SELECT tokens, fee_paid_sats, related_channel FROM treasury_rebalance_costs").all() as any[];

/** Refused with `code` at the quote and at execute; no swap, no loss, and the
 *  quote is released, not left half-started. */
async function expectRefused(amount: number, code: string, channelId?: string): Promise<string> {
  const lossesBefore = losses().length;
  const q = await quote(amount, channelId);
  expect(q.policy_check).toMatchObject({ ok: false, code });
  const r = await execute(q);
  expect(r).toMatchObject({ status: 409, body: { error: code } });
  expect(s.loopOut).not.toHaveBeenCalled();
  expect(losses()).toHaveLength(lossesBefore);
  expect(row(q.swap_request.id).status).toBe("quote_created");
  return r.body.detail;
}

async function expectStarted(amount: number, channelId?: string) {
  const q = await quote(amount, channelId);
  expect(q.policy_check).toEqual({ ok: true });
  const r = await execute(q);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect(s.loopOut).toHaveBeenCalledTimes(1);
  return q;
}

/** What loopd lists for an earlier swap. */
const inLoopd = (state: string, channels: string[], failure: string | null = null) => {
  s.loopdSwaps = [{ id: "aa", type: "LOOP_OUT", state, failure_reason: failure, outgoing_channels: channels }];
};

/** An earlier swap in the loss record, which every start writes, whichever way it came. */
const alreadyLoopedOut = (amount: number) =>
  db.prepare("INSERT INTO treasury_rebalance_costs (type, tokens, fee_paid_sats, created_at) VALUES ('loop_out', ?, 0, ?)")
    .run(amount, Date.now());

describe("the quote while Loop is down", () => {
  // Catches: an unclassified 500, or a quote row stored for a Loop that is not there.
  it("answers 503 loop_unavailable and stores nothing", async () => {
    s.loopUp = false;
    const r = await post("/api/admin/swaps/loop-out/quote", { amount_sat: 250_000, channel_id: BIG });
    expect(r).toMatchObject({ status: 503, body: { error: "loop_unavailable" } });
    expect(db.prepare("SELECT COUNT(*) AS n FROM swap_requests").get()).toEqual({ n: 0 });
  });
});

describe("where the bitcoin goes", () => {
  it("a request that carries an address is refused by name, and the quote is untouched", async () => {
    const q = await quote(250_000, BIG);
    const r = await execute(q, { destination_address: OTHER_ADDRESS });
    expect(r).toMatchObject({ status: 400, body: { error: "destination_address_not_accepted" } });
    expect(s.loopOut).not.toHaveBeenCalled();
    expect(row(q.swap_request.id).status).toBe("quote_created");
  });

  it("pays the wallet's own new address, even for an older quote stored with another one", async () => {
    const q = await quote(250_000, BIG);
    db.prepare("UPDATE swap_requests SET destination_address = ? WHERE id = ?").run(OTHER_ADDRESS, q.swap_request.id);
    expect((await execute(q)).status).toBe(200);
    expect(s.loopOut.mock.calls[0][0].dest).toBe(OWN_ADDRESS);
    expect(row(q.swap_request.id).destination_address).toBe(OWN_ADDRESS);
  });

  it("the member withdrawal route, which takes an address, is closed on the treasury", async () => {
    const q = await quote(250_000, BIG);
    const r = await post("/api/swaps/loop-out", {
      swap_request_id: q.swap_request.id, destination_address: OTHER_ADDRESS, ...q.ceilings,
    });
    expect(r).toMatchObject({ status: 403, body: { error: "treasury_uses_swap_operations" } });
    expect(s.loopOut).not.toHaveBeenCalled();
  });
});

describe("the daily loss cap", () => {
  it("refuses a swap whose fees do not fit, and says how much room is left", async () => {
    db.prepare("INSERT INTO treasury_rebalance_costs (type, tokens, fee_paid_sats, created_at) VALUES ('loop_out', 250000, 3000, ?)")
      .run(Date.now());
    expect(await expectRefused(250_000, "daily_loss_cap", BIG)).toContain("1,999");
  });

  it("admits one that fits, not counting the prepay, and records its fees once", async () => {
    await expectStarted(250_000, BIG); // the 30,000 prepay alone is over the 5,000 cap
    expect(losses()).toEqual([{ tokens: 250_000, fee_paid_sats: FEES, related_channel: BIG }]);
  });

  it("refuses at the last step when an automatic swap took the room after the first check", async () => {
    const q = await quote(250_000, BIG);
    s.address.mockImplementation(async () => {
      db.prepare("INSERT INTO treasury_rebalance_costs (type, tokens, fee_paid_sats, created_at) VALUES ('loop_out', 1, 4000, ?)")
        .run(Date.now());
      return { address: OWN_ADDRESS };
    });
    expect(await execute(q)).toMatchObject({ status: 409, body: { error: "daily_loss_cap" } });
    expect(s.loopOut).not.toHaveBeenCalled();
    expect(losses()).toHaveLength(1); // the automatic one alone
    expect(row(q.swap_request.id).status).toBe("quote_created");
  });

  it("a swap loopd refuses to start leaves no loss behind", async () => {
    s.loopOut.mockRejectedValue(Object.assign(new Error("Loop RPC LoopOut failed"), { code: 2 }));
    await execute(await quote(250_000, BIG));
    expect(losses()).toEqual([]);
  });

  it("a swap that may have started (loopd did not answer in time) keeps its loss", async () => {
    s.loopOut.mockRejectedValue(Object.assign(new Error("Loop RPC LoopOut failed"), { code: 4 }));
    await execute(await quote(250_000, BIG));
    expect(losses()).toEqual([{ tokens: 250_000, fee_paid_sats: FEES, related_channel: BIG }]);
  });

  it("once loopd lists that swap, its loss is tied to it, so it can be settled", async () => {
    s.loopOut.mockRejectedValue(Object.assign(new Error("Loop RPC LoopOut failed"), { code: 4 }));
    await execute(await quote(250_000, BIG));
    inLoopd("INITIATED", [BIG]);
    Object.assign(s.loopdSwaps[0], { id: "beef", type: "LOOP_OUT", amount: 250_000, label: s.loopOut.mock.calls[0][0].label });
    await pollSwapStatuses();
    expect(db.prepare("SELECT swap_id, prepay_sat FROM treasury_rebalance_costs").all()).toEqual([
      { swap_id: "beef", prepay_sat: PREPAY },
    ]);
  });
});

describe("the channel's own limits", () => {
  // What leaves the channel at most: the amount, the swap fee and the two
  // routing ceilings (1% of the amount, 1% of the prepay).
  const leaves = (amount: number) => amount + SWAP_FEE + amount / 100 + PREPAY / 100;

  it("floor: refuses a swap that would leave the channel under the kept reserve", async () => {
    s.channels = [channel(BIG, 4_000_000, leaves(500_000) + 100_000 - 1)];
    await expectRefused(500_000, "channel_floor", BIG);
  });

  it("floor: admits one that leaves exactly the reserve", async () => {
    s.channels = [channel(BIG, 4_000_000, leaves(500_000) + 100_000)];
    await expectStarted(500_000, BIG);
  });

  it("floor: two swaps confirmed at the same moment do not both go, when the channel has room for one", async () => {
    s.channels = [channel(BIG, 4_000_000, leaves(250_000) + 100_000)];
    // Hold each start past its checks, so the second is checked before the first has moved anything.
    s.address.mockImplementation(() => new Promise((r) => setTimeout(() => r({ address: OWN_ADDRESS }), 100)));
    const [a, b] = [await quote(250_000, BIG), await quote(250_000, BIG)];
    const got = await Promise.all([execute(a), execute(b)]);
    expect(got.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(s.loopOut).toHaveBeenCalledTimes(1);
  });

  it("half: refuses more than half the channel's size", async () => {
    await expectRefused(2_000_001, "channel_half_capacity", BIG);
  });

  it("half: admits exactly half", async () => {
    await expectStarted(2_000_000, BIG);
  });

  it("refuses a second swap from a channel whose last one is still running", async () => {
    inLoopd("HTLC_PUBLISHED", [BIG]);
    await expectRefused(250_000, "swap_in_flight", BIG);
  });

  it("admits one when the last has finished", async () => {
    inLoopd("SUCCESS", [BIG]);
    await expectStarted(250_000, BIG);
  });

  it("no channel chosen: loopd may use every channel that passes the limits, and only those", async () => {
    // The fullest has no route by LND's reckoning; the second is too small for the 50% rule.
    s.channels = [channel(BIG, 4_000_000, 3_900_000), channel(SMALL, 400_000, 390_000), channel("800000x3x0", 4_000_000, 2_000_000)];
    s.probe.mockImplementation(async (_dest: string, _amt: number, via: string) =>
      via === BIG ? { routable: false } : { routable: true, feeSat: 1 });
    const q = await expectStarted(250_000);
    const allowed = [BIG, "800000x3x0"];
    expect(s.loopOut.mock.calls[0][0].outgoing_chan_set).toEqual(allowed);
    // The record names no single channel, since loopd chooses; the event lists the ones it had.
    expect(row(q.swap_request.id).channel_id).toBeNull();
    const event = db.prepare("SELECT event_json FROM swap_events WHERE swap_request_id = ? AND event_type = 'route_probed'")
      .get(q.swap_request.id) as { event_json: string };
    expect(JSON.parse(event.event_json).allowed_channel_ids).toEqual(allowed);
  });

  it("no channel chosen: refuses when no channel that passes has a route", async () => {
    s.channels = [channel(BIG, 4_000_000, 3_900_000), channel("800000x3x0", 4_000_000, 2_000_000)];
    s.probe.mockResolvedValue({ routable: false });
    const r = await execute(await quote(250_000));
    expect(r).toMatchObject({ status: 409, body: { error: "route_not_found" } });
    expect(s.loopOut).not.toHaveBeenCalled();
  });

  it("no channel chosen: refuses when none passes the limits", async () => {
    s.channels = [channel(SMALL, 400_000, 390_000)];
    await expectRefused(250_000, "channel_half_capacity");
  });
});

describe("the daily amount limit", () => {
  beforeEach(() => {
    alreadyLoopedOut(500_000);
    alreadyLoopedOut(300_000);
  });

  it("refuses what goes over it, counting manual and automatic swaps", async () => {
    ENV.treasuryMaxDailyLoopOutSat = 1_049_999;
    expect(await expectRefused(250_000, "daily_amount_limit", BIG)).toContain("249,999");
  });

  it("admits what just fits", async () => {
    ENV.treasuryMaxDailyLoopOutSat = 1_050_000;
    await expectStarted(250_000, BIG);
  });

  it("counts a start loopd did not answer: that swap may be running", async () => {
    ENV.treasuryMaxDailyLoopOutSat = 1_250_000;
    s.loopOut.mockRejectedValueOnce(Object.assign(new Error("Loop RPC LoopOut failed"), { code: 4 }));
    await execute(await quote(250_000, BIG));
    s.loopOut.mockClear();
    db.prepare("UPDATE treasury_rebalance_costs SET created_at = created_at - 3600000").run(); // until then it is refused as unconfirmed
    await expectRefused(250_000, "daily_amount_limit", BIG);
  });
});

// What each case below catches: money leaving by the API route, or by the
// automatic rebalance, that the button would have refused.
describe("POST /api/treasury/rebalance/loop-out has the button's limits", () => {
  const viaApi = (amount: number) =>
    post("/api/treasury/rebalance/loop-out", { channel_id: BIG, amount_sats: amount });
  const leaves = (amount: number) => amount + SWAP_FEE + amount / 100 + PREPAY / 100;

  it.each<[string, number, () => void]>([
    ["channel_floor", 500_000, () => { s.channels = [channel(BIG, 4_000_000, leaves(500_000) + 100_000 - 1)]; }],
    ["daily_amount_limit", 250_000, () => { ENV.treasuryMaxDailyLoopOutSat = 249_999; }],
    ["channel_half_capacity", 2_000_001, () => {}],
    ["channel_unavailable", 250_000, () => { s.channels[0].is_active = false; }],
    ["swap_in_flight", 250_000, () => inLoopd("INITIATED", [BIG])],
  ])("refuses: %s", async (code, amount, arrange) => {
    arrange();
    const r = await viaApi(amount);
    expect(r).toMatchObject({ status: 409, body: { error: code } });
    expect(s.loopOut).not.toHaveBeenCalled();
    expect(losses()).toEqual([]);
  });

  it("admits a swap that just fits every one of them", async () => {
    s.channels = [channel(BIG, 1_000_000, leaves(500_000) + 100_000)];
    inLoopd("SUCCESS", [BIG]);
    alreadyLoopedOut(250_000);
    ENV.treasuryMaxDailyLoopOutSat = 750_000;
    expect(await viaApi(500_000)).toMatchObject({ status: 200, body: { ok: true } });
    expect(s.loopOut).toHaveBeenCalledTimes(1);
  });

  it("starts one at a time with the button: the second is refused, not queued", async () => {
    s.address.mockImplementation(() => new Promise((r) => setTimeout(() => r({ address: OWN_ADDRESS }), 100)));
    const q = await quote(250_000, BIG);
    const got = await Promise.all([execute(q), viaApi(250_000)]);
    expect(got.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(got.find((r) => r.status === 409)!.body.error).toBe("swap_in_progress");
    expect(s.loopOut).toHaveBeenCalledTimes(1);
  });
});

// loopd is asked, not our rows: nothing closes a rebalance route's row, and one
// could block its channel for good.
describe("a channel is busy only while loopd may still pay from it", () => {
  it.each<[string, string, string[], string | null]>([
    ["one of several channels a running swap may use", "INITIATED", [SMALL, BIG], null],
    ["a running swap that may use any channel", "INITIATED", [], null],
    ["a failure loopd calls temporary: it resumes the swap", "FAILED", [BIG], "FAILURE_REASON_TEMPORARY"],
  ])("refused: %s", async (_name, state, channels, failure) => {
    inLoopd(state, channels, failure);
    await expectRefused(250_000, "swap_in_flight", BIG);
  });

  it.each([
    ["the button", async () => { await execute(await quote(250_000, BIG)); }],
    ["the API route", async () => { await post("/api/treasury/rebalance/loop-out", { channel_id: BIG, amount_sats: 250_000 }); }],
  ])("%s lost Loop's answer, and Loop doesn't list the swap: nothing more starts for an hour, on any channel; then it does", async (_name, start) => {
    s.channels.push(channel("800000x3x0", 4_000_000, 3_500_000));
    s.loopOut.mockRejectedValueOnce(Object.assign(new Error("timeout"), { code: 4 }));
    await start();
    s.loopOut.mockClear();
    await expectRefused(250_000, "swap_in_flight", "800000x3x0");
    db.prepare("UPDATE treasury_rebalance_costs SET created_at = created_at - 3600000").run();
    await expectStarted(250_000, "800000x3x0");
  });

  it("Loop refused the last one: the next starts at once", async () => {
    s.loopOut.mockRejectedValueOnce(Object.assign(new Error("amount too low"), { code: 2 }));
    await execute(await quote(250_000, BIG));
    s.loopOut.mockClear();
    await expectStarted(250_000, BIG);
  });

  it("the API route starts again although an old row was left \"submitted\"", async () => {
    db.prepare(`
      INSERT INTO lnd_channels (channel_id, peer_pubkey, capacity_sat, local_balance_sat, remote_balance_sat, active, private, updated_at)
      VALUES (?, 'peer', 4000000, 3500000, 500000, 1, 0, ?)
    `).run(BIG, Date.now());
    db.prepare(`
      INSERT INTO treasury_rebalance_executions
        (type, tokens, outgoing_channel, incoming_channel, max_fee_sats, status, payment_hash, created_at)
      VALUES ('loop_out', 250000, ?, ?, 0, 'submitted', 'aa', ?)
    `).run(BIG, BIG, Date.now() - 3_600_000);
    inLoopd("FAILED", [BIG], "FAILURE_REASON_OFFCHAIN");
    const r = await post("/api/treasury/rebalance/loop-out", { channel_id: BIG, amount_sats: 1_500_000 });
    expect(r.body).toMatchObject({ ok: true, channel_id: BIG, amount_sats: 1_500_000 });
  });
});

describe("a swap that failed after it started, in the loss record", () => {
  const OFFCHAIN = "FAILURE_REASON_OFFCHAIN";
  const loopdReports = async (state: string, failure: string | null, cost = 0) => {
    inLoopd(state, [BIG], failure);
    Object.assign(s.loopdSwaps[0], { id: `h${n}`, cost_server: cost, cost_onchain: 0, cost_offchain: 0 });
    await pollSwapStatuses();
  };
  const charged = [{ tokens: 250_000, fee_paid_sats: FEES, related_channel: BIG }];

  // Catches: failures that cost nothing stopping every Loop Out for a day.
  it.each([
    ["the button", async () => { await expectStarted(250_000, BIG); }],
    ["the API route", async () => { await post("/api/treasury/rebalance/loop-out", { channel_id: BIG, amount_sats: 250_000 }); }],
  ])("%s: the charge is taken back when loopd reports it failed at no cost", async (_name, start) => {
    await start();
    await loopdReports("INITIATED", null); // a poll while it runs settles nothing
    expect(losses()).toEqual(charged);
    await loopdReports("FAILED", OFFCHAIN);
    expect(losses()).toEqual([]);
  });

  // Catches: the loss cap forgetting sats that left, or still may.
  it.each<[string, () => Promise<void>]>([
    ["it is still running", () => loopdReports("INITIATED", null)],
    ["loopd calls the failure temporary and resumes it", () => loopdReports("FAILED", "FAILURE_REASON_TEMPORARY")],
    ["its payments may not have ended", () => loopdReports("FAILED", "FAILURE_REASON_TIMEOUT")],
    ["LND paid the prepay, which loopd leaves out of the cost", async () => {
      s.payments = [{ tokens: PREPAY, is_confirmed: true }];
      await loopdReports("FAILED", OFFCHAIN);
    }],
    ["it succeeded", () => loopdReports("SUCCESS", null)],
  ])("the charge stays when %s", async (_name, report) => {
    await expectStarted(250_000, BIG);
    await report();
    expect(losses()).toEqual(charged);
  });

  // Catches: a charge that stays an estimate although its swap ran, because the app didn't hear Loop's answer.
  it.each([
    ["the button", async () => {
      await execute(await quote(250_000, BIG));
      db.prepare("DELETE FROM swap_events WHERE event_type = 'initiation_failed'").run(); // a stop writes nothing
    }],
    ["the API route", async () => { await post("/api/treasury/rebalance/loop-out", { channel_id: BIG, amount_sats: 250_000 }); }],
  ])("%s: Loop's answer never came, and the swap ran: the charge finds it and takes its real cost", async (_name, start) => {
    s.loopOut.mockRejectedValueOnce(Object.assign(new Error("connection dropped"), { code: 14 }));
    await start();
    expect(losses()).toEqual(charged);
    await pollSwapStatuses(); // Loop doesn't list it yet: that proves nothing
    expect(losses()).toEqual(charged);
    n++;
    inLoopd("SUCCESS", [BIG]);
    Object.assign(s.loopdSwaps[0], {
      id: `h${n}`, label: s.loopOut.mock.calls[0][0].label, amount: 250_000, cost_server: 30_004, cost_onchain: 0, cost_offchain: 0,
    });
    await pollSwapStatuses();
    expect(losses()).toEqual([{ ...charged[0], fee_paid_sats: 30_004 }]);
  });

  // SUCCESS catches: the Lightning routing a swap paid left out of the daily loss.
  it.each([["FAILED", OFFCHAIN], ["SUCCESS", null]])("%s: a higher cost that loopd reports replaces the charge, once", async (state, reason) => {
    await expectStarted(250_000, BIG);
    await loopdReports(state, reason, 30_004);
    await loopdReports(state, reason, 0);
    expect(losses()).toEqual([{ ...charged[0], fee_paid_sats: 30_004 }]);
  });
});

describe("GET /api/treasury/rebalance/loop-out/status", () => {
  const inFlight = async () => {
    const req = { method: "GET", url: "/api/treasury/rebalance/loop-out/status", headers: {}, socket: { remoteAddress: "127.0.0.1" } };
    let out = "";
    const res = { setHeader() {}, getHeader() {}, writeHead() { return res; }, end(c?: any) { out = c; } };
    await handleRequest(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse);
    return JSON.parse(out).in_flight_swaps;
  };

  // Catches: a swap that ended long ago counted as running, a running one left out,
  // and "none" said when Loop can't be asked.
  it("counts the Loop Outs Loop still runs, not our rows, and says null when Loop doesn't answer", async () => {
    db.prepare(`
      INSERT INTO treasury_rebalance_executions
        (type, tokens, outgoing_channel, incoming_channel, max_fee_sats, status, payment_hash, created_at)
      VALUES ('loop_out', 250000, ?, ?, 0, 'submitted', 'aa', 1773200000000)
    `).run(BIG, BIG);
    inLoopd("SUCCESS", [BIG]);
    expect(await inFlight()).toBe(0);
    await expectStarted(250_000, BIG); // by the button, which writes no such row
    inLoopd("INITIATED", [BIG]);
    expect(await inFlight()).toBe(1);
    s.loopUp = false;
    expect(await inFlight()).toBeNull();
  });
});
