// guards: integrity, money
// lightning-tx A2: each payment attempt's outcome is written to its OWN row.
// The outcome UPDATEs were keyed by payment_hash, so a retry rewrote every
// earlier attempt: a failure then a success read as two payments with the fee
// counted twice, and re-pasting a paid invoice turned the real payment into
// "failed" (and so deletable). A hash already paid, or still being paid, is
// now refused before LND.
//
// Harness: network-payments.maxFee.test.ts's — real migrations on a temp-dir
// DB; only the LND boundary is stubbed.

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP_DB = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-pay-attempts-"));
process.env.DB_DIR = TMP_DB;
const HUB = "02b759b1552f6471599420c9aa8b7fb52c0a343ecc8a06157b452b5a3b107a1bca";
process.env.TREASURY_PUBKEY = HUB;
const DEST = "03" + "cd".repeat(32);
const HASH = "ab".repeat(32);
const ME = "02" + "11".repeat(32);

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
    getRouteToDestination: vi.fn(async () => { throw [503, "PaymentPathfindingFailedToFindPossibleRoute"]; }),
  };
});
vi.mock("./lnd", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lnd")>();
  return { ...actual, getLndClient: () => ({ lnd: {} }), getLndPayment: ln.getLndPayment };
});
vi.mock("../subscription/tier2Gate", () => ({ assertTier2RoutingAllowed: () => {} }));
vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline in test"); }));

const { runMigrations } = await import("../db/migrate");
runMigrations();
const { db } = await import("../db");
const { payNetworkInvoice } = await import("./network-payments");
const { getMemberCosts } = await import("../api/member-costs");

afterAll(() => fs.rmSync(TMP_DB, { recursive: true, force: true }));

beforeEach(() => {
  db.prepare("DELETE FROM network_payments").run();
  db.prepare("DELETE FROM payments_outbound").run();
  db.prepare("DELETE FROM lnd_node_info").run();
  db.prepare(`
    INSERT INTO lnd_node_info (id, pubkey, alias, network, node_role, membership_status, updated_at)
    VALUES (1, ?, 'n', 'regtest', 'member', 'active', ?)
  `).run(ME, Date.now());
  db.prepare("DELETE FROM lnd_channels").run();
  db.prepare(`
    INSERT INTO lnd_channels (channel_id, peer_pubkey, capacity_sat, local_balance_sat, remote_balance_sat,
      active, private, updated_at, local_reserve_sat, remote_reserve_sat, is_initiator)
    VALUES ('800000x1x0', ?, 5000000, 4000000, 900000, 1, 0, ?, 50000, 50000, 0)
  `).run(HUB, Date.now());
  ln.payViaPaymentRequest.mockReset();
  // What LND answers a second payment of a paid hash: "invoice is already
  // paid", on the stream, which ln-service reports as UnexpectedPaymentError.
  ln.payViaPaymentRequest.mockRejectedValue([503, "UnexpectedPaymentError", {}]);
  ln.getLndPayment.mockReset();
  ln.getLndPayment.mockResolvedValue({ is_confirmed: false, is_failed: false, is_pending: true });
});

const sendRows = () =>
  db.prepare("SELECT status, fee_sats FROM network_payments WHERE direction = 'send' ORDER BY id").all();

describe("A2 — a payment attempt's outcome is written to its own row", () => {
  it("refuses: a hash already paid is refused before LND, and the paid row stays succeeded", async () => {
    ln.payViaPaymentRequest.mockResolvedValueOnce({ id: HASH, tokens: 1_000, fee: 3, confirmed_at: "" });
    expect((await payNetworkInvoice("lnbcrt1same")).ok).toBe(true);

    await expect(payNetworkInvoice("lnbcrt1same")).rejects.toThrow(/already paid/);
    expect(ln.payViaPaymentRequest).toHaveBeenCalledTimes(1);
    expect(sendRows()).toEqual([{ status: "succeeded", fee_sats: 3 }]);
  });

  it("permits: a retry after a definite failure is sent; one failed row, one succeeded, the fee counted once", async () => {
    ln.payViaPaymentRequest
      .mockRejectedValueOnce([503, "PaymentPathfindingFailedToFindPossibleRoute", {}])
      .mockResolvedValueOnce({ id: HASH, tokens: 1_000, fee: 3, confirmed_at: "" });

    expect((await payNetworkInvoice("lnbcrt1same")).ok).toBe(false);
    expect((await payNetworkInvoice("lnbcrt1same")).ok).toBe(true);

    expect(ln.payViaPaymentRequest).toHaveBeenCalledTimes(2);
    expect(sendRows()).toEqual([
      { status: "failed", fee_sats: 0 },
      { status: "succeeded", fee_sats: 3 },
    ]);
    expect(getMemberCosts(ME).payment_fees_sat).toBe(3);
  });
});
