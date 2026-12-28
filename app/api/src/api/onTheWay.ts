// A member's bitcoin that is on its way: not in the confirmed balance and not in
// an open connection, but theirs (bug hunt 1, finding 2). GET /api/node/balances
// adds it to the member's Total, so a close or a top-up never reads as a loss.
//
// Each sat is counted once, from LND's own records. BitCorn's swap rows trail
// LND by up to 15 seconds, so they only say which swaps to look at.
//
//   change, a deposit      unconfirmed_balance (WalletBalance)
//   an opening connection  pending_open_channels: local_balance, when this node
//                          opened it. The other side's is not theirs until it confirms.
//   closing, unconfirmed   waiting_close_channels: local_balance, until the
//                          wallet holds the payout of the closing transaction,
//                          which unconfirmed_balance then counts
//   closed by force        pending_force_closing_channels: limbo_balance, less
//                          what an unconfirmed sweep has already paid the wallet.
//                          LND leaves limbo as it is until the sweep confirms.
//   a top-up               the amount, from Loop's transaction leaving the wallet
//                          until LND has received the payment or the refund
//   a withdrawal           the amount, from the payment leaving the connection
//                          until the wallet has the bitcoin
//
// LND 0.20.1: rpcserver.go WalletBalance, fetchPendingOpenChannels,
// fetchWaitingCloseChannels, arbitratorPopulateForceCloseResp.

import { db } from "../db";
import {
  getLndChainBalance,
  getLndChainTransactions,
  getLndChannels,
  getLndInvoice,
  getLndPayment,
  getLndPendingChainBalance,
  getLndPendingChannels,
} from "../lightning/lnd";

type Channel = Awaited<ReturnType<typeof getLndChannels>>["channels"][number];
type PendingChannel = Awaited<ReturnType<typeof getLndPendingChannels>>["pending_channels"][number];
type ChainTransaction = Awaited<ReturnType<typeof getLndChainTransactions>>["transactions"][number];

/** A swap to look for in LND's records. */
export type SwapInLnd = {
  swap_type: "loop_out" | "loop_in";
  amount_sat: number;
  /** The payment hash of the swap's Lightning payment. */
  hash: string;
  prepay_sat: number;
  /** Loop Out: where the bitcoin arrives. */
  destination_address: string | null;
  started_at: number;
  /** Loop says it failed for good: only a payment still in flight comes back. */
  failed: boolean;
  /** LND has settled the swap's Lightning payment (Loop Out: sent; Loop In: received). */
  settled: boolean;
};

export type LndView = {
  confirmed: number;
  unconfirmed: number;
  channels: Channel[];
  pending: PendingChannel[];
  transactions: ChainTransaction[];
  swaps: SwapInLnd[];
};

export type OnTheWay = { unconfirmed: number; opening: number; closing: number; top_up: number; withdrawal: number };

/** An anchor output. A transaction that gains the wallet no more swept nothing else. */
const ANCHOR_SAT = 330;

const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
const pays = (tx: ChainTransaction) => !tx.is_outgoing && tx.tokens > 0;

/** What a closing connection holds that the wallet doesn't count yet. */
function closingSats(ch: PendingChannel, txs: ChainTransaction[]): number {
  if (!ch.is_timelocked) {
    const paidOut = txs.some(
      (tx) => pays(tx) && tx.inputs.some((i) => i.transaction_id === ch.transaction_id && i.transaction_vout === ch.transaction_vout),
    );
    return paidOut ? 0 : ch.local_balance;
  }

  // Closed by force. No pending_balance means a limbo of 0, never local_balance.
  const limbo = ch.pending_balance ?? 0;
  const htlcs = ch.pending_payments ?? [];
  const commitOutput = limbo - sum(htlcs.map((h) => h.tokens));
  // The closing transaction and what spends it: a payment in flight takes two steps.
  const from = new Set([ch.close_transaction_id]);
  const spends = (tx: ChainTransaction) => tx.inputs.some((i) => !i.is_local && from.has(i.transaction_id));
  for (let size = 0; size !== from.size; ) {
    size = from.size;
    for (const tx of txs) if (spends(tx)) from.add(tx.id);
  }
  let inWallet = 0;
  for (const tx of txs) {
    if (tx.is_confirmed || !pays(tx) || !spends(tx)) continue;
    const isHtlc = (i: ChainTransaction["inputs"][number]) =>
      htlcs.find((h) => h.transaction_id === i.transaction_id && h.transaction_vout === i.transaction_vout);
    const swept = sum(tx.inputs.map((i) => isHtlc(i)?.tokens ?? 0));
    const other = tx.inputs.some((i) => i.transaction_id === ch.close_transaction_id && !isHtlc(i));
    // The sweep's fee is spent, so the whole output goes, not only what arrived.
    inWallet += Math.max(tx.tokens, swept + (other && tx.tokens > swept + ANCHOR_SAT ? commitOutput : 0));
  }
  return Math.max(0, limbo - inWallet);
}

