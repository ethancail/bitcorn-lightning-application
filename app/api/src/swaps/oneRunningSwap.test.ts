// guards: money
// A member's second withdrawal or top-up while one is running: refused before
// Loop is asked, and allowed again once nothing has changed for a day.
// And the daily limit: a quote leaves it alone, and it holds at the start.
// Real swapService and database; loopd and LND are stand-ins.

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-one-running-"));
process.env.DB_DIR = TMP;
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const start = vi.hoisted(() => vi.fn(async () => ({ swap_hash: Math.random().toString(36), id: "x", server_message: "", htlc_address: "" })));
vi.mock("../lightning/loop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lightning/loop")>()),
  getLoopOutQuote: async () => ({ swap_fee_sat: 800, prepay_amt_sat: 30_000, miner_fee: 1_200, total_cost_sats: 32_000, conf_target: 6, swap_payment_dest: "" }),
  getLoopInQuote: async () => ({ swap_fee_sat: 800, htlc_publish_fee_sat: 1_200, cltv_delta: 0, conf_target: 6, total_cost_sats: 2_000 }),
  executeLoopOutSwap: start,
  executeLoopInSwap: start,
}));
vi.mock("../lightning/lnd", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lightning/lnd")>()),
  probeLoopOutPaymentRoute: async () => ({ routable: true, feeSat: 1 }),
}));

const HOUR = 3_600_000;
type Type = "loop_out" | "loop_in";
let db: typeof import("../db").db;
let service: typeof import("./swapService");
let getMemberSwapLimits: typeof import("./swapLimits").getMemberSwapLimits;
let ceilingsFor: typeof import("./swapCeilings").ceilingsFor;

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  (await import("../db/migrate")).runMigrations();
  ({ db } = await import("../db"));
  service = await import("./swapService");
  ({ getMemberSwapLimits } = await import("./swapLimits"));
  ({ ceilingsFor } = await import("./swapCeilings"));
});

beforeEach(() => {
  for (const t of ["swap_events", "swap_executions", "swap_requests"]) db.prepare(`DELETE FROM ${t}`).run();
  start.mockClear();
});

const quote = async (type: Type, amountSat = 300_000) => {
  const base = { nodePubkey: "02aa", role: "member" as const, amountSat };
  return (type === "loop_out" ? await service.createLoopOutQuote(base) : await service.createLoopInQuote(base)).swapRequest;
};
const confirm = async (q: Awaited<ReturnType<typeof quote>>) =>
  service.initiateSwap(q.id, q.swap_type === "loop_out" ? "bcrt1qmember" : undefined, { ...ceilingsFor(q) });

it.each(["loop_out", "loop_in"] as const)("%s: two quotes confirmed at the same moment start one swap, and the refused quote stays unused", async (type) => {
  const [a, b] = [await quote(type), await quote(type)];
  const got = await Promise.allSettled([confirm(a), confirm(b)]);
  expect(got[0].status).toBe("fulfilled");
  expect(got[1]).toMatchObject({ status: "rejected", reason: { code: "swap_running" } });
  expect(start).toHaveBeenCalledTimes(1);
  expect(service.getSwapRequest(b.id)!.status).toBe("quote_created");
});

it("the other direction is not held up", async () => {
  await confirm(await quote("loop_out"));
  await confirm(await quote("loop_in"));
  expect(start).toHaveBeenCalledTimes(2);
});

// [the running swap's record, how long nothing changed, may another start]
it.each([
  ["executing", null, 23, false],
  ["executing", null, 25, true],
  ["failed", "FAILURE_REASON_TEMPORARY", 23, false],
  ["failed", "FAILURE_REASON_TEMPORARY", 25, true],
  ["failed", "outcome_unknown", 0.9, false],
  ["failed", "outcome_unknown", 1.1, true],
  ["failed", "FAILURE_REASON_OFFCHAIN", 0, true],
  ["completed", null, 0, true],
])("one that is %s (%s), unchanged for %s hours: another may start: %s", async (status, reason, hours, allowed) => {
  const first = await quote("loop_out");
  await confirm(first);
  db.prepare("UPDATE swap_requests SET status = ?, failure_reason = ?, updated_at = ? WHERE id = ?").run(status, reason, Date.now() - hours * HOUR, first.id);
  const second = confirm(await quote("loop_out"));
  if (allowed) await expect(second).resolves.toMatchObject({ status: "initiated" });
  else await expect(second).rejects.toMatchObject({ code: "swap_running" });
});

// Polar gate members-all, fault 3. Two quotes of 3,000,000 against 5,000,000 a day.
it.each(["loop_out", "loop_in"] as const)("%s: quotes alone use nothing of the day's limit; two of them can't pass it together", async (type) => {
  const left = async () => (await getMemberSwapLimits("02aa"))[type].daily_remaining_sats;
  const whole = await left();
  const [a, b] = [await quote(type, 3_000_000), await quote(type, 3_000_000)];
  expect(await left()).toBe(whole);

  await confirm(a);
  expect(await left()).toBe(whole - 3_000_000);
  db.prepare("UPDATE swap_requests SET status = 'completed' WHERE id = ?").run(a.id);
  await expect(confirm(b)).rejects.toMatchObject({ code: "daily_limit_exceeded" });
  expect(start).toHaveBeenCalledTimes(1);
  expect(service.getSwapRequest(b.id)!.status).toBe("quote_created");

  await confirm(await quote(type, whole - 3_000_000));
  expect(await left()).toBe(0);
});
