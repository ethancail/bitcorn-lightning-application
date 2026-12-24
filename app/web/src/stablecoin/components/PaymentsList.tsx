// PaymentsList: payments on their way or failed (from this browser), then the
// settled ones the node has indexed.
//
// A RECEIVED row shows the net the member was credited and a SENT row the gross
// they were debited: the recipient bears the fee (settlementAmounts.ts). Details
// has the exact figures, which add up.
//
// NO DATE on a payment: the node stores when it SAW it, not when it happened.
// "Pay again" only on payments the member SENT: anyone can send them a tiny
// payment from an address made to look like a seller's.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { shortAddress } from "../address";
import type { AskedPayment, SettlementRow } from "../client";
import {
  basescanBlockUrl,
  basescanTxUrl,
  dollars,
  formatUsdcGrouped,
  groupThousands,
} from "../contract";
import type { PendingEntry } from "../pendingStore";
import { netUnits, viewerDetailAmounts, viewerHeadlineAmount } from "../settlementAmounts";
import type { BitcornWallet } from "../useBitcornWallet";
import type { Names } from "../useNames";
import type { Payments } from "../usePayments";
import { DEFAULT_CHAIN } from "../wagmi";
import NameIt from "./NameIt";

export default function PaymentsList({
  payments,
  feeBps,
  offline,
  onPayAgain,
  bitcorn = null,
  onAskWallet,
  linkedAddress = null,
  names = null,
}: {
  payments: Payments;
  /** For what a payment on its way will deliver; null when not known. */
  feeBps: number | null;
  /** The page already says the node can't be reached. */
  offline: boolean;
  /** Absent when this member cannot send. */
  onPayAgain?: (address: string) => void;
  /** null on a node that doesn't offer the BitCorn wallet. */
  bitcorn?: BitcornWallet | null;
  /** Ask the BitCorn wallet what became of a payment. */
  onAskWallet?: (payment: AskedPayment) => void;
  /** The linked wallet, in small letters. */
  linkedAddress?: string | null;
  /** The member's names for addresses, with the BitCorn wallet. The amounts are then in dollars. */
  names?: Names | null;
}) {
  const { view, rows, pending } = payments;
  const maybe = bitcorn?.maybe ?? [];
  const [open, setOpen] = useState<string | null>(null);
  const toggle = (key: string) => setOpen((was) => (was === key ? null : key));
  const failedRead = view.kind === "error" || (view.kind === "loaded" && view.error !== undefined);
  const empty = rows.length + pending.length + maybe.length === 0;

  return (
    <section>
      <div className="pay-h"><h2>Payments</h2></div>
      {view.kind === "loading" && empty && <p className="hint" role="status">Getting your payments…</p>}
      {failedRead && !offline && (
        <div className="mark warn" role="status">
          <i aria-hidden>⚠</i>
          <span>
            {view.kind === "error" ? "Couldn't load your payments." : "Couldn't refresh your payments. These are from the last time it worked."}{" "}
            <button type="button" className="txt" onClick={payments.refresh}>Try again</button>
          </span>
        </div>
      )}
      {!empty && (
        <ul className="pays">
          {maybe.map((p) => (
            <MaybeRow key={p.trade_ref} payment={p} names={names} otherWallet={p.wallet_address !== linkedAddress} here={bitcorn!.askedHere(p.trade_ref)} onAsk={onAskWallet && (() => onAskWallet(p))} onDismiss={() => bitcorn!.dismiss(p.trade_ref)} />
          ))}
          {pending.map((entry) => (
            <PendingRow
              key={entry.tx_hash}
              entry={entry}
              names={names}
              feeBps={feeBps}
              open={open === entry.tx_hash}
              onToggle={() => toggle(entry.tx_hash)}
              onDismiss={() => payments.dismiss(entry.tx_hash)}
            />
          ))}
          {rows.map((row) => {
            const key = `${row.tx_hash}-${row.log_index}`;
            return <SettledRow key={key} row={row} open={open === key} onToggle={() => toggle(key)} onPayAgain={onPayAgain} randomRefs={bitcorn !== null} names={names} />;
          })}
        </ul>
      )}
      {view.kind === "loaded" && empty && !failedRead && <p className="hint">No payments yet.</p>}
      <p className="quiet">
        {names
          ? "Only payments through BitCorn show here. Money you add or move out only shows in your balance."
          : <>This list shows payments made through BitCorn. USDC you buy, or that reaches your wallet another way, only
        shows in your balance.</>}
      </p>
    </section>
  );
}

