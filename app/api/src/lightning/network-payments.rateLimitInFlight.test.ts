// guards: money
// lightning-tx A6: the payment rate limits count sends still in flight. They
// read only payments_outbound, which is written once a payment ENDS, so every
// concurrent payment read the same empty window and all passed every cap.
//
// Harness: network-payments.maxFee.test.ts's — real migrations on a temp-dir
// DB; only the LND boundary is stubbed. One payment a minute, set before the
// env module loads.

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP_DB = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-pay-ratelimit-"));
process.env.DB_DIR = TMP_DB;
process.env.RATE_LIMIT_TX_PER_MINUTE = "1";
const HUB = "02b759b1552f6471599420c9aa8b7fb52c0a343ecc8a06157b452b5a3b107a1bca";
process.env.TREASURY_PUBKEY = HUB;
const DEST = "03" + "cd".repeat(32);

const ln = vi.hoisted(() => ({
  n: 0,
  payViaPaymentRequest: vi.fn(),
}));

vi.mock("ln-service", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    // A fresh hash per call: two different invoices, not one paid twice.
    decodePaymentRequest: vi.fn(async () => ({
      id: (++ln.n).toString(16).padStart(64, "0"), destination: DEST, tokens: 1_000, mtokens: "1000000",
      description: "t", cltv_delta: 40, routes: [], features: [], payment: "ef".repeat(32),
    })),
    payViaPaymentRequest: ln.payViaPaymentRequest,
  };
});
vi.mock("./lnd", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lnd")>();
  return { ...actual, getLndClient: () => ({ lnd: {} }) };
});
vi.mock("../subscription/tier2Gate", () => ({ assertTier2RoutingAllowed: () => {} }));
vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline in test"); }));

const { runMigrations } = await import("../db/migrate");
runMigrations();
const { db } = await import("../db");
const { payNetworkInvoice } = await import("./network-payments");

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
});

describe("A6 — the rate limits count payments still in flight", () => {
  it("refuses: two concurrent payments under a one-a-minute limit — the second is refused while the first is in flight", async () => {
    ln.payViaPaymentRequest
      .mockImplementationOnce(() => new Promise(() => {})) // the first stays in flight
      .mockResolvedValue({ id: "x", tokens: 1_000, fee: 0, confirmed_at: "" });
    const first = payNetworkInvoice("lnbcrt1first");
    const second = payNetworkInvoice("lnbcrt1second");
    void first;

    await expect(second).rejects.toThrow(/Rate limit exceeded/);
    expect(ln.payViaPaymentRequest).toHaveBeenCalledTimes(1);
  });

  it("permits: an issued invoice (a pending RECEIVE) is not an outgoing payment, so one payment goes through", async () => {
    db.prepare(`
      INSERT INTO network_payments (payment_hash, direction, status, amount_sats, created_at)
      VALUES (?, 'receive', 'pending', 5000, ?)
    `).run("cc".repeat(32), Date.now());
    ln.payViaPaymentRequest.mockResolvedValue({ id: "x", tokens: 1_000, fee: 0, confirmed_at: "" });

    expect((await payNetworkInvoice("lnbcrt1only")).ok).toBe(true);
    expect(ln.payViaPaymentRequest).toHaveBeenCalledTimes(1);
  });
});
