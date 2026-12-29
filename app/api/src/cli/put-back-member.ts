// The operator's command for a member who joined after the copy that was restored:
// the treasury forgot them and their address, but the bitcoin they paid is in its
// wallet. On the treasury only, and not a web route.
//
//   sudo docker exec bitcorn-lightning-node_api_1 node dist/cli/put-back-member.js <node ID> <address>
//     shows what it finds; with --put-back it does it. docs/operator-runbook.md,
//     "Putting a missing member back".
//
// ⚠ It never writes until when somebody is paid. It gives the treasury back the
// address, and moves the mark of how far payments were looked for to before the
// first one there. The API's scan then counts it like any other: once, from its
// block's time (subscription/detector.ts). A date written here would be added to.

import { ENV } from "../config/env";
import { db } from "../db";
import { getLndChainAddresses, getLndChainTransactions } from "../lightning/lnd";
import { WINDOW_SLACK_BLOCKS } from "../subscription/confirmationTime";
import { subscriptionLabel } from "../subscription/labels";
import { day, sats } from "../subscription/setAside";
import { moveDepositsSeenBack, scriptOf } from "../subscription/spentDeposits";
import { channelPeerName } from "../utils/peer-name";
import { rawTxOutputs } from "../utils/raw-tx";

const USAGE = "Use: <node ID> <the member's own payment address>, and then --put-back to do it.";
/** LND lists every address it ever made, at about 0.8 ms each. */
const ADDRESS_LIST_TIMEOUT_MS = 60_000;

interface Arrival {
  address: string;
  outpoint: string;
  tokens: number;
  at: number;
  /** Infinity while it is unconfirmed. */
  height: number;
}

const who = (pubkey: string) => `${channelPeerName(pubkey)} (${pubkey.slice(0, 16)}…)`;
const payments = (n: number) => (n === 1 ? "1 payment" : `${n} payments`);

/** Everything the wallet ever received at these addresses, spent or not. */
async function arrivalsAt(addresses: string[]): Promise<Arrival[]> {
  const byScript = new Map(addresses.map((a) => [scriptOf(a), a]));
  const { transactions } = await getLndChainTransactions();
  return transactions.flatMap((t) =>
    (t.transaction ? rawTxOutputs(t.transaction) : []).flatMap(({ tokens, script }, vout) => {
      const address = byScript.get(script);
      const height = t.confirmation_height ?? Infinity;
      return address ? [{ address, outpoint: `${t.id}:${vout}`, tokens, at: Date.parse(t.created_at), height }] : [];
    }),
  );
}