/** The other side of a payment: by the member's name for them, or their address. */
function Who({ address, names }: { address: string; names: Names | null }) {
  const name = names?.of(address);
  return name ? <>{name}</> : <span className="ident">{shortAddress(address)}</span>;
}

/** After this long, a payment nobody has seen may be taken off the list by hand. */
const DISMISS_AFTER_MS = 60 * 60_000;

/** A payment that may have been sent. It is never called unpaid: it stays until the wallet or the chain settles it. */
function MaybeRow({ payment, names, otherWallet, here, onAsk, onDismiss }: { payment: AskedPayment; names: Names | null; /** Asked of a wallet that isn't the linked one any more. */ otherWallet: boolean; here: boolean; onAsk?: () => void; onDismiss: () => void }) {
  const old = Date.now() - payment.asked_at > DISMISS_AFTER_MS;
  return (
    <li data-maybe={payment.trade_ref}>
      <div>
        <div className="t">To <Who address={payment.recipient_address} names={names} /></div>
        <div className="s wait">
          <span>May have been sent</span>
          {here && onAsk && <button type="button" className="txt" onClick={onAsk}>Ask my wallet</button>}
          {old && <button type="button" className="txt" onClick={onDismiss}>Remove from list</button>}
        </div>
        <div className="s">
          {here
            ? "We're looking for it on the network. Don't pay it again until this says what became of it."
            : "It was asked for in another browser or on another device. Your wallet there can say what became of it. Don't pay it again before that."}
        </div>
        {otherWallet && <div className="s">From the wallet you had linked before <span className="ident">{shortAddress(payment.wallet_address)}</span></div>}
        {payment.note && <div className="s">Note: {payment.note}</div>}
      </div>
      <div><div className="a">{names && "$"}{formatUsdcGrouped(BigInt(payment.amount_units_raw))}</div></div>
    </li>
  );
}

/** How long a row that just failed is marked, for someone watching the page. */
const FLIP_PULSE_DURATION_MS = 2_000;

function PendingRow({
  entry,
  names,
  feeBps,
  open,
  onToggle,
  onDismiss,
}: {
  entry: PendingEntry;
  names: Names | null;
  feeBps: number | null;
  open: boolean;
  onToggle: () => void;
  onDismiss: () => void;
}) {
  const failed = entry.status === "failed";
  // Only a flip seen on this page is marked, not a row that had already failed.
  const wasFailed = useRef(failed);
  const [justFailed, setJustFailed] = useState(false);
  useEffect(() => {
    if (wasFailed.current || !failed) return;
    wasFailed.current = true;
    setJustFailed(true);
    const id = setTimeout(() => setJustFailed(false), FLIP_PULSE_DURATION_MS);
    return () => clearTimeout(id);
  }, [failed]);

  const units = BigInt(entry.amount_units_raw);
  return (
    <li className={justFailed ? "just-failed" : undefined}>
      <div>
        <div className="t">
          {failed ? "Not sent to " : names ? "Paid " : "Sent to "}
          <Who address={entry.recipient_address} names={names} />
        </div>
        <div className="s wait">
          <span className={failed ? "bad" : undefined}>{failed ? "Didn't go through" : "On its way"}</span>
          <DetailsButton open={open} onToggle={onToggle} />
          {(failed || open) && !entry.onNode && <button type="button" className="txt" onClick={onDismiss}>Remove from list</button>}
        </div>
      </div>
      <div>
        <div className="a">{failed ? "" : "−"}{names && "$"}{formatUsdcGrouped(units)}</div>
        <div className="s2">
          {failed
            ? "still in your wallet"
            : feeBps !== null && `they'll get ${names ? "$" : ""}${formatUsdcGrouped(units - (units * BigInt(feeBps)) / 10_000n)}`}
        </div>
      </div>
      {open && (
        <dl className="det">
          <Detail label="To"><span className="ident">{entry.recipient_address}</span></Detail>
          {failed && <Detail label="Why">{entry.revert_reason ?? "Transaction reverted on-chain."}</Detail>}
          <Detail label="You sent it">{new Date(entry.submitted_at).toLocaleString()}</Detail>
          <Detail label="Transaction">
            <ScanLink href={basescanTxUrl(DEFAULT_CHAIN.id, entry.tx_hash)}>{entry.tx_hash}</ScanLink>
          </Detail>
        </dl>
      )}
    </li>
  );
}

