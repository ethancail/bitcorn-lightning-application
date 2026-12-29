// guards: protocol, money, logic
// catches: abandoned quotes and top-ups filling the 10 places, so a real withdrawal drops out of the list;
// a running swap hidden behind newer finished swaps, or a quote reported as running
//
// loop-out-errors (spec §6; R1, R3, R5, R8–R11, R20–R22): what the member
// Loop Out routes, and the swap history and detail reads, send back when Loop
// fails. Daemon text goes to the server log only, never into a member body.
//
// Driven through the real handleRequest: the real dispatcher, the real swap
// handlers, the real swapService, loopProvider and swapPolicy, against a
// temp-dir database the real migration runner builds. Only the node read, the
// membership/role checks, the LND route probe and the loopd boundary
// (lightning/loop.ts) are stubbed. Every loopd failure carries SENTINEL, so a
// body that leaks daemon text contains it.

import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { PassThrough } from "stream";
import type http from "http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIRMATION_HEADER, deriveConfirmation, findConfirmedRoute } from "../utils/action-confirmation";
import { loopAlertFor } from "../memberAdvisor/loopAlert";
// Which site's sentence a body carries, not its wording (checked at capture).
import { LOOP_FAILED_SENTENCE, LOOP_UNCONFIRMED_SENTENCE } from "./loopCallError";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-member-loop-out-errors-test-"));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
process.env.DB_DIR = path.join(TMP, "db");
process.env.SECRETS_DIR = path.join(TMP, "secrets");

const SENTINEL = "ECONNREFUSED 10.99.99.99:8443 sentinel";
const MEMBER = "02" + "11".repeat(32);
const OTHER = "02" + "22".repeat(32);

const s = vi.hoisted(() => ({
  node: { pubkey: "", node_role: "member", membership_status: "active" } as any,
  loop: {
    isLoopAvailable: vi.fn(),
    getLoopOutTerms: vi.fn(),
    getLoopOutQuote: vi.fn(),
    executeLoopOutSwap: vi.fn(),
  },
  // null: the real policy. Otherwise this result.
  policy: null as null | { ok: true } | { ok: false; reason: string; code: string },
}));

vi.mock("../api/read", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/read")>()),
  getNodeInfo: () => s.node,
}));
vi.mock("../utils/membership", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/membership")>()),
  assertActiveMember: () => {},
}));
vi.mock("../utils/role", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/role")>()),
  assertTreasury: () => {},
}));
// The loopd boundary. loopProvider (and with it swapService) and swapPolicy
// are real, so a failure travels the path it travels in production.
vi.mock("../lightning/loop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lightning/loop")>()),
  isLoopAvailable: s.loop.isLoopAvailable,
  getLoopOutTerms: s.loop.getLoopOutTerms,
  getLoopOutQuote: s.loop.getLoopOutQuote,
  executeLoopOutSwap: s.loop.executeLoopOutSwap,
}));
vi.mock("./swapPolicy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./swapPolicy")>();
  return {
    ...actual,
    checkMemberLoopOutPolicy: (p: any) => (s.policy ? Promise.resolve(s.policy) : actual.checkMemberLoopOutPolicy(p)),
  };
});
// The LND route probe (not loopd): routable, so execute reaches the LoopOut call.
vi.mock("../lightning/lnd", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lightning/lnd")>()),
  probeLoopOutPaymentRoute: async () => ({ routable: true, feeSat: 1 }),
  ownsLndChainAddress: async (a: string) => a === DEST, // the node's own wallet
}));

let handleRequest: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
let db: import("better-sqlite3").Database;
let errorLog: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  ({ handleRequest } = await import("../index"));
  const { runMigrations } = await import("../db/migrate");
  runMigrations();
  ({ db } = await import("../db"));
});

const QUOTE = {
  swap_fee_sat: 835, prepay_amt_sat: 30_000, miner_fee: 1_200, total_cost_sats: 32_035,
  conf_target: 6, swap_payment_dest: "03" + "fb".repeat(32),
};

beforeEach(() => {
  errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
  errorLog.mockClear();
  s.node = { pubkey: MEMBER, node_role: "member", membership_status: "active" };
  s.policy = { ok: true };
  db.prepare("DELETE FROM swap_requests").run(); // one left running would refuse the next
  for (const fn of Object.values(s.loop)) fn.mockReset();
  s.loop.isLoopAvailable.mockResolvedValue({ available: true, version: "x" });
  s.loop.getLoopOutTerms.mockResolvedValue({ min_swap_amount: 250_000, max_swap_amount: 5_000_000 });
  s.loop.getLoopOutQuote.mockResolvedValue(QUOTE);
  s.loop.executeLoopOutSwap.mockResolvedValue({ swap_hash: "h", id: "h", server_message: "" });
});

