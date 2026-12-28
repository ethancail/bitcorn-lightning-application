// guards: money, integrity, protocol
// A swap Loop took but didn't confirm in time: how its record is corrected, and
// that nothing but Loop's own word corrects one. Real swapService, poller and
// database; loopd and LND are stand-ins at lightning/loop and lightning/lnd.

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-unconfirmed-"));
process.env.DB_DIR = TMP;
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const loop = vi.hoisted(() => ({
  swaps: [] as any[],
  lists: 0,
  startThrows: null as unknown,
  sent: null as any,
}));
const QUOTE = { swap_fee_sat: 800, prepay_amt_sat: 30_000, miner_fee: 1_200, total_cost_sats: 32_000, conf_target: 6, swap_payment_dest: "" };
const start = vi.hoisted(() => (params: any) => {
  loop.sent = params;
  if (loop.startThrows) throw loop.startThrows;
  return { swap_hash: "aa", id: "aa", server_message: "", htlc_address: "" };
});
vi.mock("../lightning/loop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lightning/loop")>()),
  listLoopSwaps: async () => { loop.lists++; return loop.swaps; },
  getLoopOutQuote: async () => QUOTE,
  getLoopInQuote: async () => ({ swap_fee_sat: 800, htlc_publish_fee_sat: 1_200, cltv_delta: 0, conf_target: 6, total_cost_sats: 2_000 }),
  executeLoopOutSwap: async (p: any) => start(p),
  executeLoopInSwap: async (p: any) => start(p),
}));
vi.mock("../lightning/lnd", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lightning/lnd")>()),
  probeLoopOutPaymentRoute: async () => ({ routable: true, feeSat: 1 }),
}));

const NODE = "02aa";
const AMOUNT = 300_000;
let db: typeof import("../db").db;
let service: typeof import("./swapService");
let poll: () => Promise<void>;
let unconfirmed: typeof import("./unconfirmed");
let ceilingsFor: typeof import("./swapCeilings").ceilingsFor;

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const { runMigrations } = await import("../db/migrate");
  runMigrations();
  ({ db } = await import("../db"));
  service = await import("./swapService");
  ({ pollSwapStatuses: poll } = await import("./swapPoller"));
  unconfirmed = await import("./unconfirmed");
  ({ ceilingsFor } = await import("./swapCeilings"));
});

beforeEach(() => {
  for (const t of ["swap_events", "swap_executions", "swap_requests"]) db.prepare(`DELETE FROM ${t}`).run();
  Object.assign(loop, { swaps: [], lists: 0, startThrows: null, sent: null });
  unconfirmed.resetUnconfirmedForTests();
});

const lost = (code: number) => Object.assign(new Error(`Loop RPC failed (code ${code})`), { code });

/** Start a swap whose answer is `error`; the request's id. */
async function startLosing(error: unknown, type: "loop_out" | "loop_in" = "loop_out"): Promise<string> {
  loop.startThrows = error;
  const base = { nodePubkey: NODE, role: "member" as const, amountSat: AMOUNT };
  const { swapRequest } = type === "loop_out" ? await service.createLoopOutQuote(base) : await service.createLoopInQuote(base);
  await expect(service.initiateSwap(swapRequest.id, type === "loop_out" ? "bcrt1qmember" : undefined, { ...ceilingsFor(swapRequest) })).rejects.toThrow();
  return swapRequest.id;
}
const listed = (over: Record<string, unknown> = {}) => ({
  id: "beef", type: "LOOP_OUT", state: "INITIATED", amount: AMOUNT, cost_server: 0, cost_onchain: 0, cost_offchain: 0,
  initiation_time: Date.now() * 1e6, last_update_time: 0, failure_reason: null, outgoing_channels: [], label: loop.sent.label, ...over,
});
const request = (id: string) => db.prepare("SELECT status, failure_reason FROM swap_requests WHERE id = ?").get(id);
const executions = (id: string) => db.prepare("SELECT provider_swap_id FROM swap_executions WHERE swap_request_id = ?").all(id);