function SettledRow({
  row,
  open,
  onToggle,
  onPayAgain,
  randomRefs,
  names,
}: {
  row: SettlementRow;
  open: boolean;
  onToggle: () => void;
  onPayAgain?: (address: string) => void;
  /** Payments have a reference of their own here; before, it was made from the note. */
  randomRefs: boolean;
  names: Names | null;
}) {
  const money = (full: string, units: bigint) => (names ? dollars(units) : `${groupThousands(full)} USDC`);
  const sent = row.direction === "sent";
  const other = sent ? row.recipient_address : row.sender_address;
  const fee = BigInt(row.fee_units_raw);
  const exact = viewerDetailAmounts(row);
  return (
    <li>
      <div>
        <div className="t">
          {names
            ? sent ? <>Paid <Who address={other} names={names} /></> : <><Who address={other} names={names} /> paid you</>
            : <>{sent ? "Sent to " : "Received from "}<span className="ident">{shortAddress(other)}</span></>}
        </div>
        <div className="s">
          {sent && onPayAgain && (
            <button type="button" className="txt" onClick={() => onPayAgain(other)}>Pay again</button>
          )}
          <DetailsButton open={open} onToggle={onToggle} />
        </div>
      </div>
      <div>
        <div className="a">{sent ? "−" : "+"}{names && "$"}{groupThousands(viewerHeadlineAmount(row))}</div>
        <div className="s2">
          {sent ? `they got ${names ? "$" : ""}${formatUsdcGrouped(netUnits(row))}` : fee > 0n && `after a ${names ? "$" : ""}${formatUsdcGrouped(fee)} fee`}
        </div>
      </div>
      {open && (
        <dl className="det">
          <Detail label={sent ? "To" : "From"}><span className="ident">{other}</span></Detail>
          <Detail label={sent ? "Left your wallet" : "They sent"}>{money(exact.gross, BigInt(row.amount_units_raw))}</Detail>
          <Detail label="BitCorn's fee">{money(exact.fee, fee)}</Detail>
          <Detail label={sent ? "They received" : "You received"}>{money(exact.net, netUnits(row))}</Detail>
          {names && <Detail label="Name"><NameIt address={other} names={names} received={!sent} /></Detail>}
          {row.note && <Detail label="Your note">{row.note}</Detail>}
          <Detail label={randomRefs ? "Reference" : "Note's code"}><span className="ident">{row.trade_ref}</span></Detail>
          <Detail label="Transaction">
            <ScanLink href={basescanTxUrl(DEFAULT_CHAIN.id, row.tx_hash)}>{row.tx_hash}</ScanLink>
          </Detail>
          <Detail label="Block">
            <ScanLink href={basescanBlockUrl(DEFAULT_CHAIN.id, row.block_number)}>{row.block_number.toLocaleString()}</ScanLink>
          </Detail>
        </dl>
      )}
    </li>
  );
}

function DetailsButton({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <button type="button" className="txt" aria-expanded={open} onClick={onToggle}>
      {open ? "Hide details" : "Details"}
    </button>
  );
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return <div><dt>{label}</dt><dd>{children}</dd></div>;
}

function ScanLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a className="txt ident" href={href} target="_blank" rel="noopener noreferrer" title="See it on BaseScan">
      {children}&nbsp;↗
    </a>
  );
}
