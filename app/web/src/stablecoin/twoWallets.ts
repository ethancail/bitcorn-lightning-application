// One bill and two wallets: a member who pays with MetaMask one day and with the
// BitCorn wallet the next, while a payment by the first may or may not have gone.
//
// Each side keeps its own record of what it was asked for: unclearTries.ts for
// MetaMask, in this browser, and the node's list (`stablecoin_payment`) with
// askedHere.ts for the BitCorn wallet. Neither knows of the other's, and nor does
// either wallet. So before one is asked, the other's record is looked at here.
//
// THE SAME BILL ISN'T THE SAME AMOUNT. On MetaMask's form a member types what
// leaves, and on the BitCorn wallet's what the other person gets, so a bill of 100.00
// leaves as 100.00 from the one and as 100.26 from the other. Two amounts to the same
// address that are no further apart than BitCorn's fee can ever make them count as one bill.
// Counted so by mistake, it costs the member one question.
//
// What was asked of the one can't be proven unsent by the other, and the node's list
// has only the linked wallet's payments. So it holds until the member says so, or,
// for the BitCorn wallet's, until that wallet or the node's list has answered.

import type { AskedPayment } from "./client";
import type { Payment, UnclearTry } from "./unclearTries";

/** The most the contract can take is 1% (SettlementRouter.sol). A cent more, because the BitCorn wallet's form rounds up to one. */
const MOST_FEE = 100n;
const CENT = 10_000n;

interface Paid { recipient: string; units: bigint }
export function sameBill(a: Paid, b: Paid): boolean {
  if (a.recipient.trim().toLowerCase() !== b.recipient.trim().toLowerCase()) return false;
  const [less, more] = a.units < b.units ? [a.units, b.units] : [b.units, a.units];
  return more - less <= more / MOST_FEE + CENT;
}

/** MetaMask's tries that may have paid this bill, the newest first. For the BitCorn wallet's form. */
export function heldByMetaMask(tries: readonly UnclearTry[], p: Payment): UnclearTry[] {
  const note = p.note.trim();
  return tries
    .filter((t) => !t.put_away_at && !t.others?.includes(note) && sameBill({ recipient: t.recipient, units: BigInt(t.units) }, { recipient: p.recipient, units: p.amountUnits }))
    .reverse();
}

/** The BitCorn wallet was asked for this bill, and nobody has said the end of it. */
export interface BitcornHold { kind: "bitcorn_wallet"; on: AskedPayment }
/** `others`: the references of those the member has said are for something else. For MetaMask's form. */
export function heldByBitcorn(asked: readonly AskedPayment[], p: Payment, others: ReadonlySet<string>): BitcornHold | null {
  const on = asked.find((q) => q.state === "maybe" && !others.has(q.trade_ref) && sameBill({ recipient: q.recipient_address, units: BigInt(q.amount_units_raw) }, { recipient: p.recipient, units: p.amountUnits }));
  return on ? { kind: "bitcorn_wallet", on } : null;
}
