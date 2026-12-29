// guards: money
// A member's bitcoin on its way is counted exactly once in every state a
// connection, a top-up or a withdrawal passes through: never missing, never
// twice, and never the other side's. The inputs are LND's fields as ln-service gives them.

import fs from "fs";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { LndView, SwapInLnd } from "./onTheWay";

const TMP = vi.hoisted(() => {
  const dir = require("fs").mkdtempSync(require("path").join(require("os").tmpdir(), "bitcorn-on-the-way-"));
  process.env.DB_DIR = dir;
  return dir;
});
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
const { onTheWay } = await import("./onTheWay");

const FUNDING = "f".repeat(64);
const CLOSE = "c".repeat(64);
const HASH = "abcdef" + "0".repeat(58);
const HOME = "bcrt1qhome";

const view = (over: Partial<LndView> = {}): LndView =>
  ({ confirmed: 0, unconfirmed: 0, channels: [], pending: [], transactions: [], swaps: [], ...over });
/** Everything a member is told is theirs. */
const total = (v: LndView) =>
  v.confirmed + v.channels.reduce((n, c) => n + c.local_balance, 0) + Object.values(onTheWay(v)).reduce((a, b) => a + b, 0);

let n = 0;
const tx = (over: Record<string, unknown>) =>
  ({ id: `t${n++}`, is_confirmed: false, is_outgoing: false, tokens: 0, inputs: [], output_addresses: [], created_at: new Date(2_000_000).toISOString(), ...over }) as any;
const from = (transaction_id: string, transaction_vout = 0, is_local = false) => ({ transaction_id, transaction_vout, is_local });
const channel = (local_balance: number, pending_payments: any[] = []) => ({ local_balance, pending_payments }) as any;
const pending = (over: Record<string, unknown>) =>
  ({ capacity: 1_000_000, partner_public_key: "02", is_partner_initiated: false, is_timelocked: false, local_balance: 0, transaction_id: FUNDING, transaction_vout: 0, ...over }) as any;

describe("a connection", () => {
  it("opening from one coin of 3,000,000: the change and the connection, less the fees", () => {
    expect(total(view({ unconfirmed: 1_999_000, pending: [pending({ is_opening: true, local_balance: 996_000 })] }))).toBe(2_995_000);
  });

  it("opened by the other side: nothing is theirs until it confirms", () => {
    expect(total(view({ pending: [pending({ is_opening: true, is_partner_initiated: true, local_balance: 50_000 })] }))).toBe(0);
  });

  const closing = pending({ is_closing: true, local_balance: 600_000, pending_balance: 600_000, close_transaction_id: CLOSE });
  const payout = (over = {}) => tx({ id: CLOSE, tokens: 599_000, inputs: [from(FUNDING)], ...over });

  it("closing, not yet in the wallet: its balance", () => {
    expect(total(view({ pending: [closing] }))).toBe(600_000);
  });

  it("closing together, the payout in the wallet: the payout alone, unconfirmed or confirmed, also when LND names an older closing transaction", () => {
    expect(total(view({ pending: [closing], unconfirmed: 599_000, transactions: [payout()] }))).toBe(599_000);
    expect(total(view({ pending: [closing], confirmed: 599_000, transactions: [payout({ is_confirmed: true })] }))).toBe(599_000);
    expect(total(view({ pending: [closing], unconfirmed: 599_000, transactions: [payout({ id: "newer" })] }))).toBe(599_000);
  });

  it("closing by force, unconfirmed: LND lists the transaction, which pays the wallet nothing yet", () => {
    expect(total(view({ pending: [closing], transactions: [payout({ tokens: 0 })] }))).toBe(600_000);
  });
});