const loopError = () => new Error(`Loop RPC LoopOut failed: ${SENTINEL} (code 14)`);
/** loopd itself refused (gRPC status 2): the only failure whose text is stored. */
const refusal = () => Object.assign(new Error(`Loop RPC LoopOut failed: ${SENTINEL} (code 2)`), { code: 2 });

/** Every console.error line, joined: where R5 sends the daemon text. */
const logged = () => errorLog.mock.calls.map((c) => c.map(String).join(" ")).join("\n");

function request(method: "GET" | "POST", url: string, body?: unknown): Promise<{ status: number; body: any; raw: string }> {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as any).method = method;
  (req as any).url = url;
  const headers: Record<string, string> = { "content-type": "application/json" };
  const route = method === "POST" ? findConfirmedRoute(method, url) : null;
  if (route) {
    const d = deriveConfirmation(route, { url, body });
    if (d.ok) headers[CONFIRMATION_HEADER] = d.value;
  }
  (req as any).headers = headers;
  (req as any).socket = { remoteAddress: "127.0.0.1" };
  return new Promise((resolve) => {
    let status = 0;
    let raw = "";
    const res = {
      setHeader() {},
      getHeader() {},
      writeHead(st: number) { status = st; return res; },
      write(c: any) { if (c) raw += c.toString(); return true; },
      end(c?: any) {
        if (c) raw += c.toString();
        let parsed: any = null;
        try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = null; }
        resolve({ status, body: parsed, raw });
      },
    } as unknown as http.ServerResponse;
    void handleRequest(req, res);
    setImmediate(() => (req as unknown as PassThrough).end(body === undefined ? undefined : JSON.stringify(body)));
  });
}

// A valid mainnet address: the handler validates it against ENV.bitcoinNetwork.
const DEST = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";

/** A quote the current build stores, made through the real quote route. */
async function quoted(): Promise<{ id: string; ceilings: Record<string, number> }> {
  const r = await request("POST", "/api/swaps/loop-out/quote", { amount_sat: 250_000, destination_address: DEST });
  expect(r.status, r.raw).toBe(200);
  return { id: r.body.swap_request.id, ceilings: r.body.ceilings };
}

const execute = (q: { id: string; ceilings: Record<string, number> }) =>
  request("POST", "/api/swaps/loop-out", { swap_request_id: q.id, destination_address: DEST, ...q.ceilings });

/** The advisor-shaped state each Loop-down sentence comes from. */
const alertText = (state: "credentials_absent" | "unreachable" | "terms_failed") =>
  loopAlertFor(
    {
      loopDaemonRunning: state === "terms_failed",
      loopOutAvailable: false,
      loopInAvailable: false,
      loopOutTerms: null,
      loopInTerms: null,
      unavailableReason: state === "terms_failed" ? null : state,
    },
    "loop_out",
  )!.text;

const DOWN = {
  credentials_absent: { available: false, error: SENTINEL, unavailableReason: "credentials_absent" },
  unreachable: { available: false, error: SENTINEL, unavailableReason: "unreachable" },
} as const;

describe("member Loop Out quote: a Loop failure is a code and a sentence, the daemon text only in the log", () => {
  for (const reason of ["credentials_absent", "unreachable"] as const) {
    it(`paths 1–2, daemon down (${reason}): 503 loop_unavailable`, async () => {
      s.loop.isLoopAvailable.mockResolvedValue(DOWN[reason]);
      const r = await request("POST", "/api/swaps/loop-out/quote", { amount_sat: 250_000, destination_address: DEST });
      expect(r.raw).not.toContain(SENTINEL);
      expect(r.status).toBe(503);
      expect(r.body).toEqual({ error: "loop_unavailable", detail: alertText(reason) });
      expect(logged()).toContain(SENTINEL); // anti-vacuity: the text existed, and went to the log
    });
  }

  it("path 3, terms failed: 503 loop_unavailable, the terms-failed sentence", async () => {
    s.policy = null; // the real policy: its terms fetch throws
    s.loop.getLoopOutTerms.mockRejectedValue(new Error(`Loop RPC GetLoopOutTerms failed: ${SENTINEL} (code 14)`));
    const r = await request("POST", "/api/swaps/loop-out/quote", { amount_sat: 250_000, destination_address: DEST });
    expect(r.raw).not.toContain(SENTINEL);
    expect(r.status).toBe(503);
    expect(r.body).toEqual({ error: "loop_unavailable", detail: alertText("terms_failed") });
    // Anti-vacuity: the daemon text was thrown. swapPolicy discards it
    // (swapPolicy.ts:62), so on this path it reaches no log.
    expect(s.loop.getLoopOutTerms).toHaveBeenCalled();
  });

  it("path 4, the quote call throws: 502 loop_failed", async () => {
    s.loop.getLoopOutQuote.mockRejectedValue(loopError());
    const r = await request("POST", "/api/swaps/loop-out/quote", { amount_sat: 250_000, destination_address: DEST });
    expect(r.raw).not.toContain(SENTINEL);
    expect(r.status).toBe(502);
    expect(r.body).toEqual({
      error: "loop_failed",
      detail: LOOP_FAILED_SENTENCE.quote,
    });
    expect(logged()).toContain(SENTINEL);
  });
});

