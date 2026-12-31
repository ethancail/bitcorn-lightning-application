// PaymentsList: payments on their way or failed (from this browser), then the
// settled ones the node has indexed.
//
// A RECEIVED row shows the net the member was credited and a SENT row the gross
// they were debited: the recipient bears the fee (settlementAmounts.ts). Details
// has the exact figures, which add up.
//
// Each has the day of its block, and its details the time: from the node, or from the
// network for one the node has no time for (useBlockTimes.ts). While neither says, the line
// has no day. On the MetaMask page the details then say when the node SAW the payment, which
// can be days later, and call it that.
// With the BitCorn wallet money moved out and brought in stands among the payments
// (moves.ts), and the older ones can be had.
// "Pay again" only on payments the member SENT: anyone can send them a tiny
// payment from an address made to look like a seller's.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { shortAddress, withCapitals } from "../address";
import { feeOn } from "../amountTyped";
import type { AskedPayment, SettlementRow, SyncCursorResponse } from "../client";
import {
  basescanBlockUrl,
  basescanTxUrl,
  dollars,
  dollarsExact,
  feeInCents,
  feeInDollars,
  formatUsdcGrouped,
  groupThousands,
  inCents,
} from "../contract";
import type { PendingEntry } from "../pendingStore";
import { netUnits, viewerDetailAmounts, viewerHeadlineAmount } from "../settlementAmounts";
import type { Move } from "../moves";
import { byPlace } from "../payments";
import { elsewhere } from "../twoWallets";
import type { UnclearTry } from "../unclearTries";
import type { Search } from "../tradeRef";
import type { BitcornWallet } from "../useBitcornWallet";
import { dayAndTime, dayOf } from "../useBlockTimes";
import type { Names } from "../useNames";
import type { Payments } from "../usePayments";
import { DEFAULT_CHAIN } from "../wagmi";
import NameIt from "./NameIt";
import { RemoveIt, YourWalletOnScan } from "./TakeOff";
import { Icon } from "../../components/icons";