describe("a connection closed by force and confirmed", () => {
  const HTLC = { tokens: 40_000, transaction_id: CLOSE, transaction_vout: 3 };
  const forced = (over: Record<string, unknown> = {}) =>
    pending({ is_closing: true, is_timelocked: true, local_balance: 600_000, close_transaction_id: CLOSE, pending_balance: 640_330, pending_payments: [HTLC], ...over });

  it("waiting: all of LND's limbo balance, payments in flight included", () => {
    expect(total(view({ pending: [forced()] }))).toBe(640_330);
  });

  it("the sweep is in the wallet, unconfirmed: what it swept is not counted again, nor its fee", () => {
    const sweep = tx({ tokens: 599_500, inputs: [from(CLOSE, 1)] });
    expect(total(view({ pending: [forced()], unconfirmed: 599_500, transactions: [sweep] }))).toBe(599_500 + 40_000);
  });

  it("a payment swept on its own leaves the rest in limbo", () => {
    const sweep = tx({ tokens: 39_800, inputs: [from(CLOSE, 3)] });
    expect(total(view({ pending: [forced()], unconfirmed: 39_800, transactions: [sweep] }))).toBe(39_800 + 600_330);
  });

  it("a payment swept in two steps is not counted twice, though LND names the first step's output", () => {
    const step1 = tx({ id: "step1", is_outgoing: true, tokens: 300, inputs: [from(CLOSE, 3), from("own", 0, true)] });
    const step2 = tx({ tokens: 39_500, inputs: [from("step1")] });
    expect(total(view({ pending: [forced()], unconfirmed: 39_500, transactions: [step2, step1] }))).toBe(640_330);
  });

  it("an anchor spent to speed up the close sweeps nothing", () => {
    const cpfp = tx({ is_outgoing: true, tokens: 900, inputs: [from(CLOSE, 0), from("own", 0, true)] });
    expect(total(view({ pending: [forced()], transactions: [cpfp] }))).toBe(640_330);
  });

  it("the sweep confirmed: LND's limbo is 0, and the connection's old balance does not come back", () => {
    const sweep = tx({ tokens: 639_000, is_confirmed: true, inputs: [from(CLOSE, 1)] });
    expect(total(view({ confirmed: 639_000, pending: [forced({ pending_balance: undefined, pending_payments: [] })], transactions: [sweep] }))).toBe(639_000);
  });
});

describe("a swap of 500,000, from 2,000,000", () => {
  const swap = (over: Partial<SwapInLnd>): SwapInLnd =>
    ({ swap_type: "loop_in", amount_sat: 500_000, hash: HASH, prepay_sat: 0, destination_address: null, started_at: 1_000_000, failed: false, settled: false, ...over });
  const sent = tx({ id: "htlc", is_outgoing: true, tokens: 501_000, description: "loopd -- InHtlc(swap=abcdef)", inputs: [from("own", 0, true)] });

  it("top-up: whole before it leaves, on the way after, and once when it arrives or comes back", () => {
    expect(total(view({ confirmed: 2_000_000, swaps: [swap({})] }))).toBe(2_000_000);
    expect(total(view({ unconfirmed: 1_499_000, transactions: [sent], swaps: [swap({})] }))).toBe(1_999_000);
    expect(total(view({ confirmed: 1_499_000, channels: [channel(498_000)], transactions: [sent], swaps: [swap({ settled: true })] }))).toBe(1_997_000);
    const refund = tx({ tokens: 499_000, inputs: [from("htlc", 1)] });
    expect(total(view({ confirmed: 1_499_000, unconfirmed: 499_000, transactions: [sent, refund], swaps: [swap({})] }))).toBe(1_998_000);
  });

  it("top-up: spending the change is not a refund", () => {
    const spend = tx({ tokens: 5, inputs: [from("htlc", 0, true)] });
    expect(onTheWay(view({ transactions: [sent, spend], swaps: [swap({})] })).top_up).toBe(500_000);
  });

  const out = (over: Partial<SwapInLnd> = {}) => swap({ swap_type: "loop_out", prepay_sat: 30_000, destination_address: HOME, ...over });
  const paying = (tokens: number) => [{ id: HASH, is_outgoing: true, tokens }, { id: "other", is_outgoing: true, tokens: 7 }];
  const arrival = (over = {}) => tx({ tokens: 499_000, output_addresses: [HOME], ...over });

  it("withdrawal: whole before the payment leaves, on the way while it is paid, and once when the bitcoin arrives", () => {
    expect(total(view({ channels: [channel(2_000_000)], swaps: [out()] }))).toBe(2_000_000);
    expect(total(view({ channels: [channel(1_498_000, paying(472_000))], swaps: [out()] }))).toBe(1_998_000);
    expect(total(view({ channels: [channel(1_498_000)], swaps: [out({ settled: true })] }))).toBe(1_998_000);
    for (const v of [{ unconfirmed: 499_000 }, { confirmed: 499_000 }]) {
      expect(total(view({ ...v, channels: [channel(1_498_000, paying(472_000))], transactions: [arrival()], swaps: [out()] }))).toBe(1_997_000);
    }
  });

  it("withdrawal: an older deposit to the same address is not the arrival", () => {
    const older = arrival({ created_at: new Date(1_000).toISOString() });
    expect(onTheWay(view({ transactions: [older], swaps: [out({ settled: true })] })).withdrawal).toBe(500_000);
  });

  it("withdrawal that failed: only a payment still in flight comes back, never the prepay", () => {
    expect(onTheWay(view({ channels: [channel(0, paying(472_000))], swaps: [out({ failed: true })] })).withdrawal).toBe(472_000);
    expect(onTheWay(view({ channels: [channel(0)], swaps: [out({ failed: true })] })).withdrawal).toBe(0);
  });
});
