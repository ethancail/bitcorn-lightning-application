// guards: money, protocol
// Setting a channel's rate must not reset its other two terms: ln-service fills
// a fixed fee of 1 sat and a time lock of 144 blocks into any update that leaves them out.

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-dynamic-policy-"));
process.env.DB_DIR = TMP;
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const OURS = "02" + "aa".repeat(32);
const PEER = "03" + "bb".repeat(32);
const ln = vi.hoisted(() => ({ update: vi.fn(async (_: any) => ({ failures: [] })), policies: [] as any[] }));
vi.mock("ln-service", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  getChannels: async () => ({ channels: [{ id: "1x1x1", transaction_id: "f", transaction_vout: 0 }] }),
  getChannel: async () => ({ policies: ln.policies }),
  updateRoutingFees: ln.update,
}));
vi.mock("./lnd", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lnd")>()),
  getLndClient: () => ({ lnd: {} }),
}));

(await import("../db/migrate")).runMigrations();
const { getTreasuryFeePolicy, setTreasuryFeePolicy } = await import("../api/treasury-fee-policy");
const { applyDynamicFees } = await import("./fees");
getTreasuryFeePolicy(); // makes the row

const adjustment = { channel_id: "1x1x1", peer_pubkey: PEER, target_fee_rate_ppm: 250 } as any;
beforeEach(() => { ln.update.mockClear(); });

it.each([0, 2_500])("sends the policy's fixed fee (%s msat) and the channel's own time lock", async (msat) => {
  setTreasuryFeePolicy(msat, 500);
  ln.policies = [{ public_key: PEER, cltv_delta: 99 }, { public_key: OURS, cltv_delta: 40 }];
  expect(await applyDynamicFees([adjustment])).toEqual([{ channel_id: "1x1x1", applied: true, target_fee_rate_ppm: 250 }]);
  expect(ln.update.mock.calls[0][0]).toMatchObject({ fee_rate: 250, base_fee_mtokens: String(msat), cltv_delta: 40 });
});

it("the channel's time lock can't be read: nothing is changed", async () => {
  ln.policies = [{ public_key: PEER, cltv_delta: 99 }, { public_key: OURS }];
  expect(await applyDynamicFees([adjustment])).toEqual([{ channel_id: "1x1x1", applied: false, error: "time_lock_unknown" }]);
  expect(ln.update).not.toHaveBeenCalled();
});