/** Why the records themselves don't allow it, or null. */
function refusal(pubkey: string, address: string): string | null {
  const other = db
    .prepare("SELECT member_pubkey AS m FROM subscription WHERE deposit_address = ? AND member_pubkey != ?")
    .get(address, pubkey) as { m: string } | undefined;
  if (other) return `this address belongs to ${who(other.m)}.`;
  const { n } = db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM subscription_payment WHERE member_pubkey = @p)
            + (SELECT COUNT(*) FROM subscription_pending_attribution WHERE member_pubkey = @p) AS n`,
    )
    .get({ p: pubkey }) as { n: number };
  if (n === 0) return null;
  const { paid_through } = db.prepare("SELECT paid_through FROM subscription WHERE member_pubkey = ?").get(pubkey) as { paid_through: number };
  return `${who(pubkey)} is in the records already, with ${payments(n)}, paid through ${day(paid_through)}.`;
}

/** What to print, and whether anything went as asked. Writes only on --put-back. */
export async function putBackMember(args: string[]): Promise<{ ok: boolean; text: string }> {
  const no = (why: string) => ({ ok: false, text: `Nothing changed: ${why}` });
  const node = db.prepare("SELECT pubkey FROM lnd_node_info WHERE id = 1").get() as { pubkey: string } | undefined;
  if (!ENV.treasuryPubkey || node?.pubkey !== ENV.treasuryPubkey) return no("this node isn't the treasury.");

  const [pubkey, address] = args.slice(0, 2).map((a) => a.toLowerCase());
  const write = args.length === 3 && args[2] === "--put-back";
  if (!/^0[23][0-9a-f]{64}$/.test(pubkey ?? "") || !address || (args.length !== 2 && !write)) return no(USAGE);
  if (pubkey === ENV.treasuryPubkey) return no("that is the treasury's own node ID.");
  if (!scriptOf(address) || !(await getLndChainAddresses(ADDRESS_LIST_TIMEOUT_MS)).includes(address)) {
    return no("this address isn't one the treasury's wallet made.");
  }
  const refused = refusal(pubkey, address);
  if (refused) return no(refused);

  // The mark goes back for everybody, so nobody else's payment may be waiting there.
  const members = db.prepare("SELECT member_pubkey AS m, deposit_address AS a FROM subscription").all() as Array<{ m: string; a: string }>;
  const all = await arrivalsAt([address, ...members.map((x) => x.a)]);
  const theirs = all.filter((x) => x.address === address).sort((x, y) => x.at - y.at);
  const first = Math.min(...theirs.map((x) => x.height));
  if (first === Infinity) return no("no confirmed payment has arrived at this address. Check it with the member.");
  const recorded = new Set(
    db.prepare("SELECT txid || ':' || vout FROM subscription_payment WHERE txid IS NOT NULL UNION SELECT txid || ':' || vout FROM subscription_pending_attribution").pluck().all(),
  );
  const replaced = members.find((x) => x.m === pubkey && x.a !== address);
  if (replaced && all.some((x) => x.address === replaced.a)) {
    return no(`money has arrived at the newer address of ${who(pubkey)}, ${replaced.a}. Taking that address away would lose it.`);
  }
  const waiting = all.find(
    (x) => x.address !== address && !recorded.has(x.outpoint) && x.height !== Infinity && x.height > first - 1 - WINDOW_SLACK_BLOCKS,
  );
  if (waiting) {
    const m = members.find((x) => x.a === waiting.address)!.m;
    return no(`a payment from ${who(m)} isn't counted yet, ${waiting.outpoint}. Try again in a minute; if it stays, settle that one first.`);
  }

  if (!write) {
    const lines = [
      replaced
        ? `${who(pubkey)} is in the records with a newer address, ${replaced.a}, and has paid nothing there. It would be replaced.`
        : `${who(pubkey)} has no payment in the records.`,
      `Arrived at ${address}:`,
      ...theirs.map((x) => `  ${sats(x.tokens)}, ${day(x.at)}, ${x.outpoint}${x.height === Infinity ? ", not confirmed yet" : ""}`),
      `Nothing changed yet. ${USAGE}`,
    ];
    return { ok: true, text: lines.join("\n") };
  }

  const late = db
    .transaction(() => {
      // Again, under the lock: the API may have written since.
      const now = refusal(pubkey, address);
      if (now) return now;
      db.prepare(
        `INSERT INTO subscription (member_pubkey, deposit_address, derivation_path, paid_through, created_at, current_tier)
         VALUES (?, ?, ?, 0, ?, 'prepay')
         ON CONFLICT (member_pubkey) DO UPDATE SET deposit_address = excluded.deposit_address, paid_through = 0`,
      ).run(pubkey, address, subscriptionLabel(pubkey), Date.now());
      moveDepositsSeenBack(first - 1);
      return null;
    })
    .immediate();
  if (late) return no(late);
  return {
    ok: true,
    text:
      `Put back: ${who(pubkey)} has ${address}.\n` +
      "The treasury counts what arrived there by itself, within a minute. Run this again to see until when they are paid.",
  };
}

if (require.main === module) {
  putBackMember(process.argv.slice(2))
    // The write is one transaction, so an error leaves nothing behind.
    .catch((err: any) => ({ ok: false, text: `Nothing changed: ${err?.message ?? JSON.stringify(err)}` }))
    .then(({ ok, text }) => {
      console.log(text);
      process.exit(ok ? 0 : 1); // the connection to LND would keep it running
    });
}
