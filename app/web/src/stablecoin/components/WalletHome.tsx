// The Stablecoin page for a member with the BitCorn wallet, or with none on a node
// that offers it: their money, three buttons, their payments, and everything else
// under Manage. A member linked with MetaMask keeps pages/Stablecoin.tsx's page.

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { SubscriptionStatus } from "../../api/client";
import type { Address } from "viem";
import { withCapitals } from "../address";
import type { AskedPayment, BalanceResponse, ContractStateResponse, SyncCursorResponse, WalletStatusResponse } from "../client";
import { dollars, formatFeeRatePct } from "../contract";
import type { Move } from "../moves";
import { paidPeople } from "../payments";
import type { BitcornWallet } from "../useBitcornWallet";
import { askAgain, moveAgain } from "../useBitcornWallet";
import { useBlockTimes } from "../useBlockTimes";
import { useMoney, type Went } from "../useMoney";
import { useNames } from "../useNames";
import { elsewhere, heldElsewhere, paidBefore, AGAIN_MS } from "../twoWallets";
import { tryToLookFor } from "../unclearTries";
import { useUnclearTries } from "../useUnclearTries";
import type { Payments } from "../usePayments";
import { isMove, type Trip } from "../walletTrips";
import BitcornWalletStep from "./BitcornWalletStep";
import BuyOnBase from "./BuyOnBase";
import GetPaid from "./GetPaid";
import MoneyForm, { type Who } from "./MoneyForm";
import PaymentsList from "./PaymentsList";
import WalletLines from "./WalletLines";
import WalletTripPanel, { type Doubt } from "./WalletTripPanel";

type Task = { kind: "pay"; to: Who | null } | { kind: "out" } | { kind: "add" } | { kind: "getpaid" };

/** The node reads the balance once a minute while this page is open. Only one older than this is worth a word. */
const OLD_S = 180;

/** Of the settled payments, so many can be newer than the balance on screen. */
const NEWEST = 20;
/** The member has just taken their wallet off this page. Kept, so that they still find it after a while. */
const UNLINKED = "bitcorn:stablecoin:unlinked";
/** One that MetaMask may have sent is told of for a day, and after that only to whoever pays the same address again. */
const A_DAY = 86_400_000;
/** MetaMask isn't in a phone's browser. Before anyone taps for nothing. */
const noMetaMaskHere = () => matchMedia("(hover: none) and (pointer: coarse)").matches && !(window as { ethereum?: unknown }).ethereum;

/** What it says is certain, so another task may take its place. One that may have gone stays until the member closes it. */
const isSettled = ({ ask, state }: Trip): boolean => state === "sent" || state === "linked" || state === "opened" || state === "cancelled" || state === "failed" || (state === "closed" && (ask.type === "pay" || ask.type === "send"));

