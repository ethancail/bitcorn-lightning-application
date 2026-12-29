// guards: money, protocol
// catches: the ordinary fee policy resetting a channel's time lock (ln-service fills in
// 144 blocks where it is missing), and a channel left behind without a word.

import { beforeEach, expect, it, vi } from "vitest";

const PEER = "03" + "bb".repeat(32);
const OURS = "02" + "aa".repeat(32);
const ln = vi.hoisted(() => ({ update: vi.fn(), timeLocks: {} as Record<string, number | undefined> }));
vi.mock("ln-service", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  getChannels: async () => ({
    channels: Object.keys(ln.timeLocks).map((id) => ({ id, partner_public_key: PEER, transaction_id: `tx-${id}`, transaction_vout: 0 })),
  }),
  getChannel: async ({ id }: { id: string }) => ({
    policies: [{ public_key: PEER, cltv_delta: 99 }, { public_key: OURS, cltv_delta: ln.timeLocks[id] }],
  }),
  updateRoutingFees: ln.update,
}));
vi.mock("./lnd", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lnd")>()),
  getLndClient: () => ({ lnd: {} }),
}));
// What the save writes down per channel: fees.newChannels.test.ts, over a real database.
vi.mock("../api/treasury-fee-policy", () => ({ markChannelHasFeePolicy: () => {} }));

const { applyTreasuryFeePolicy } = await import("./fees");
beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  ln.update.mockReset().mockResolvedValue({ failures: [] });
});

it("each channel gets the fee and keeps its own time lock", async () => {
  ln.timeLocks = { "1x1x1": 40, "2x2x2": 80 };
  expect(await applyTreasuryFeePolicy(0, 500)).toEqual([]);
  expect(ln.update.mock.calls.map(([a]) => [a.transaction_id, a.base_fee_mtokens, a.fee_rate, a.cltv_delta])).toEqual([
    ["tx-1x1x1", "0", 500, 40],
    ["tx-2x2x2", "0", 500, 80],
  ]);
});

it("one that can't be read is left alone, one that LND refuses isn't counted as done, and both are reported", async () => {
  ln.timeLocks = { "1x1x1": undefined, "2x2x2": 80, "3x3x3": 40 };
  ln.update.mockImplementation(async (a: any) => ({ failures: a.transaction_id === "tx-2x2x2" ? [{ failure: "refused" }] : [] }));
  expect(await applyTreasuryFeePolicy(1_000, 500)).toEqual([
    { channel_id: "1x1x1", error: "time_lock_unknown" },
    { channel_id: "2x2x2", error: "refused" },
  ]);
  expect(ln.update.mock.calls.map(([a]) => a.transaction_id)).toEqual(["tx-2x2x2", "tx-3x3x3"]);
});
