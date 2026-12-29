// Is a counted membership payment still in the chain?
//
// A payment counts at its first confirmation (detector.ts). For its first blocks a
// reorganisation can drop it: most come back by themselves in a later block, one
// that was paid elsewhere meanwhile doesn't. So the scan looks for each newly
// counted payment once per new block, until it is DEEP_ENOUGH, and tells the
// operator when it is gone. Nothing is taken back: that is the operator's decision.
//
// ⚠ A miss counts only when LND is synced and past the block of the last look, so an
// LND that is catching up, or behind, says nothing; and one miss alone is not told.

import type { TreasuryAlert } from "../api/treasury-alerts";
import { db } from "../db";
import { getLndChainTransactionsAfter } from "../lightning/lnd";
import { channelPeerName } from "../utils/peer-name";
import { WINDOW_SLACK_BLOCKS } from "./confirmationTime";
import { day, sats } from "./setAside";

const DEEP_ENOUGH = 6;
const MISSES_BEFORE_TOLD = 2;

/** Start looking for a payment that was just counted, confirmed at `blockHeight`.
 *  Never throws: the credit stands without it. */
export function watchCountedPayment(txid: string, vout: number, blockHeight: number, lndHeight: number | null): void {
  if (lndHeight !== null && lndHeight - blockHeight + 1 >= DEEP_ENOUGH) return;
  try {
    db.prepare(
      `INSERT OR REPLACE INTO subscription_payment_in_chain (txid, vout, block_height, looked_at_height)
       VALUES (?, ?, ?, ?)`,
    ).run(txid, vout, blockHeight, Math.max(blockHeight, lndHeight ?? 0));
  } catch (err: any) {
    console.warn(`[subscription] payment ${txid}:${vout} is counted but not looked for in later blocks: ${err?.message ?? err}`);
  }
}

/** One look for each payment not looked for at this height yet. `height` is LND's own,
 *  and LND was synced when it gave it. Throws when LND can't list its transactions:
 *  that is no miss, and the next scan asks again. */
export async function lookForCountedPayments(height: number): Promise<void> {
  // Its time has passed: there is nothing left to decide.
  db.prepare(
    `DELETE FROM subscription_payment_in_chain WHERE NOT EXISTS (
       SELECT 1 FROM subscription_payment p
       WHERE p.txid = subscription_payment_in_chain.txid AND p.vout = subscription_payment_in_chain.vout
         AND p.received_at + p.period_extension_days * 86400000 > ?)`,
  ).run(Date.now());
  const due = db
    .prepare("SELECT txid, vout, block_height FROM subscription_payment_in_chain WHERE looked_at_height < ?")
    .all(height) as Array<{ txid: string; vout: number; block_height: number }>;
  if (due.length === 0) return;

  const { transactions } = await getLndChainTransactionsAfter(
    Math.min(...due.map((p) => p.block_height)) - WINDOW_SLACK_BLOCKS,
  );
  const blockOf = new Map(transactions.map((t) => [t.id, t.is_confirmed ? t.confirmation_height : undefined]));
  for (const p of due) {
    const inBlock = blockOf.get(p.txid);
    if (inBlock === undefined) {
      db.prepare(
        "UPDATE subscription_payment_in_chain SET misses = misses + 1, looked_at_height = ? WHERE txid = ? AND vout = ?",
      ).run(height, p.txid, p.vout);
    } else if (height - inBlock + 1 >= DEEP_ENOUGH) {
      db.prepare("DELETE FROM subscription_payment_in_chain WHERE txid = ? AND vout = ?").run(p.txid, p.vout);
    } else {
      db.prepare(
        "UPDATE subscription_payment_in_chain SET misses = 0, block_height = ?, looked_at_height = ? WHERE txid = ? AND vout = ?",
      ).run(inBlock, height, p.txid, p.vout);
    }
  }
}

interface GonePayment {
  txid: string;
  vout: number;
  member_pubkey: string;
  amount_sats: number;
  received_at: number;
}

/** SUBSCRIPTION_PAYMENT_GONE. Stands until the payment is in the chain again or its time has passed. */
export function paymentGoneAlert(nowMs: number): TreasuryAlert | null {
  const gone = db
    .prepare(
      `SELECT p.txid, p.vout, p.member_pubkey, p.amount_sats, p.received_at
       FROM subscription_payment_in_chain c JOIN subscription_payment p ON p.txid = c.txid AND p.vout = c.vout
       WHERE c.misses >= ? ORDER BY p.received_at, p.txid, p.vout`,
    )
    .all(MISSES_BEFORE_TOLD) as GonePayment[];
  if (gone.length === 0) return null;
  const [p] = gone;
  const what =
    gone.length === 1
      ? `A payment of ${sats(p.amount_sats)} from ${channelPeerName(p.member_pubkey)}, counted ${day(p.received_at)}, is no longer in the Bitcoin chain.`
      : `${gone.length} membership payments that were counted are no longer in the Bitcoin chain.`;
  return {
    type: "SUBSCRIPTION_PAYMENT_GONE",
    heading: gone.length === 1 ? "A counted membership payment is gone" : "Counted membership payments are gone",
    severity: "warning",
    message:
      `${what} Often it confirms again by itself, and this notice ends. Nothing was taken back: that is your decision. ` +
      "See 'A counted payment is gone' in the operator runbook.",
    data: {
      count: gone.length,
      payments: gone.map((x) => ({
        outpoint: `${x.txid}:${x.vout}`,
        member: x.member_pubkey.slice(0, 16),
        amount_sats: x.amount_sats,
        counted_at: x.received_at,
      })),
    },
    at: nowMs,
  };
}