export default function WalletHome({ notices, bitcorn, wallet, balance, balanceNote, contractState, cursor, memberPubkey, subscriptionStatus, payments, member, offline, onChanged }: {
  /** What the page has to say first: the node is off, the membership has lapsed. */
  notices: ReactNode;
  bitcorn: BitcornWallet;
  wallet: WalletStatusResponse;
  balance: BalanceResponse | null;
  balanceNote: string;
  contractState: ContractStateResponse | null;
  cursor: SyncCursorResponse | null;
  memberPubkey: string | null;
  subscriptionStatus: SubscriptionStatus | null;
  payments: Payments;
  /** Whether BitCorn pays for this member. */
  member: boolean;
  offline: boolean;
  onChanged: () => void;
}) {
  const names = useNames(true);
  const [task, setTask] = useState<Task | null>(null);
  const address = bitcorn.linked ? wallet.wallet_address! : null;
  const { trip } = bitcorn;
  const timeOf = useBlockTimes(address === null ? [] : payments.rows.map((r) => r.block_number));

  // What has gone, and what came in: from the node's list, settled ones too (another browser may have paid since this page read the balance), from
  // what this browser moved, and the one the wallet has just told of. So the figure never says other than the list under it.
  const went: Went[] = [
    ...(address === null ? [] : payments.rows.slice(0, NEWEST)).map((r) => ({ key: `${r.tx_hash}-${r.log_index}`, txHash: null, units: BigInt(r.amount_units_raw), into: r.direction === "received", block: r.block_number, onNode: true })),
    // Only this wallet's: the node keeps those. One without its mark is MetaMask's, from before this wallet was linked, and that money was never here.
    ...payments.pending.filter((p) => p.status === "submitted" && p.onNode).map((p) => ({ key: p.tx_hash, txHash: p.tx_hash, units: BigInt(p.amount_units_raw), into: false })),
    ...bitcorn.moves.filter((m) => m.state === "sent" && m.wallet === address).map((m) => ({ key: m.id, txHash: m.txHash ?? null, units: m.units === null ? null : BigInt(m.units), into: m.kind === "collect", heard: m.sentAt ?? m.at, block: m.block ?? null })),
  ];
  const told = trip?.state === "sent" && trip.ask.type === "pay" && trip.txHash ? trip : null;
  if (told && !went.some((w) => w.key === told.txHash) && !payments.rows.some((r) => r.tx_hash === told.txHash)) {
    went.push({ key: told.txHash!, txHash: told.txHash!, units: BigInt((told.ask as { amount: string }).amount), into: false });
  }
  const { money, checking, fromNetwork, read } = useMoney({
    address: address as Address | null, balance, went,
    wake: `${task?.kind} ${trip?.state} ${trip?.txHash}`,
    onSeen: (key, block, units) => { if (bitcorn.moves.some((m) => m.id === key)) bitcorn.sawMove(key, block, units); },
  });
  const units = money?.units ?? null;

  const [unlinked, setUnlinked] = useState(() => localStorage.getItem(UNLINKED) !== null);
  useEffect(() => {
    if (address === null) return;
    localStorage.removeItem(UNLINKED);
    setUnlinked(false);
  }, [address]);
  const feePct = contractState && formatFeeRatePct(contractState.current_fee_bps);
  const canPay = member && memberPubkey !== null;
  // A lapse closes whatever was open but the way out: that needs no membership.
  const open = address === null || memberPubkey === null || (!canPay && task?.kind !== "out") ? null : task;

  // The form goes by the last days' payments (`paidBefore`), and the node gives the newest 50: a busy elevator can have more in that time, those that came in among them.
  const oldest = payments.rows.at(-1);
  const oldestAt = oldest && timeOf(oldest.block_number);
  const needsOlder = open?.kind === "pay" && payments.older !== null && oldestAt !== undefined && Date.now() - oldestAt < AGAIN_MS;
  const { older } = payments;
  useEffect(() => {
    if (needsOlder) void older?.().catch(() => {});
    // Once for each page that came, and not whenever the list is read again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsOlder, payments.rows.length]);

  const rootRef = useRef<HTMLDivElement>(null);
  const kind = open?.kind ?? null;
  const last = useRef(kind);
  useEffect(() => {
    if (last.current === kind) return;
    last.current = kind;
    const title = rootRef.current?.querySelector<HTMLElement>("[data-task-title]");
    (title ?? rootRef.current?.querySelector<HTMLElement>("h1"))?.focus();
  }, [kind]);

  const go = (next: Task) => {
    if (trip && isSettled(trip)) bitcorn.clearTrip();
    setTask(next);
    scrollTo(0, 0);
  };
  const close = () => setTask(null);
  // Asked again it is the same payment, to whom it was then: by the name it was picked by, or by none. What the node calls that address now is no word
  // of the member's: any device on the farm's network can have put it there since.
  const askPayment = (p: AskedPayment) => { const name = bitcorn.pickedAs(p.trade_ref); bitcorn.start({ ...askAgain(p), ...(name ? { name } : {}) }); };
  const askMove = (m: Move) => { bitcorn.start(moveAgain(m)); };
  // What MetaMask was asked for before this wallet was linked, and that may have gone. This wallet can't tell what became of it.
  const tries = useUnclearTries(memberPubkey);
  const inTrip = trip && (isMove(trip.ask) ? trip.ask.id : trip.ask.type === "pay" ? trip.ask.tradeRef : null);
  // The payment on the panel, when another wallet has paid that same bill: known, and not in doubt.
  const paidByAnother = trip?.ask.type === "pay" && address !== null
    ? heldElsewhere(elsewhere({ asked: [], went: bitcorn.went, moves: [], pending: payments.pending }, address), { recipient: trip.ask.recipient, units: BigInt(trip.ask.amount) }, new Set())?.on[0] : undefined;
  // And when this very wallet has: what its window has just told them, the page says too.
  const paidAlready = trip && (trip.ask.type === "pay" || trip.ask.type === "send") && address !== null
    ? paidBefore({ rows: payments.rows, pending: payments.pending, moves: bitcorn.moves, timeOf }, { recipient: trip.ask.recipient, units: BigInt(trip.ask.amount) }, address).filter((p) => p.key !== inTrip) : [];
  const doubts: Doubt[] = [
    ...bitcorn.inDoubt.map((p) => ({ at: p.asked_at, key: p.trade_ref as string, address: p.recipient_address as string | null, units: p.amount_units_raw as string | null, what: `${dollars(BigInt(p.amount_units_raw))} to ${bitcorn.pickedAs(p.trade_ref) ?? names.of(p.recipient_address) ?? "the same address"}`, check: bitcorn.askedHere(p.trade_ref) && !bitcorn.forgotten(p.trade_ref) ? () => askPayment(p) : undefined })),
    ...bitcorn.movesInDoubt.map((m) => ({ at: m.at, key: m.id, address: m.to, units: m.units, what: m.to ? `${dollars(BigInt(m.units ?? "0"))} to ${m.name ?? names.of(m.to) ?? "that address"}` : "money from MetaMask", check: m.forgotten ? undefined : () => askMove(m) })),
    ...tries.filter((t) => !t.put_away_at && (Date.now() - t.asked_at < A_DAY || (trip?.ask.type === "pay" && t.recipient === trip.ask.recipient.toLowerCase()))).map((t) => ({ at: t.asked_at, key: t.id, address: t.recipient, units: t.units, what: `${dollars(BigInt(t.units))} to ${names.of(t.recipient) ?? "the same address"} with MetaMask`, metaMask: true as const })),
  ].filter((d) => d.key !== inTrip).sort((a, b) => b.at - a.at);
  const empty = units === 0n;
  const list = (address !== null || bitcorn.maybe.length + bitcorn.movesInDoubt.length + bitcorn.went.length > 0) && (
    <PaymentsList
      payments={payments} cursor={cursor} feeBps={contractState?.current_fee_bps ?? null} offline={offline} names={names}
      onPayAgain={canPay && address !== null && !offline ? (to, name) => go({ kind: "pay", to: { address: to, name: names.loaded ? name : undefined } }) : undefined}
      bitcorn={bitcorn} onAskWallet={offline ? undefined : askPayment} onAskMove={offline ? undefined : askMove} linkedAddress={address} timeOf={timeOf} maybeGone={tryToLookFor(tries, null)}
    />
  );

  return (
    <div className="page stablecoin-page sc simple" ref={rootRef}>
      <header><h1 tabIndex={-1}>{address === null ? "Get your wallet" : "Your wallet"}</h1></header>
      {notices}
      {trip && open === null && <WalletTripPanel wallet={bitcorn} trip={trip} linkedAddress={address} names={names} paidByAnother={paidByAnother} paidAlready={paidAlready} doubts={offline ? doubts.map((d) => ({ ...d, check: undefined })) : doubts} />}

      {address === null && (
        <section className="panel ops">
          <div className="panel-body">
            <BitcornWalletStep wallet={bitcorn} member={member} disabled={offline} feePct={feePct} unlinked={unlinked} onLinked={onChanged} />
            <p className="quiet">Your dollars are held as USDC, a digital dollar. This is optional: Lightning payments and your membership work without it.</p>
          </div>
        </section>
      )}

      {address !== null && open === null && (
        <section className="home" aria-label="Your money">
          <div className="hl hl-1">
            <div className="hl-label">Your money</div>
            <div className="hl-value"><span className="hl-num">{units !== null ? dollars(units) : "—"}</span></div>
            {units === null
              ? <div className="hl-sub">{checking ? "Checking your balance…" : balanceNote}</div>
              : money!.missing
              ? <div className="hl-sub">Money that just came in isn't in this figure yet.</div>
              : !fromNetwork && balance && balance.staleness_seconds > OLD_S && <div className="hl-sub">{balanceNote}</div>}
            <div className="hl-sub">Held as USDC, a digital dollar.</div>
          </div>
          <div className="does">
            {canPay && empty && <button type="button" className="btn btn-primary btn-lg" onClick={() => go({ kind: "add" })} disabled={offline}>Add money</button>}
            {canPay && <button type="button" className={empty ? "btn btn-outline btn-lg" : "btn btn-primary btn-lg"} onClick={() => go({ kind: "pay", to: null })} disabled={offline}>Pay</button>}
            {canPay && <button type="button" className="btn btn-outline btn-lg" onClick={() => go({ kind: "getpaid" })}>Get paid</button>}
            <button type="button" className="btn btn-outline btn-lg two-lines" onClick={() => go({ kind: "out" })} disabled={offline || memberPubkey === null}>
              <span>Move money out</span><small>To your Coinbase account or another wallet</small>
            </button>
            {canPay && !empty && <button type="button" className="txt add" onClick={() => go({ kind: "add" })} disabled={offline}>Add money</button>}
          </div>
        </section>
      )}

      {address !== null && open !== null && (
        <section className="panel ops">
          <div className="panel-body">
            {(open.kind === "pay" || open.kind === "out") && (
              <MoneyForm
                key={open.kind} out={open.kind === "out"} to={open.kind === "pay" ? open.to : null}
                contractState={contractState} cursor={cursor} memberPubkey={memberPubkey!} walletAddress={address} subscriptionStatus={subscriptionStatus}
                balanceUnits={units} readBalance={async () => (await read())?.units ?? null} timeOf={timeOf}
                movesInDoubt={bitcorn.movesInDoubt.map((m) => ({ address: m.to, units: m.units }))} people={paidPeople(payments.rows)} rows={payments.view.kind === "error" ? null : payments.rows} pending={payments.pending} names={names} disabled={offline} bitcorn={bitcorn}
                onClose={close} onAddMoney={() => go({ kind: "add" })}
              />
            )}
            {open.kind === "add" && (
              <>
                <BuyOnBase walletAddress={address} disabled={offline} startNow walletUrl={bitcorn.url} title="Add money" capitals onClose={close} />
                <div className="f">
                  <div className="lab">Already have USDC?</div>
                  {noMetaMaskHere()
                    ? <div>If it's in MetaMask, open this page on the computer where you use MetaMask, and bring it over from there.</div>
                    : <div><button type="button" className="txt" disabled={offline} onClick={() => { if (bitcorn.start({ type: "collect", address: address as `0x${string}` })) close(); }}>Bring it over from MetaMask</button></div>}
                  <div><button type="button" className="txt" onClick={() => go({ kind: "getpaid" })}>Send it here from somewhere else</button></div>
                </div>
              </>
            )}
            {open.kind === "getpaid" && <GetPaid walletAddress={withCapitals(address)} feeBps={contractState?.current_fee_bps ?? null} testNetwork={wallet.test_network} onClose={close} />}
          </div>
        </section>
      )}

      {open === null && list}
      {address !== null && open === null && (
        <WalletLines wallet={wallet} contractState={contractState} title="Your wallet" bitcorn={bitcorn} member={member} names={names} money={units === null ? null : dollars(units)} onUnlinked={() => localStorage.setItem(UNLINKED, "1")} onChanged={onChanged} />
      )}
    </div>
  );
}
