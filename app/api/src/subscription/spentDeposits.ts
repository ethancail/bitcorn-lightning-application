// Membership payments that LND's wallet has spent before the scan counted them.
//
// getUtxos lists only unspent coins. LND spends any confirmed coin of its wallet,
// a member's payment included, when it opens a channel or sends bitcoin. So the
// scan also reads LND's transactions, from the last block it has dealt with
// (subscription_deposits_seen, migration 110), and takes each output at a deposit
// address from the raw transaction, amount and all. Whether one counts, at which
// price and from when stays the scan's own rules (detector.ts).
//
// ⚠ The mark moves only when everything up to it is in the ledger or set aside,
// so a payment that could not be counted yet is looked for again. The first scan
// ever only sets the mark: older payments may have been settled by hand, and the
// test nodes' teardown spends theirs so that a restored database does not count
// them again (docs/dev-setup.md).

import { bech32 } from "bech32";
import { db } from "../db";
import { getLndChainTransactionsAfter, type getLndUtxos } from "../lightning/lnd";
import { rawTxOutputs } from "../utils/raw-tx";
import { WINDOW_SLACK_BLOCKS } from "./confirmationTime";

type Utxo = Awaited<ReturnType<typeof getLndUtxos>>["utxos"][number];

/** How far payments were looked for. */
export function seenHeight(): number | null {
  const row = db.prepare("SELECT block_height AS h FROM subscription_deposits_seen WHERE id = 1").get() as
    | { h: number }
    | undefined;
  return row?.h ?? null;
}

/**
 * Everything confirmed up to `height` is counted or set aside. `before` is the mark
 * read before the scan read the members: if it has moved since, the operator put a
 * member back meanwhile (cli/put-back-member.ts), whom that scan didn't look for,
 * and the mark stays for the next one.
 */
export function markDepositsSeen(height: number, before: number | null): void {
  db.prepare(
    `INSERT OR REPLACE INTO subscription_deposits_seen (id, block_height)
     SELECT 1, ? WHERE (SELECT block_height FROM subscription_deposits_seen WHERE id = 1) IS ?`,
  ).run(height, before);
}

/** Look again from `height`. Always changes the mark, so that a scan under way sees it. */
export function moveDepositsSeenBack(height: number): void {
  const seen = seenHeight();
  db.prepare("INSERT OR REPLACE INTO subscription_deposits_seen (id, block_height) VALUES (1, ?)").run(
    seen === null ? height : Math.min(height, seen - 1),
  );
}

/** The output script of a deposit address, hex. They are all p2wpkh (createLndChainAddress). */
export function scriptOf(address: string): string | null {
  try {
    const [version, ...words] = bech32.decode(address).words;
    const program = Buffer.from(bech32.fromWords(words));
    return version === 0 && program.length === 20 ? `0014${program.toString("hex")}` : null;
  } catch {
    return null;
  }
}

/**
 * The confirmed outputs at `addresses` that are not among `unspent`, from the
 * marked block to `height`, LND's own. Throws when LND can't say. Asks LND only
 * when there is a block since the mark.
 */
export async function findSpentDeposits(
  addresses: Iterable<string>,
  unspent: readonly Utxo[],
  height: number,
): Promise<Utxo[]> {
  const seen = seenHeight();
  if (seen === null || seen === height) return [];

  const addressByScript = new Map<string, string>();
  for (const address of addresses) {
    const script = scriptOf(address);
    if (script) addressByScript.set(script, address);
  }
  const listed = new Set(unspent.map((u) => `${u.transaction_id}:${u.transaction_vout}`));
  const { transactions } = await getLndChainTransactionsAfter(Math.min(seen, height) - WINDOW_SLACK_BLOCKS);

  const found: Utxo[] = [];
  for (const tx of transactions) {
    if (!tx.transaction || !tx.confirmation_count) continue;
    rawTxOutputs(tx.transaction).forEach(({ tokens, script }, vout) => {
      const address = addressByScript.get(script);
      if (!address || listed.has(`${tx.id}:${vout}`)) return;
      found.push({
        address,
        address_format: "p2wpkh",
        confirmation_count: tx.confirmation_count!,
        output_script: script,
        tokens,
        transaction_id: tx.id,
        transaction_vout: vout,
      });
    });
  }
  return found;
}
