// guards: money, integrity, protocol
// lightning-tx A3 + A4: a payment whose outcome LND has not reported is not
// recorded as failed, and pending sends are settled against LND's own record.
// ln-service turns a broken sendPaymentV2 stream (an LND restart, a gRPC
// reset) into [503,'UnexpectedPaymentError'] while the HTLC may still settle;
// it used to be written "failed" with fee 0 and nothing ever checked back. A
// row left pending by an API restart mid-payment stayed pending forever.
//
// Harness: network-payments.maxFee.test.ts's — real migrations on a temp-dir
// DB; only the LND boundary is stubbed.

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP_DB = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-pay-outcome-"));
process.env.DB_DIR = TMP_DB;
const HUB = "02b759b1552f6471599420c9aa8b7fb52c0a343ecc8a06157b452b5a3b107a1bca";
process.env.TREASURY_PUBKEY = HUB;
const DEST = "03" + "cd".repeat(32);
const HASH = "ab".repeat(32);

const ln = vi.hoisted(() => ({
  payViaPaymentRequest: vi.fn(),
  getLndPayment: vi.fn(),
}));

vi.mock("ln-service", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    decodePaymentRequest: vi.fn(async () => ({
      id: HASH, destination: DEST, tokens: 1_000, mtokens: "1000000", description: "t",
      cltv_delta: 40, routes: [], features: [], payment: "ef".repeat(32),
    })),
    payViaPaymentRequest: ln.payViaPaymentRequest,
  };
});
vi.mock("./lnd", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lnd")>();
  return { ...actual, getLndClient: () => ({ lnd: {} }), getLndPayment: ln.getLndPayment };
});
vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline in test"); }));

const { runMigrations } = await import("../db/migrate");
runMigrations();
const { db } = await import("../db");
const { payNetworkInvoice, reconcilePendingSends, getNetworkPayments } = await import("./network-payments");

afterAll(() => fs.rmSync(TMP_DB, { recursive: true, force: true }));

beforeEach(() => {
  db.prepare("DELETE FROM network_payments").run();
  db.prepare("DELETE FROM payments_outbound").run();
  db.prepare("DELETE FROM lnd_node_info").run();
  db.prepare(`
    INSERT INTO lnd_node_info (id, pubkey, alias, network, node_role, membership_status, updated_at)
    VALUES (1, ?, 'n', 'regtest', 'member', 'active', ?)
  `).run("02" + "11".repeat(32), Date.now());
  db.prepare("DELETE FROM lnd_channels").run();
  db.prepare(`
    INSERT INTO lnd_channels (channel_id, peer_pubkey, capacity_sat, local_balance_sat, remote_balance_sat,
      active, private, updated_at, local_reserve_sat, remote_reserve_sat, is_initiator)
    VALUES ('800000x1x0', ?, 5000000, 4000000, 900000, 1, 0, ?, 50000, 50000, 0)
  `).run(HUB, Date.now());
  ln.payViaPaymentRequest.mockReset();
  ln.getLndPayment.mockReset();
});

const sendRow = () =>
  db.prepare("SELECT status, fee_sats FROM network_payments WHERE direction = 'send'").get() as
    { status: string; fee_sats: number };
const outbound = () => db.prepare("SELECT status, fee FROM payments_outbound").all();

describe("A3 + A4 — an outcome LND has not reported is asked of LND, not assumed", () => {
  it("refuses: a broken payment stream LND still reports in flight is not recorded as failed", async () => {
    ln.payViaPaymentRequest.mockRejectedValue([503, "UnexpectedPaymentError", {}]);
    ln.getLndPayment.mockResolvedValue({ is_confirmed: false, is_failed: false, is_pending: true });

    const r = await payNetworkInvoice("lnbcrt1test");

    expect(r.ok).toBe(false);
    expect(r.outcome).toBe("unknown");
    expect(sendRow().status).toBe("pending");
    expect(outbound()).toEqual([]);
  });

  it("permits: an orphaned pending send (an API restart mid-payment) that LND settled is recorded settled, with LND's fee", async () => {
    // A row no call in this process is paying, as after a restart.
    db.prepare(`
      INSERT INTO network_payments (payment_hash, direction, status, amount_sats, payment_request, counterparty_pubkey, created_at)
      VALUES (?, 'send', 'pending', 1000, 'lnbcrt1test', ?, ?)
    `).run(HASH, DEST, Date.now() - 60_000);
    ln.getLndPayment.mockResolvedValue({
      is_confirmed: true, is_failed: false, is_pending: false,
      payment: { id: HASH, tokens: 1_000, fee: 7, confirmed_at: new Date().toISOString() },
    });

    expect(await reconcilePendingSends()).toEqual({ resolved: 1 });

    expect(ln.getLndPayment).toHaveBeenCalledWith(HASH);
    expect(sendRow()).toEqual({ status: "succeeded", fee_sats: 7 });
    expect(outbound()).toEqual([{ status: "succeeded", fee: 7 }]);
  });
});

// Backlog 9d5a4f9ae6: ln-service's `fee` is in whole sats, rounded down, so a fee
// of half a sat was recorded as none. Both ways a send can settle.
describe("a fee under 1 sat", () => {
  const fees = () => getNetworkPayments().map(({ fee_sats, fee_msats, fee_state }) => ({ fee_sats, fee_msats, fee_state }));
  const HALF = [{ fee_sats: 0, fee_msats: 500, fee_state: "under_one" }];

  it("is kept exactly when the payment settles, and the whole-sat records stay as they were", async () => {
    ln.payViaPaymentRequest.mockResolvedValue({ id: HASH, tokens: 1_000, fee: 0, fee_mtokens: "500" });
    expect(await payNetworkInvoice("lnbcrt1test")).toMatchObject({ ok: true, fee_sats: 0, fee_msats: 500 });
    expect(fees()).toEqual(HALF);
    expect(outbound()).toEqual([{ status: "succeeded", fee: 0 }]);
  });

  it("is kept exactly when LND is asked later", async () => {
    ln.payViaPaymentRequest.mockRejectedValue([503, "UnexpectedPaymentError", {}]);
    ln.getLndPayment.mockResolvedValue({
      is_confirmed: true, is_failed: false, is_pending: false,
      payment: { id: HASH, tokens: 1_000, fee: 0, fee_mtokens: "500", confirmed_at: new Date().toISOString() },
    });
    expect(await payNetworkInvoice("lnbcrt1test")).toMatchObject({ ok: true, fee_msats: 500 });
    expect(fees()).toEqual(HALF);
  });
});