describe("member Loop Out execute: a Loop failure is a code and a sentence, the daemon text only in the log", () => {
  for (const reason of ["credentials_absent", "unreachable"] as const) {
    it(`Loop down at execute (${reason}): 503 loop_unavailable, not 429`, async () => {
      const q = await quoted();
      s.policy = null;
      s.loop.getLoopOutTerms.mockRejectedValue(new Error(`Loop RPC GetLoopOutTerms failed: ${SENTINEL} (code 14)`));
      s.loop.isLoopAvailable.mockResolvedValue(DOWN[reason]);
      const r = await execute(q);
      expect(r.raw).not.toContain(SENTINEL);
      expect(r.status).toBe(503);
      expect(r.body).toEqual({ error: "loop_unavailable", detail: alertText(reason) });
      expect(logged()).toContain(SENTINEL);
    });
  }

  it("terms failed at execute, daemon up: 503 loop_unavailable, the terms-failed sentence", async () => {
    const q = await quoted();
    s.policy = null;
    s.loop.getLoopOutTerms.mockRejectedValue(new Error(`Loop RPC GetLoopOutTerms failed: ${SENTINEL} (code 14)`));
    const r = await execute(q);
    expect(r.raw).not.toContain(SENTINEL);
    expect(r.status).toBe(503);
    expect(r.body).toEqual({ error: "loop_unavailable", detail: alertText("terms_failed") });
    expect(s.loop.getLoopOutTerms).toHaveBeenCalled();
  });

  it("the fresh quote throws: 502 loop_failed with the quote sentence, and the quote can be retried", async () => {
    const q = await quoted();
    s.loop.getLoopOutQuote.mockRejectedValue(loopError());
    const r = await execute(q);
    expect(r.raw).not.toContain(SENTINEL);
    expect(r.status).toBe(502);
    expect(r.body).toEqual({
      error: "loop_failed",
      detail: LOOP_FAILED_SENTENCE.quote,
    });
    expect(logged()).toContain(SENTINEL);
    expect(s.loop.executeLoopOutSwap).not.toHaveBeenCalled();
  });

  it("no answer from Loop: 502 loop_failed saying it is being checked, and never a stored failure", async () => {
    const q = await quoted();
    s.loop.executeLoopOutSwap.mockRejectedValue(loopError());
    const r = await execute(q);
    expect(r.raw).not.toContain(SENTINEL);
    expect(r).toMatchObject({ status: 502, body: { error: "loop_failed", detail: LOOP_UNCONFIRMED_SENTENCE.loop_out } });
    expect(logged()).toContain(SENTINEL);
    const row = db.prepare("SELECT failure_reason FROM swap_requests WHERE id = ?").get(q.id);
    expect(row).toEqual({ failure_reason: "outcome_unknown" });
  });

  it("Loop refuses: 502 loop_failed with the execute sentence; the raw text stays in the database", async () => {
    const q = await quoted();
    s.loop.executeLoopOutSwap.mockRejectedValue(refusal());
    const r = await execute(q);
    expect(r.raw).not.toContain(SENTINEL);
    expect(r.status).toBe(502);
    expect(r.body).toEqual({
      error: "loop_failed",
      detail: LOOP_FAILED_SENTENCE.loop_out,
    });
    expect(logged()).toContain(SENTINEL);
    const row = db.prepare("SELECT status, failure_reason FROM swap_requests WHERE id = ?").get(q.id) as any;
    expect(row).toEqual({ status: "failed", failure_reason: refusal().message });
  });
});

