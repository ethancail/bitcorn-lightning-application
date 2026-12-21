// guards: integrity, protocol
// lightning-tx A7: deleting a payment record never erases the row of a
// payment that is still live. DELETE /api/network/payments/:id refused only
// succeeded rows, so a pending send (which may still settle) or a pending
// receive (whose invoice could still be paid, unseen) could be erased.
//   - send: a pending send is refused (409); a failed one is deleted.
//   - receive (Ethan's ruling 4i): the invoice is cancelled in LND first; if
//     LND refuses (already settled), the row is kept (409).
//
// Harness: network-payments.maxFee.test.ts's — real migrations on a temp-dir
// DB, the real route through handleRequest; only the LND boundary is stubbed.

import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP_DB = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-pay-delete-"));
process.env.DB_DIR = TMP_DB;
process.env.TREASURY_PUBKEY = "02b759b1552f6471599420c9aa8b7fb52c0a343ecc8a06157b452b5a3b107a1bca";

const ln = vi.hoisted(() => ({ cancelLndInvoice: vi.fn() }));

vi.mock("./lnd", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lnd")>();
  return { ...actual, getLndClient: () => ({ lnd: {} }), cancelLndInvoice: ln.cancelLndInvoice };
});
vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline in test"); }));

const { handleRequest } = await import("../index");
const { runMigrations } = await import("../db/migrate");
runMigrations();
const { db } = await import("../db");

afterAll(() => fs.rmSync(TMP_DB, { recursive: true, force: true }));

beforeEach(() => {
  db.prepare("DELETE FROM network_payments").run();
  ln.cancelLndInvoice.mockReset();
});

function row(direction: "send" | "receive", status: string): { id: number; hash: string } {
  const hash = (direction === "send" ? "5e" : "4e") + (status === "pending" ? "aa" : "bb").repeat(31);
  const id = Number(db.prepare(`
    INSERT INTO network_payments (payment_hash, direction, status, amount_sats, created_at)
    VALUES (?, ?, ?, 1000, ?)
  `).run(hash, direction, status, Date.now()).lastInsertRowid);
  return { id, hash };
}

async function del(id: number): Promise<{ status: number; body: any }> {
  let status = 0;
  let body = "";
  // A real request is a stream that ends: handleRequest reads every mutation's
  // body once, capped, before dispatch (security swarm 2026-12-21, inputs-1).
  const req: any = new PassThrough();
  Object.assign(req, { method: "DELETE", url: `/api/network/payments/${id}`, headers: { "content-type": "application/json" } });
  req.end();
  const res: any = {
    setHeader() {},
    writeHead(s: number) { status = s; return res; },
    end(c?: string) { if (c) body += c; return res; },
  };
  await handleRequest(req, res);
  return { status, body: body ? JSON.parse(body) : null };
}

const exists = (id: number) => !!db.prepare("SELECT 1 FROM network_payments WHERE id = ?").get(id);

describe("A7 — send: a pending send's record cannot be deleted", () => {
  it("refuses: DELETE on a pending send answers 409 and the row stays", async () => {
    const { id } = row("send", "pending");
    const r = await del(id);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("payment_in_flight");
    expect(exists(id)).toBe(true);
  });

  it("permits: DELETE on a failed send answers 200 and the row is gone", async () => {
    const { id } = row("send", "failed");
    const r = await del(id);
    expect(r.status).toBe(200);
    expect(exists(id)).toBe(false);
  });
});

describe("A7 — receive: a pending request is cancelled in LND before its row is deleted", () => {
  it("refuses: LND will not cancel the invoice (already settled), so 409 and the row stays", async () => {
    const { id } = row("receive", "pending");
    ln.cancelLndInvoice.mockRejectedValue([400, "UnexpectedErrorCancelingInvoice"]);
    const r = await del(id);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("invoice_not_cancelled");
    expect(exists(id)).toBe(true);
  });

  it("permits: LND cancels the invoice, then the row is deleted", async () => {
    const { id, hash } = row("receive", "pending");
    ln.cancelLndInvoice.mockResolvedValue(undefined);
    const r = await del(id);
    expect(ln.cancelLndInvoice).toHaveBeenCalledWith(hash);
    expect(r.status).toBe(200);
    expect(exists(id)).toBe(false);
  });
});
