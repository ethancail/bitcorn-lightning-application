// What closing each of this node's channels cost, whoever paid it. Worked out
// from LND's own records on every read, so nothing is stored and closes made
// before this version, by the other side, or by LND's own retry are in it too.

import { getLndChainTransactions, getLndClosedChannels, getLndPendingChannels } from "../lightning/lnd";
import { outputsTotalSats } from "../utils/raw-tx";

/** How many finished closes the list holds, newest first. */
const LIMIT = 50;

export type ClosedChannel = {
  peer_pubkey: string;
  capacity_sat: number;
  /** When the closing transaction was made; null when LND doesn't say. */
  closed_at: number | null;
  closing_txid: string | null;
  /** The real network fee: the capacity less what the closing transaction pays
   *  out. null while not known, and for good when `confirmed`: LND keeps a
   *  closing transaction only when some of it came to this node. */
  fee_sats: number | null;
  /** LND reports the close finished. Before that another transaction, with another
   *  fee, can still take this one's place. */
  confirmed: boolean;
  /** Whoever opened a channel pays its closing fee; null when LND doesn't say. */
  paid_by: "us" | "them" | null;
};

export async function getClosedChannels(): Promise<ClosedChannel[]> {
  const [{ pending_channels }, { channels }, { transactions }] = await Promise.all([
    getLndPendingChannels(),
    getLndClosedChannels(),
    getLndChainTransactions(),
  ]);
  const byId = new Map(transactions.map((tx) => [tx.id, tx]));
  const payer = (partnerOpened: boolean | undefined) => (partnerOpened === undefined ? null : partnerOpened ? "them" : "us");

  const closing = pending_channels.filter((c) => c.is_closing).map((c): ClosedChannel => ({
    peer_pubkey: c.partner_public_key,
    capacity_sat: c.capacity,
    closed_at: null,
    closing_txid: c.close_transaction_id ?? null,
    fee_sats: null,
    confirmed: false,
    paid_by: payer(c.is_partner_initiated),
  }));
  const closed = channels
    .filter((c) => c.close_transaction_id !== undefined && !c.is_funding_cancel) // it did open, and close
    .sort((a, b) => (b.close_confirm_height ?? 0) - (a.close_confirm_height ?? 0))
    .slice(0, LIMIT)
    .map((c): ClosedChannel => {
      const tx = byId.get(c.close_transaction_id!);
      const fee = tx?.transaction ? c.capacity - outputsTotalSats(tx.transaction) : null;
      return {
        peer_pubkey: c.partner_public_key,
        capacity_sat: c.capacity,
        closed_at: tx ? Date.parse(tx.created_at) : null,
        closing_txid: c.close_transaction_id!,
        fee_sats: fee !== null && fee >= 0 ? fee : null,
        confirmed: true,
        paid_by: payer(c.is_partner_initiated),
      };
    });
  return [...closing, ...closed];
}