describe("a second withdrawal while one is running", () => {
  // Catches: the balance check answering first, with words about room that hide why.
  it("quote and execute say so before any other check, and Loop is not asked", async () => {
    const [first, second] = [await quoted(), await quoted()];
    expect((await execute(first)).status).toBe(200);
    s.policy = { ok: false, reason: "Insufficient Treasury channel balance", code: "insufficient_treasury_channel" };
    s.loop.getLoopOutQuote.mockClear();
    s.loop.executeLoopOutSwap.mockClear();
    const again = await request("POST", "/api/swaps/loop-out/quote", { amount_sat: 250_000, destination_address: DEST });
    for (const r of [again, await execute(second)]) expect(r).toMatchObject({ status: 409, body: { error: "swap_running" } });
    expect(s.loop.getLoopOutQuote).not.toHaveBeenCalled();
    expect(s.loop.executeLoopOutSwap).not.toHaveBeenCalled();
  });
});

describe("swap history and detail (R8, R20–R22): known failure values pass, anything else is loop_failed on a member node", () => {
  /** A loop-out row the real LoopOut catch failed with daemon text. */
  async function failedByDaemon(): Promise<string> {
    const q = await quoted();
    s.loop.executeLoopOutSwap.mockRejectedValueOnce(refusal());
    await execute(q);
    const row = db.prepare("SELECT status FROM swap_requests WHERE id = ?").get(q.id) as any;
    expect(row.status).toBe("failed");
    return q.id;
  }

  /** A loop-out row a loopd-side failure left: the poller's value. */
  function failedByLoopd(reason: string): string {
    const id = crypto.randomUUID();
    const now = Date.now();
    db.prepare(`
      INSERT INTO swap_requests (id, created_at, updated_at, node_pubkey, role, swap_type, direction, status, amount_sat, failure_reason)
      VALUES (?, ?, ?, ?, 'member', 'loop_out', 'lightning_to_chain', 'failed', 250000, ?)
    `).run(id, now, now, MEMBER, reason);
    return id;
  }

  /** A loop-out row the startup sweep marked 'interrupted', by the real sweep. */
  async function interrupted(): Promise<string> {
    const q = await quoted();
    db.prepare("UPDATE swap_requests SET status = 'initiating', updated_at = 0 WHERE id = ?").run(q.id);
    const { sweepInterruptedInitiations } = await import("./swapPoller");
    sweepInterruptedInitiations();
    return q.id;
  }

  /** A Loop IN row failed with daemon text: Top Up's, untouched by R8 (R4). */
  function loopInFailed(): string {
    const id = crypto.randomUUID();
    const now = Date.now();
    db.prepare(`
      INSERT INTO swap_requests (id, created_at, updated_at, node_pubkey, role, swap_type, direction, status, amount_sat, failure_reason)
      VALUES (?, ?, ?, ?, 'member', 'loop_in', 'chain_to_lightning', 'failed', 250000, ?)
    `).run(id, now, now, MEMBER, SENTINEL);
    return id;
  }

  const reasonIn = (history: any, id: string) => history.swaps.find((x: any) => x.id === id)?.failure_reason;

  it("member node: daemon text becomes loop_failed in history, detail and events; known values pass unchanged", async () => {
    db.prepare("DELETE FROM swap_requests").run();
    const daemon = await failedByDaemon();
    const loopState = failedByLoopd("Loop state: FAILED");
    const offchain = failedByLoopd("FAILURE_REASON_OFFCHAIN");
    const sweptInterrupted = await interrupted();
    const loopIn = loopInFailed();

    const history = await request("GET", "/api/swaps/history?limit=50");
    expect(history.status).toBe(200);
    expect(reasonIn(history.body, daemon)).toBe("loop_failed");
    // The permitting direction, in the same test: known values unchanged.
    expect(reasonIn(history.body, loopState)).toBe("Loop state: FAILED");
    expect(reasonIn(history.body, offchain)).toBe("FAILURE_REASON_OFFCHAIN");
    expect(reasonIn(history.body, sweptInterrupted)).toBe("interrupted");
    // Loop In rows are out of R8's scope (R4): unchanged.
    expect(reasonIn(history.body, loopIn)).toBe(SENTINEL);

    const detail = await request("GET", `/api/swaps/${daemon}`);
    expect(detail.status).toBe(200);
    expect(detail.raw).not.toContain(SENTINEL);
    expect(detail.body.swap_request.failure_reason).toBe("loop_failed");
    const failedEvent = detail.body.events.find((e: any) => e.event_type === "initiation_failed");
    expect(JSON.parse(failedEvent.event_json)).toEqual({ error: "loop_failed" });

    const known = await request("GET", `/api/swaps/${sweptInterrupted}`);
    expect(known.body.swap_request.failure_reason).toBe("interrupted");
    const swept = known.body.events.filter((e: any) => e.event_type === "status_changed").map((e: any) => JSON.parse(e.event_json));
    expect(swept).toContainEqual({ new_status: "failed", failure_reason: "interrupted" });

    // The raw text is still in the database.
    const stored = db.prepare("SELECT failure_reason FROM swap_requests WHERE id = ?").get(daemon) as any;
    expect(stored.failure_reason).toContain(SENTINEL);
  });

  it("a loop server's message on a started swap: absent on a member node, raw on the treasury node", async () => {
    const q = await quoted();
    s.loop.executeLoopOutSwap.mockResolvedValueOnce({ swap_hash: "h2", id: "h2", server_message: SENTINEL });
    expect((await execute(q)).status).toBe(200);
    const initiated = (body: any) =>
      JSON.parse(body.events.find((e: any) => e.event_type === "swap_initiated").event_json);

    const member = await request("GET", `/api/swaps/${q.id}`);
    expect(member.raw).not.toContain(SENTINEL);
    expect(initiated(member.body)).not.toHaveProperty("server_message");
    expect(initiated(member.body)).toHaveProperty("provider_swap_id", "h2"); // the rest of the event stays

    s.node = { pubkey: OTHER, node_role: "treasury" };
    const treasury = await request("GET", `/api/swaps/${q.id}`);
    expect(initiated(treasury.body)).toHaveProperty("server_message", SENTINEL);
  });

  it("treasury node (R20): the raw daemon text is returned unchanged, in history, detail and events", async () => {
    const daemon = await failedByDaemon();
    s.node = { pubkey: OTHER, node_role: "treasury" };

    const history = await request("GET", "/api/swaps/history?limit=50");
    expect(reasonIn(history.body, daemon)).toContain(SENTINEL);

    const detail = await request("GET", `/api/swaps/${daemon}`);
    expect(detail.body.swap_request.failure_reason).toContain(SENTINEL);
    const failedEvent = detail.body.events.find((e: any) => e.event_type === "initiation_failed");
    expect(JSON.parse(failedEvent.event_json).error).toContain(SENTINEL);
  });
});

