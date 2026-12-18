// guards: integrity
// lightning-tx findings 5 and 6: a pending receive row follows LND's own record
// of its invoice. syncInboundPayments reads only LND's 100 newest invoices, so a
// request paid late, after 100 newer ones, stayed "pending" for ever; and an
// unpaid request, which LND cancels at expiry, never became "expired".
// reconcilePendingReceives asks LND per row; the tick then runs
// syncNetworkInvoiceSettlements, as here.
//
// Harness: network-payments.outcome.test.ts's — real migrations on a temp-dir
// DB; only the LND boundary is stubbed.

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP_DB = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-receive-reconcile-"));
process.env.DB_DIR = TMP_DB;
const HUB = "02b759b1552f6471599420c9aa8b7fb52c0a343ecc8a06157b452b5a3b107a1bca";
process.env.TREASURY_PUBKEY = HUB;

const PAID = "a1".repeat(32);
const EXPIRED = "b2".repeat(32);
const OPEN = "c3".repeat(32);

const ln = vi.hoisted(() => ({ invoices: new Map<string, any>() }));
vi.mock("./lnd", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lnd")>();
  return {
    ...actual,
    getLndClient: () => ({ lnd: {} }),
    getLndInvoice: vi.fn(async (hash: string) => ln.invoices.get(hash)),
  };
});
vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline in test"); }));

const { runMigrations } = await import("../db/migrate");
runMigrations();
const { db } = await import("../db");
const { reconcilePendingReceives, syncNetworkInvoiceSettlements } = await import("./network-payments");

afterAll(() => fs.rmSync(TMP_DB, { recursive: true, force: true }));

function pendingReceive(hash: string) {
  db.prepare(`
    INSERT INTO network_payments (payment_hash, direction, status, amount_sats, created_at)
    VALUES (?, 'receive', 'pending', 1500, ?)
  `).run(hash, Date.now());
}
const status = (hash: string) =>
  (db.prepare("SELECT status FROM network_payments WHERE payment_hash = ?").get(hash) as { status: string }).status;
const inbound = (hash: string) =>
  db.prepare("SELECT tokens FROM payments_inbound WHERE payment_hash = ?").get(hash) as { tokens: number } | undefined;

async function tick() {
  await reconcilePendingReceives();
  syncNetworkInvoiceSettlements();
}

beforeEach(() => {
  db.prepare("DELETE FROM network_payments").run();
  db.prepare("DELETE FROM payments_inbound").run();
  ln.invoices.clear();
});

describe("lightning-tx 5, 6 — a pending receive row follows LND's invoice", () => {
  it("permit: a late-paid request becomes succeeded, with its inbound row; an expired one becomes expired", async () => {
    pendingReceive(PAID);
    pendingReceive(EXPIRED);
    ln.invoices.set(PAID, { id: PAID, is_confirmed: true, is_canceled: false, received: 1500, confirmed_at: "2026-12-17T12:00:00.000Z" });
    ln.invoices.set(EXPIRED, { id: EXPIRED, is_confirmed: false, is_canceled: true, received: 0 });

    await tick();

    expect(status(PAID)).toBe("succeeded");
    expect(inbound(PAID)).toEqual({ tokens: 1500 });
    expect(status(EXPIRED)).toBe("expired");
    expect(inbound(EXPIRED)).toBeUndefined();
  });

  it("refuse: a request LND still holds open stays pending, with no inbound row", async () => {
    pendingReceive(OPEN);
    ln.invoices.set(OPEN, { id: OPEN, is_confirmed: false, is_canceled: false, received: 0 });

    await tick();

    expect(status(OPEN)).toBe("pending");
    expect(inbound(OPEN)).toBeUndefined();
  });
});
