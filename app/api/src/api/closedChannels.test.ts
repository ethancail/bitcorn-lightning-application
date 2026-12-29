// guards: money
// What a close really cost, whoever paid it: from the closing transaction once
// LND reports the close finished, and never a figure before that.
import { beforeEach, expect, it, vi } from "vitest";

const lnd = vi.hoisted(() => ({ pending: [] as any[], closed: [] as any[], transactions: [] as any[] }));
vi.mock("../lightning/lnd", () => ({
  getLndPendingChannels: async () => ({ pending_channels: lnd.pending }),
  getLndClosedChannels: async () => ({ channels: lnd.closed }),
  getLndChainTransactions: async () => ({ transactions: lnd.transactions }),
}));
const { getClosedChannels } = await import("./closedChannels");

// Made with bitcoinjs-lib: one output of 1,999,000 sats, from a 2,000,000 sat channel.
const PAYS_1_999_000 =
  "020000000107070707070707070707070707070707070707070707070707070707070707070100000000ffffffff0198801e0000000000160014010101010101010101010101010101010101010100000000";
const PEER = "02" + "ab".repeat(32);
const channel = (over: object) => ({ partner_public_key: PEER, capacity: 2_000_000, is_partner_initiated: true, is_funding_cancel: false, ...over });
const listed = (id: string) => ({ id, created_at: "2026-12-01T10:00:00.000Z", transaction: PAYS_1_999_000 });

beforeEach(() => Object.assign(lnd, { pending: [], closed: [], transactions: [] }));

it("the real fee of a finished close, paid by the member or by us", async () => {
  lnd.closed = [
    channel({ close_transaction_id: "aa", close_confirm_height: 10 }),
    channel({ close_transaction_id: "bb", close_confirm_height: 20, is_partner_initiated: false }),
  ];
  lnd.transactions = [listed("aa"), listed("bb")];
  expect((await getClosedChannels()).map((c) => [c.closing_txid, c.fee_sats, c.paid_by])).toEqual([
    ["bb", 1_000, "us"],
    ["aa", 1_000, "them"],
  ]);
});

it("no figure while the close is under way, although LND lists its transaction, nor for one LND doesn't have", async () => {
  lnd.pending = [channel({ is_closing: true, close_transaction_id: "cc" }), channel({ is_opening: true })];
  lnd.closed = [
    channel({ close_transaction_id: "dd", close_confirm_height: 10 }),
    channel({ is_funding_cancel: true }), // never opened
  ];
  lnd.transactions = [listed("cc")];
  expect((await getClosedChannels()).map((c) => [c.closing_txid, c.fee_sats, c.confirmed])).toEqual([
    ["cc", null, false],
    ["dd", null, true],
  ]);
});