describe("the swap history's type, started and running filters (Cash Out and Top Up)", () => {
  it("run before the limit: a withdrawal older than 10 unconfirmed quotes and a top-up is still listed", async () => {
    const withdrawal = await quoted();
    expect((await execute(withdrawal)).status).toBe(200);
    db.prepare("UPDATE swap_requests SET created_at = 1, status = 'completed' WHERE id = ?").run(withdrawal.id);
    for (let i = 0; i < 10; i++) await quoted();
    db.prepare("UPDATE swap_requests SET status = 'expired' WHERE id IN (SELECT id FROM swap_requests WHERE status = 'quote_created' LIMIT 5)").run();
    const topUp = await quoted();
    db.prepare("UPDATE swap_requests SET swap_type = 'loop_in', status = 'completed' WHERE id = ?").run(topUp.id);

    const ids = async (q: string) => (await request("GET", `/api/swaps/history?limit=10${q}`)).body.swaps.map((x: any) => x.id);
    expect(await ids("&type=loop_out&started=true")).toEqual([withdrawal.id]);
    expect(await ids("")).toHaveLength(10); // without them, as before: the newest 10 of every kind
  });

  it("running: the one withdrawal under way, though a finished one, a quote and a running top-up are newer", async () => {
    const set = db.prepare("UPDATE swap_requests SET swap_type = ?, status = ?, created_at = ? WHERE id = ?");
    const row = async (type: string, status: string, at: number) => {
      const q = await quoted();
      set.run(type, status, at, q.id);
      return q.id;
    };
    await row("loop_out", "quote_created", 6);
    await row("loop_in", "executing", 5);
    await row("loop_out", "expired", 4);
    await row("loop_out", "failed", 3);
    await row("loop_out", "completed", 2);
    const running = await row("loop_out", "executing", 1);

    const ids = async (q: string) => (await request("GET", `/api/swaps/history?limit=1${q}`)).body.swaps.map((x: any) => x.id);
    expect(await ids("&type=loop_out&running=true")).toEqual([running]);
    set.run("loop_out", "completed", 1, running);
    expect(await ids("&type=loop_out&running=true")).toEqual([]);
  });
});
