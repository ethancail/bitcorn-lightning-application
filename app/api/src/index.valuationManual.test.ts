// POST /api/valuation/manual, through handleRequest (code-audit-2 F07).
//
// The treasury's manual valuation inputs feed the Worker's valuation engine,
// which sizes auto-buy. The only live writer is the web's submitValuationDay
// (DayForm), which always sends a `date`: the dated ("calendar") branch.
// The undated "legacy" branch — all metrics, appended at now — had no caller
// and was cut (F07), so an undated body is now refused before anything is
// stored or sent to the Worker.
//
// Before this file no API test covered this route in either mode, so a cut
// that took the dated branch by mistake would have passed the suite.

import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";
import type http from "http";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-valuation-manual-test-"));
process.env.DB_DIR = path.join(TMP, "db");
process.env.SECRETS_DIR = path.join(TMP, "secrets");
process.env.VALUATION_WORKER_URL = "https://worker.test";
process.env.VALUATION_SUBMIT_HMAC = "test-hmac-secret";

const w = vi.hoisted(() => ({
  post: vi.fn(async (..._args: unknown[]) => ({ ok: true, status: 204 })),
}));

vi.mock("./valuation/workerClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./valuation/workerClient")>()),
  postManualInputToWorker: w.post,
}));

const URL = "/api/valuation/manual";
const DATE = "2026-11-01";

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
     VALUES (1, '02treasury', 'regtest', 'treasury', 0)`,
  ).run();
});

beforeEach(() => {
  db.prepare("DELETE FROM valuation_manual_inputs").run();
  w.post.mockClear();
});

type Row = { metric_key: string; value: number; entry_date: string | null; worker_sync_status: string };
function rows(): Row[] {
  return db
    .prepare("SELECT metric_key, value, entry_date, worker_sync_status FROM valuation_manual_inputs ORDER BY metric_key")
    .all() as Row[];
}

function post(rawBody: string): Promise<{ status: number; body: any }> {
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
        let body: any = null;
        try { body = chunks ? JSON.parse(chunks) : null; } catch { body = chunks; }
        resolve({ status, body });
      },
      write(c: any) { if (c) chunks += c.toString(); return true; },
    } as unknown as http.ServerResponse;
    void handleRequest(req, res);
    setImmediate(() => stream.end(rawBody));
  });
}

describe("the dated (calendar) branch — the live path", () => {
  it("records the values for that date and forwards them to the Worker", async () => {
    const r = await post(JSON.stringify({ date: DATE, values: { mvrv: 1.5, puell: 0.9 } }));

    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, date: DATE });

    expect(rows()).toEqual([
      { metric_key: "mvrv", value: 1.5, entry_date: DATE, worker_sync_status: "confirmed" },
      { metric_key: "puell", value: 0.9, entry_date: DATE, worker_sync_status: "confirmed" },
    ]);

    expect(w.post).toHaveBeenCalledTimes(1);
    const [url, hmac, body] = w.post.mock.calls[0];
    expect(url).toBe("https://worker.test");
    expect(hmac).toBe("test-hmac-secret");
    expect(body).toMatchObject({ date: DATE, values: { mvrv: 1.5, puell: 0.9 }, delete: [] });
    expect(typeof (body as { submitted_at: unknown }).submitted_at).toBe("string");
  });
});

describe("an undated body — the cut legacy branch", () => {
  const ALL_NINE = {
    mvrv: 1.5, puell: 0.9, sopr: 1.01, reserve_risk: 0.002, nvt: 40,
    hash_ribbons: 1, difficulty_ribbon: 1, miner_outflows: 100, hodl_waves: 0.5,
  };

  for (const [label, raw] of [
    ["every metric, no date (the shape the legacy branch accepted)", JSON.stringify({ values: ALL_NINE })],
    ["an empty object", "{}"],
  ] as const) {
    it(`${label} → 400 date_required; nothing stored, nothing sent`, async () => {
      const r = await post(raw);
      expect(r.status).toBe(400);
      expect(r.body?.error).toBe("date_required");
      expect(rows()).toEqual([]);
      expect(w.post).not.toHaveBeenCalled();
    });
  }
});