describe("Loop answered too late, or not at all", () => {
  it.each(["loop_out", "loop_in"] as const)("%s: the record becomes Loop's once Loop lists the swap, with one execution, and the event keeps the old one", async (type) => {
    const id = await startLosing(lost(4), type);
    expect(request(id)).toEqual({ status: "failed", failure_reason: "outcome_unknown" });
    loop.swaps = [listed({ state: "SUCCESS", type: type === "loop_in" ? "LOOP_IN" : "LOOP_OUT" })];
    await poll();
    await poll();
    expect(request(id)).toEqual({ status: "completed", failure_reason: null });
    expect(executions(id)).toEqual([{ provider_swap_id: "beef" }]);
    const event = service.getSwapEvents(id).find((e) => e.event_type === "corrected_from_loop");
    expect(JSON.parse(event!.event_json)).toMatchObject({ previous_status: "failed", previous_failure_reason: "outcome_unknown" });
  });

  it.each([
    ["another label", { label: "bitcorn-someone-else" }],
    ["no label", { label: "" }],
    ["another amount", { amount: AMOUNT + 1 }],
    ["another type", { type: "LOOP_IN" }],
  ])("a swap with %s corrects nothing", async (_name, over) => {
    const id = await startLosing(lost(14));
    loop.swaps = [listed(over)];
    await poll();
    expect(request(id)).toEqual({ status: "failed", failure_reason: "outcome_unknown" });
    expect(executions(id)).toEqual([]);
  });

  it("not in Loop's list yet: nothing changes, and it is still corrected when Loop lists it an hour later", async () => {
    const id = await startLosing(lost(4));
    await poll();
    expect(request(id)).toEqual({ status: "failed", failure_reason: "outcome_unknown" });
    db.prepare("UPDATE swap_requests SET updated_at = updated_at - 3600000").run();
    await poll(); // asked within the last ten minutes: not again yet
    expect(loop.lists).toBe(1);
    unconfirmed.resetUnconfirmedForTests();
    loop.swaps = [listed()];
    await poll();
    expect(request(id)).toMatchObject({ status: "initiated" });
  });

  it("BitCorn stopped in the middle: the row an earlier process left is corrected at the first tick", async () => {
    const id = await startLosing(lost(4));
    db.prepare("UPDATE swap_requests SET status = 'initiating', failure_reason = NULL, updated_at = updated_at - 60000").run();
    loop.swaps = [listed()];
    await poll();
    expect(request(id)).toMatchObject({ status: "initiated" });
  });
});

describe("the daily limit", () => {
  it("counts a withdrawal that may have started, and not one Loop refused", async () => {
    const { getMemberSwapLimits } = await import("./swapLimits");
    const left = async () => (await getMemberSwapLimits(NODE)).loop_out.daily_remaining_sats;
    const before = await left();
    const refused = await startLosing(lost(2));
    expect(request(refused)).toMatchObject({ status: "failed", failure_reason: expect.stringContaining("code 2") });
    expect(await left()).toBe(before);
    await startLosing(lost(4));
    expect(await left()).toBe(before - AMOUNT);
  });
});

it("the vendored Loop definition carries the label both ways", async () => {
  const { packageDef } = await vi.importActual<typeof import("../lightning/loop")>("../lightning/loop");
  const { LoopOut, ListSwaps } = (packageDef as any)["looprpc.SwapClient"];
  expect(LoopOut.requestDeserialize(LoopOut.requestSerialize({ label: "bitcorn-x" })).label).toBe("bitcorn-x");
  const list = ListSwaps.responseSerialize({ swaps: [{ label: "bitcorn-x" }] });
  expect(ListSwaps.responseDeserialize(list).swaps[0].label).toBe("bitcorn-x");
});