export default function PaymentsList({
  payments,
  cursor,
  feeBps,
  offline,
  onPayAgain,
  bitcorn = null,
  onAskWallet,
  linkedAddress = null,
  names = null,
  timeOf,
  onAskMove,
  maybeGone,
}: {
  payments: Payments;
  /** How far the node has read; null when it isn't known. */
  cursor: SyncCursorResponse | null;
  /** For what a payment on its way will deliver; null when not known. */
  feeBps: number | null;
  /** The page already says the node can't be reached. */
  offline: boolean;
  /** Absent when this member cannot send. */
  onPayAgain?: (address: string, name: string | null) => void;
  /** null on a node that doesn't offer the BitCorn wallet. */
  bitcorn?: BitcornWallet | null;
  /** Ask the BitCorn wallet what became of a payment. */
  onAskWallet?: (payment: AskedPayment) => void;
  /** The linked wallet, in small letters. */
  linkedAddress?: string | null;
  /** The member's names for addresses, with the BitCorn wallet. The amounts are then in dollars. */
  names?: Names | null;
  /** When a block was made, or undefined. */
  timeOf: (block: number) => number | undefined;
  /** Ask the BitCorn wallet what became of money moved out or brought in. */
  onAskMove?: (move: Move) => void;
  /** One that MetaMask was asked for and that may have gone (unclearTries.ts). Without this line the list would pass over it. */
  maybeGone?: UnclearTry;
}) {
  const { view, rows, pending } = payments;
  const maybe = bitcorn?.maybe ?? [];
  const [open, setOpen] = useState<string | null>(null);
  const toggle = (key: string) => setOpen((was) => (was === key ? null : key));
  const failedRead = view.kind === "error" || (view.kind === "loaded" && view.error !== undefined);
  const [gettingOlder, setGettingOlder] = useState(false);
  const [noOlder, setNoOlder] = useState(false);
  const { older } = payments;
  // Also on MetaMask's page: linking another wallet doesn't settle what the BitCorn one was asked for.
  const movesInDoubt = bitcorn?.movesInDoubt ?? [];
  // While there are older payments that aren't here, a move from before the oldest one would stand in the wrong place.
  const oldest = older ? rows.at(-1)?.block_number ?? 0 : 0;
  const moved = names && bitcorn ? bitcorn.moves.filter((m) => m.state === "sent" && m.wallet === linkedAddress && (m.block ?? Infinity) >= oldest) : [];
  // A list with nothing in it is only empty once the node has read all of the past. Until then nobody knows (StaleBanner.tsx).
  const pastIsRead = cursor !== null && cursor.staleness_label !== "never_synced";
  const empty = rows.length + pending.length + maybe.length + movesInDoubt.length + moved.length + (bitcorn?.went.length ?? 0) === 0;
  // What went from another wallet of this member's isn't in this one's list, and is no money of this one's. It is told of, or a bill looks unpaid.
  const others = bitcorn ? elsewhere({ asked: [], went: bitcorn.went, moves: [] }, linkedAddress ?? "") : [];
  const triedUnits = maybeGone && BigInt(maybeGone.units);

  const pendingRow = (entry: PendingEntry) => (
    <PendingRow
      key={entry.tx_hash}
      entry={entry}
      names={names}
      feeBps={feeBps}
      open={open === entry.tx_hash}
      onToggle={() => toggle(entry.tx_hash)}
      onDismiss={() => payments.dismiss(entry.tx_hash)}
    />
  );
  const settledRow = (row: SettlementRow) => {
    const key = `${row.tx_hash}-${row.log_index}`;
    return <SettledRow key={key} row={row} open={open === key} onToggle={() => toggle(key)} onPayAgain={onPayAgain} names={names} at={timeOf(row.block_number)} />;
  };
  /** By their place on the network, the newest first (payments.ts). */
  const inOrder = (): ReactNode[] => byPlace([
    ...rows.map((r) => ({ block: r.block_number, at: timeOf(r.block_number), row: settledRow(r) })),
    ...moved.map((m) => ({ block: m.block ?? null, at: m.sentAt ?? m.at, row: <MoveRow key={m.id} move={m} names={names} open={open === m.id} onToggle={() => toggle(m.id)} /> })),
  ], older !== null).map((x) => x.row);

  return (
    <section>
      <div className="pay-h"><h2>Payments</h2></div>
      {view.kind === "loading" && empty && <p className="hint" role="status">Getting your payments…</p>}
      {failedRead && !offline && (
        <div className="mark warn" role="status">
          <i aria-hidden><Icon name="warn" /></i>
          <span>
            {view.kind === "error" ? "Couldn't load your payments." : "Couldn't refresh your payments. These are from the last time it worked."}{" "}
            <button type="button" className="txt" onClick={payments.refresh}>Try again</button>
          </span>
        </div>
      )}
      {maybeGone && triedUnits !== undefined && (
        <div className="mark warn" role="status" data-maybe-gone>
          <i aria-hidden><Icon name="warn" /></i>
          <span>
            {names
              ? <>You tried to send {dollars(triedUnits)} to <Who address={maybeGone.recipient} names={names} /> with MetaMask, and it may have gone. It won't show here. Look in MetaMask before you pay it again.</>
              : <>A try to send {formatUsdcGrouped(triedUnits)} USDC to <Who address={maybeGone.recipient} names={null} /> may have gone. If it did, it should show here after a few minutes.</>}
          </span>
        </div>
      )}
      {!empty && (
        <ul className="pays">
          {maybe.map((p) => (
            <MaybeRow key={p.trade_ref} payment={p} names={names} otherWallet={p.wallet_address !== linkedAddress} here={bitcorn!.askedHere(p.trade_ref)} forgotten={bitcorn!.forgotten(p.trade_ref)} search={bitcorn!.searchOf(p.trade_ref)} onAsk={onAskWallet && (() => onAskWallet(p))} onDismiss={() => bitcorn!.dismiss(p.trade_ref)} />
          ))}
          {movesInDoubt.map((m) => (
            <MaybeMove key={m.id} move={m} names={names} otherWallet={m.wallet !== linkedAddress} onAsk={onAskMove && (() => onAskMove(m))} onDismiss={() => bitcorn!.dismissMove(m.id)} />
          ))}
          {pending.map(pendingRow)}
          {names ? inOrder() : rows.map(settledRow)}
          {others.map((p) => (
            <li key={p.key} data-elsewhere={p.key}>
              <div>
                <div className="t">{names && p.state === "went" ? "Paid" : "Sent to"} <Who address={p.recipient} names={names} /></div>
                <div className="s">
                  {p.at !== null && <span>{dayOf(p.at)}</span>}
                  {p.state === "sent" && <span>Not confirmed yet</span>}
                  <span>{p.by === "other" && names ? "With MetaMask" : `From the ${p.by === "bitcorn" ? "BitCorn " : ""}wallet you had linked before`} <span className="ident">{shortAddress(names ? withCapitals(p.wallet!) : p.wallet!)}</span></span>
                  {p.txHash && <ScanLink href={basescanTxUrl(DEFAULT_CHAIN.id, p.txHash)}>BaseScan</ScanLink>}
                </div>
                {p.note && <div className="s">Note: {p.note}</div>}
              </div>
              <div><div className="a">{names ? dollars(p.units) : formatUsdcGrouped(p.units)}</div></div>
            </li>
          ))}
        </ul>
      )}
      {names && older && (
        <div className="acts">
          <button
            type="button" className="btn btn-outline" disabled={gettingOlder || offline}
            onClick={() => { setGettingOlder(true); setNoOlder(false); void older().catch(() => setNoOlder(true)).finally(() => setGettingOlder(false)); }}
          >
            {gettingOlder ? "Getting them…" : "Show older payments"}
          </button>
          {noOlder && <span className="hint" role="alert">Your node didn't answer. Try again.</span>}
        </div>
      )}
      {bitcorn && !bitcorn.others.read && bitcorn.others.fails > 0 && !offline && <p className="hint" role="status">We can't check right now what your other wallets have paid.</p>}
      {view.kind === "loaded" && empty && !maybeGone && pastIsRead && !failedRead && bitcorn?.others.read !== false && <p className="hint">No payments yet. A new one can take a few minutes to show.</p>}
      <p className="quiet">
        {names
          ? "Money you buy, or that somebody sends straight to your address, only shows in your balance. So does money you moved in another browser."
          : <>This list shows payments made through BitCorn. USDC you buy, or that reaches your wallet another way, only
        shows in your balance.</>}
      </p>
    </section>
  );
}

/** The other side of a payment: by the member's name for them, or their address. */
function Who({ address, names }: { address: string; names: Names | null }) {
  const name = names?.of(address);
  return name ? <>{name}</> : <span className="ident">{shortAddress(names ? withCapitals(address) : address)}</span>;
}
/** The same in words, for a screen reader. */
const whoIn = (address: string, names: Names | null): string => names?.of(address) ?? shortAddress(address);

/** After this long, a payment nobody has seen may be taken off the list by hand. */
const DISMISS_AFTER_MS = 60 * 60_000;

/** Our node does the looking: it reads the network block by block (tradeRef.ts). When it has read far enough, or nobody can say how far it is, that is said: the row would otherwise promise an answer that never comes. */
const SEARCH: Record<Search, string> = {
  looking: "We're looking for it on the network.",
  over: "We looked for it on the network and didn't find it. That doesn't prove it wasn't sent.",
  "can't": "We can't look for it on the network right now.",
};

/** A payment that may have been sent. It is never called unpaid: it stays until the wallet or the chain settles it. */
function MaybeRow({ payment, names, otherWallet, here, forgotten, search, onAsk, onDismiss }: { payment: AskedPayment; names: Names | null; /** Asked of a wallet that isn't the linked one any more. */ otherWallet: boolean; here: boolean; /** Its wallet doesn't remember it. */ forgotten: boolean; search: Search; onAsk?: () => void; onDismiss: () => void }) {
  const old = Date.now() - payment.asked_at > DISMISS_AFTER_MS;
  return (
    <li data-maybe={payment.trade_ref}>
      <div>
        <div className="t">To <Who address={payment.recipient_address} names={names} /></div>
        <div className="s wait">
          <span>May have been sent</span>
          {here && !forgotten && onAsk && <button type="button" className="txt" onClick={onAsk}>Check in my wallet</button>}
        </div>
        <div className="s">
          {SEARCH[search]}{" "}
          {forgotten
            ? "Your wallet doesn't remember it. Ask them if it came before you pay it again."
            : here
            ? "Check in your wallet before you pay it again."
            : "It was asked for in another browser or on another device. Check in your wallet there before you pay it again."}
        </div>
        {(search !== "looking" || forgotten) && <div className="s"><YourWalletOnScan wallet={payment.wallet_address} /></div>}
        {(old || forgotten) && <RemoveIt onRemove={onDismiss} />}
        {otherWallet && <div className="s">From the wallet you had linked before <span className="ident">{shortAddress(payment.wallet_address)}</span></div>}
        {payment.note && <div className="s">Note: {payment.note}</div>}
      </div>
      <div><div className="a">{names ? dollars(BigInt(payment.amount_units_raw)) : formatUsdcGrouped(BigInt(payment.amount_units_raw))}</div></div>
    </li>
  );
}

/** Money moved out, or brought in, that nobody has said the end of. Only its own request settles it, however many like it follow. */
function MaybeMove({ move, names, otherWallet, onAsk, onDismiss }: { move: Move; names: Names | null; otherWallet: boolean; onAsk?: () => void; onDismiss: () => void }) {
  const old = Date.now() - move.at > DISMISS_AFTER_MS;
  return (
    <li data-maybe={move.id}>
      <div>
        <div className="t">{move.to ? <>To {move.name ?? <Who address={move.to} names={names} />}</> : "From MetaMask"}</div>
        <div className="s wait">
          <span>{move.to ? "May have gone" : "May have come over"}</span>
          {onAsk && !move.forgotten && <button type="button" className="txt" onClick={onAsk}>Check in my wallet</button>}
        </div>
        <div className="s">
          {dayAndTime(move.at)}.{" "}
          {move.forgotten
            ? `Your wallet doesn't remember it. Look ${move.to ? "in the account it was for before you move it" : "at what is left in MetaMask before you bring it over"} again.`
            : `Check in your wallet before you ${move.to ? "move it" : "bring it over"} again.`}
        </div>
        {move.forgotten && <div className="s"><YourWalletOnScan wallet={move.wallet} /></div>}
        {(old || move.forgotten) && <RemoveIt onRemove={onDismiss} />}
        {otherWallet && <div className="s">From the wallet you had linked before <span className="ident">{shortAddress(withCapitals(move.wallet))}</span></div>}
      </div>
      <div>{move.units !== null && <div className="a">{dollars(BigInt(move.units))}</div>}</div>
    </li>
  );
}

/** Money moved out, or brought in. */
function MoveRow({ move, names, open, onToggle }: { move: Move; names: Names | null; open: boolean; onToggle: () => void }) {
  const units = move.units === null ? null : BigInt(move.units);
  const where = move.to ? move.name ?? whoIn(move.to, names) : "MetaMask";
  const at = move.sentAt ?? move.at;
  return (
    <li data-move={move.id}>
      <div>
        <div className="t">{move.to ? <>Moved to {move.name ?? <Who address={move.to} names={names} />}</> : "Brought in from MetaMask"}</div>
        <div className="s">
          <span>{dayOf(at)}</span>
          <DetailsButton open={open} onToggle={onToggle} of={`the ${units === null ? "money" : dollars(units)} ${move.to ? "to" : "from"} ${where}`} />
        </div>
      </div>
      <div>{units !== null && <div className="a">{move.to ? "−" : "+"}{dollars(units)}</div>}</div>
      {open && (
        <dl className="det">
          <Detail label="When">{dayAndTime(at)}</Detail>
          {move.to && <Detail label="To"><span className="ident">{withCapitals(move.to)}</span></Detail>}
          {units !== null && <Detail label={move.to ? "Left your wallet" : "Came in"}>{dollarsExact(units)}</Detail>}
          <Detail label="BitCorn's fee">None</Detail>
          {move.txHash && (
            <Detail label="Transaction">
              <ScanLink href={basescanTxUrl(DEFAULT_CHAIN.id, move.txHash)}>{move.txHash}</ScanLink>
            </Detail>
          )}
        </dl>
      )}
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
  // The BitCorn wallet says that a payment went only once the network has confirmed it. So it is paid, whatever the node has seen by now.
  // By this browser's own wallet, that is. One that the node was only told of isn't paid before the node has read it.
  const paid = names !== null && entry.onNode === true && !entry.told && !failed;
  return (
    <li className={justFailed ? "just-failed" : undefined}>
      <div>
        <div className="t">
          {failed ? "Not sent to " : names && !entry.told ? "Paid " : "Sent to "}
          <Who address={entry.recipient_address} names={names} />
        </div>
        <div className={paid ? "s" : "s wait"}>
          <span className={failed ? "bad" : undefined}>{failed ? "Didn't go through" : paid ? dayOf(entry.submitted_at) : names && entry.onNode ? "Not confirmed yet" : names ? "Sent with MetaMask" : "On its way"}</span>
          <DetailsButton open={open} onToggle={onToggle} of={names ? `the ${dollars(units)} to ${whoIn(entry.recipient_address, names)}` : undefined} />
          {(failed || open) && !entry.onNode && <button type="button" className="txt" onClick={onDismiss}>Remove from list</button>}
        </div>
      </div>
      <div>
        <div className="a">{failed ? "" : "−"}{names ? dollars(units) : formatUsdcGrouped(units)}</div>
        <div className="s2">
          {failed
            ? "still in your wallet"
            : !paid && feeBps !== null && (names ? `they will get ${dollars(units - feeOn(units, feeBps))}` : `they'll get ${inCents(units - feeOn(units, feeBps))}`)}
        </div>
      </div>
      {open && (
        <dl className="det">
          <Detail label="To"><span className="ident">{names ? withCapitals(entry.recipient_address) : entry.recipient_address}</span></Detail>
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
  names,
  at,
}: {
  row: SettlementRow;
  open: boolean;
  onToggle: () => void;
  onPayAgain?: (address: string, name: string | null) => void;
  names: Names | null;
  /** When its block was made. undefined: not known. */
  at?: number;
}) {
  const money = (full: string, units: bigint) => (names ? dollarsExact(units) : `${groupThousands(full)} USDC`);
  const sent = row.direction === "sent";
  const missing = !!row.missing_since;
  const other = sent ? row.recipient_address : row.sender_address;
  const fee = BigInt(row.fee_units_raw);
  const exact = viewerDetailAmounts(row);
  const of = names ? `the ${dollars(sent ? BigInt(row.amount_units_raw) : netUnits(row))} ${sent ? "to" : "from"} ${whoIn(other, names)}` : undefined;
  return (
    <li>
      <div>
        <div className="t">
          {missing
            ? <>{sent ? "To " : "From "}<Who address={other} names={names} /></>
            : names
            ? sent ? <>Paid <Who address={other} names={names} /></> : <><Who address={other} names={names} /> paid you</>
            : <>{sent ? "Sent to " : "Received from "}<span className="ident">{shortAddress(other)}</span></>}
        </div>
        <div className="s">
          {at !== undefined && <span>{dayOf(at)}</span>}
          {sent && onPayAgain && (
            <button type="button" className="txt" aria-label={names ? `Pay ${whoIn(other, names)} again` : undefined} onClick={() => onPayAgain(other, names?.of(other) ?? null)}>Pay again</button>
          )}
          <DetailsButton open={open} onToggle={onToggle} of={of} />
        </div>
        {missing && <div className="s wait">The network no longer has this payment. Check your balance.</div>}
      </div>
      <div>
        <div className="a">{missing ? "" : sent ? "−" : "+"}{names && "$"}{groupThousands(viewerHeadlineAmount(row))}</div>
        <div className="s2">
          {missing
            ? null
            : names
            ? sent ? `they got ${dollars(netUnits(row))}` : fee > 0n && `after a ${feeInDollars(fee)} fee`
            : sent ? `they got ${inCents(netUnits(row))}` : fee > 0n && `after a ${feeInCents(fee)} fee`}
        </div>
      </div>
      {open && (
        <dl className="det">
          {at !== undefined ? <Detail label="When">{dayAndTime(at)}</Detail> : !names && <Detail label="Your node saw it">{dayAndTime(row.discovered_at)}</Detail>}
          <Detail label={sent ? "To" : "From"}><span className="ident">{names ? withCapitals(other) : other}</span></Detail>
          {!missing && (
            <>
              <Detail label={sent ? "Left your wallet" : "They sent"}>{money(exact.gross, BigInt(row.amount_units_raw))}</Detail>
              <Detail label="BitCorn's fee">{money(exact.fee, fee)}</Detail>
              <Detail label={sent ? "They received" : "You received"}>{money(exact.net, netUnits(row))}</Detail>
            </>
          )}
          {names && <Detail label="Name"><NameIt address={other} names={names} received={!sent} /></Detail>}
          {row.note && <Detail label="Your note">{row.note}</Detail>}
          <Detail label="Reference"><span className="ident">{row.trade_ref}</span></Detail>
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

function DetailsButton({ open, onToggle, of }: { open: boolean; onToggle: () => void; /** Of which payment, for a screen reader: a list is full of these. */ of?: string }) {
  return (
    <button type="button" className="txt" aria-expanded={open} aria-label={of && `${open ? "Hide details" : "Details"} of ${of}`} onClick={onToggle}>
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
