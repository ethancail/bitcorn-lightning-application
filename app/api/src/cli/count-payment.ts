// The operator's command for a membership payment that was set aside: count it, or
// mark it as looked at. On the treasury only, and not a web route.
//
//   sudo docker exec bitcorn-lightning-node_api_1 node dist/cli/count-payment.js
//     lists them; with <txid>:<vout> it shows one; with --days <n> or --leave it
//     decides. docs/operator-runbook.md, "Counting a payment by hand".
//
// It runs beside the API, in its own process, on the same database.

import { ENV } from "../config/env";
import { db } from "../db";
import { channelPeerName } from "../utils/peer-name";
import { getSubscriptionPolicy } from "../subscription/policy";
import { day, decideSetAside, listSetAsidePayments, sats, type SetAsidePayment } from "../subscription/setAside";

/** More days than this is a typing mistake: a set-aside payment is below one period's price. */
const MAX_DAYS = 366;

const USAGE = "Use: <txid>:<vout>, and then --days <1 to 366> to count it or --leave to leave it uncounted.";

/** The key beside the name: two members can go by one name. */
function describe(p: SetAsidePayment): string {
  const price = p.price_sats === null ? "" : ` (the price was ${sats(p.price_sats)})`;
  return `${p.txid}:${p.vout}\n  ${sats(p.amount_sats)} from ${channelPeerName(p.member_pubkey)} (${p.member_pubkey.slice(0, 16)}), confirmed ${day(p.confirmed_at)}${price}`;
}

/** What to print, and whether anything went as asked. Writes only on --days or --leave. */
export function countPayment(args: string[], nowMs: number): { ok: boolean; text: string } {
  const node = db.prepare("SELECT pubkey FROM lnd_node_info WHERE id = 1").get() as { pubkey: string } | undefined;
  if (!ENV.treasuryPubkey || node?.pubkey !== ENV.treasuryPubkey) {
    return { ok: false, text: "Nothing changed: this node isn't the treasury." };
  }

  const open = listSetAsidePayments();
  if (args.length === 0) {
    if (open.length === 0) return { ok: true, text: "No membership payment is waiting to be looked at." };
    return { ok: true, text: `${open.map(describe).join("\n")}\n${USAGE}` };
  }

  const outpoint = /^([0-9a-f]{64}):(\d{1,6})$/.exec(args[0].toLowerCase());
  if (!outpoint) return { ok: false, text: `Nothing changed. ${USAGE}` };
  const [txid, vout] = [outpoint[1], Number(outpoint[2])];

  if (args.length === 1) {
    const p = open.find((x) => x.txid === txid && x.vout === vout);
    if (!p) return { ok: false, text: "This payment isn't waiting to be looked at." };
    const { price_sats, period_days } = getSubscriptionPolicy();
    const buys = Math.floor((p.amount_sats / price_sats) * period_days);
    return {
      ok: true,
      text: `${describe(p)}\n  At today's price, ${sats(price_sats)} for ${period_days} days, it would buy ${buys} days.\nNothing changed yet. ${USAGE}`,
    };
  }

  const days = args[1] === "--days" && args.length === 3 && /^\d{1,3}$/.test(args[2]) ? Number(args[2]) : 0;
  const leave = args[1] === "--leave" && args.length === 2;
  if (!leave && (days < 1 || days > MAX_DAYS)) return { ok: false, text: `Nothing changed. ${USAGE}` };

  const out = decideSetAside(txid, vout, leave ? "leave" : { count_days: days }, nowMs);
  switch (out.kind) {
    case "counted": {
      const name = channelPeerName(out.payment.member_pubkey);
      return {
        ok: true,
        text:
          out.paid_through >= nowMs
            ? `Counted: ${name} is now paid through ${day(out.paid_through)}.`
            : `Counted, but ${name}'s membership still ran out on ${day(out.paid_through)}: the days count from when the payment confirmed.`,
      };
    }
    case "left":
      return { ok: true, text: "Left uncounted. The alert no longer shows it." };
    case "already_counted":
      return { ok: false, text: "Nothing changed: this payment is already counted." };
    case "already_left":
      return { ok: false, text: "Nothing changed: this payment is already left uncounted." };
    case "not_set_aside":
      return { ok: false, text: "Nothing changed: no payment with this number was set aside." };
  }
}

if (require.main === module) {
  let result: { ok: boolean; text: string };
  try {
    result = countPayment(process.argv.slice(2), Date.now());
  } catch (err: any) {
    // Every write is in one transaction, so an error leaves nothing behind.
    result = { ok: false, text: `Nothing changed: ${err?.message ?? err}` };
  }
  console.log(result.text);
  process.exitCode = result.ok ? 0 : 1;
}