/** What a top-up has taken from the wallet and not yet put anywhere. */
function topUpSats(s: SwapInLnd, txs: ChainTransaction[]): number {
  if (s.settled) return 0;
  // Loop's label for the transaction (loop v0.33, labels/lnd_labels.go).
  const sent = txs.find((tx) => tx.is_outgoing && tx.description === `loopd -- InHtlc(swap=${s.hash.slice(0, 6)})`);
  if (!sent) return 0;
  const refunded = txs.some((tx) => pays(tx) && tx.inputs.some((i) => !i.is_local && i.transaction_id === sent.id));
  return refunded ? 0 : s.amount_sat;
}

/** What a withdrawal has taken from the connection and not yet put in the wallet. */
function withdrawalSats(s: SwapInLnd, channels: Channel[], txs: ChainTransaction[]): number {
  const inFlight = sum(
    channels.flatMap((c) => c.pending_payments ?? []).filter((p) => p.is_outgoing && p.id === s.hash).map((p) => p.tokens),
  );
  if (s.failed) return Math.min(s.amount_sat, inFlight);
  const arrived = txs.some(
    (tx) => pays(tx) && s.destination_address !== null && tx.output_addresses.includes(s.destination_address) &&
      Date.parse(tx.created_at) >= s.started_at - 1_000,
  );
  if (arrived) return 0;
  if (s.settled) return s.amount_sat;
  // The prepay left first, as a payment of its own, and is part of the amount.
  return inFlight > 0 ? Math.min(s.amount_sat, inFlight + s.prepay_sat) : 0;
}

export function onTheWay(v: LndView): OnTheWay {
  return {
    unconfirmed: v.unconfirmed,
    opening: sum(v.pending.filter((p) => p.is_opening && !p.is_partner_initiated).map((p) => p.local_balance)),
    closing: sum(v.pending.filter((p) => p.is_closing).map((p) => closingSats(p, v.transactions))),
    top_up: sum(v.swaps.filter((s) => s.swap_type === "loop_in").map((s) => topUpSats(s, v.transactions))),
    withdrawal: sum(v.swaps.filter((s) => s.swap_type === "loop_out").map((s) => withdrawalSats(s, v.channels, v.transactions))),
  };
}

const LOOK_BACK_MS = 30 * 86_400_000;
/** loopd reports these as failed and still works on the swap. */
const STILL_WORKED_ON = "('FAILURE_REASON_TEMPORARY', 'FAILURE_REASON_INCORRECT_AMOUNT')";

/** The swaps that may hold bitcoin outside the wallet and the connections. */
function swapRows() {
  return db.prepare(`
    SELECT * FROM (
      SELECT r.swap_type, r.amount_sat, e.provider_swap_id AS hash, COALESCE(r.quoted_prepay_sat, 0) AS prepay_sat,
             r.destination_address, e.started_at,
             (r.status = 'failed' AND COALESCE(r.failure_reason, '') NOT IN ${STILL_WORKED_ON}) AS failed
      FROM swap_requests r JOIN swap_executions e ON e.swap_request_id = r.id
      WHERE e.provider_swap_id IS NOT NULL AND r.status != 'completed' AND r.created_at > ?
    ) WHERE NOT failed OR swap_type = 'loop_out'
  `).all(Date.now() - LOOK_BACK_MS) as Array<Omit<SwapInLnd, "failed" | "settled"> & { failed: 0 | 1 }>;
}

/** LND has no such payment (ln-service's 404) or invoice (gRPC NOT_FOUND in its 503). */
const notFound = (err: unknown) => {
  if (Array.isArray(err) && (err[0] === 404 || err[2]?.err?.code === 5)) return { is_confirmed: false };
  throw err;
};

async function readLnd(): Promise<LndView> {
  const swaps = await Promise.all(
    swapRows().map(async (row): Promise<SwapInLnd> => {
      const read = row.swap_type === "loop_in" ? getLndInvoice : getLndPayment;
      const settled = row.failed ? false : (await read(row.hash).catch(notFound)).is_confirmed === true;
      return { ...row, failed: row.failed === 1, settled };
    }),
  );
  const [{ chain_balance }, { pending_chain_balance }, { channels }, { pending_channels }] = await Promise.all([
    getLndChainBalance(),
    getLndPendingChainBalance(),
    getLndChannels(),
    getLndPendingChannels(),
  ]);
  const needsTransactions = swaps.length > 0 || pending_channels.some((p) => p.is_closing);
  const { transactions } = needsTransactions ? await getLndChainTransactions() : { transactions: [] };
  return { confirmed: chain_balance, unconfirmed: pending_chain_balance, channels, pending: pending_channels, transactions, swaps };
}

/**
 * The member's whole balance and the part of it that is on its way. Throws when
 * LND can't be read: a part that is missing must not read as 0.
 */
export async function memberTotal(): Promise<{ on_the_way: OnTheWay; on_the_way_sats: number; member_total_sats: number }> {
  // The reads take a moment. If bitcoin moved between them, it could be seen on
  // both sides or on neither, so they are taken again until two agree.
  let seen = "";
  for (let i = 0; ; i++) {
    const view = await readLnd();
    const way = onTheWay(view);
    const parts = [view.confirmed, sum(view.channels.map((c) => c.local_balance)), ...Object.values(way)];
    if (seen === parts.join() || i === 3) {
      return { on_the_way: way, on_the_way_sats: sum(Object.values(way)), member_total_sats: sum(parts) };
    }
    seen = parts.join();
  }
}
