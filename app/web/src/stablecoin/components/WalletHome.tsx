// The Stablecoin page for a member with the BitCorn wallet, or with none on a node
// that offers it: their money, three buttons, their payments, and everything else
// under Manage. A member linked with MetaMask keeps pages/Stablecoin.tsx's page.

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { SubscriptionStatus } from "../../api/client";
import type { AskedPayment, BalanceResponse, ContractStateResponse, SyncCursorResponse, WalletStatusResponse } from "../client";
import { dollars, formatFeeRatePct, groupThousands } from "../contract";
import { onItsWayUnits, paidPeople } from "../payments";
import type { BitcornWallet } from "../useBitcornWallet";
import { askAgain } from "../useBitcornWallet";
import { useNames } from "../useNames";
import type { Payments } from "../usePayments";
import type { Trip } from "../walletTrips";
import BitcornWalletStep from "./BitcornWalletStep";
import BuyOnBase from "./BuyOnBase";
import GetPaid from "./GetPaid";
import MoneyForm from "./MoneyForm";
import PaymentsList from "./PaymentsList";
import WalletLines from "./WalletLines";
import WalletTripPanel from "./WalletTripPanel";

type Task = { kind: "pay"; to: string | null } | { kind: "out" } | { kind: "add" } | { kind: "getpaid" };

/** The node reads the balance once a minute. Only one older than this is worth a word. */
const OLD_S = 180;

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
  const units = balance ? BigInt(balance.balance_units_raw) : null;
  const feePct = contractState && formatFeeRatePct(contractState.current_fee_bps);
  const canPay = member && memberPubkey !== null;
  // A lapse closes whatever was open but the way out: that needs no membership.
  const open = address === null || memberPubkey === null || (!canPay && task?.kind !== "out") ? null : task;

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
  const onAsk = offline ? undefined : (p: AskedPayment) => { const name = names.of(p.recipient_address); bitcorn.start({ ...askAgain(p), ...(name ? { name } : {}) }); };
  const empty = units === 0n;
  const list = (address !== null || bitcorn.maybe.length > 0) && (
    <PaymentsList
      payments={payments} feeBps={contractState?.current_fee_bps ?? null} offline={offline} names={names}
      onPayAgain={canPay && address !== null && !offline ? (to) => go({ kind: "pay", to }) : undefined}
      bitcorn={bitcorn} onAskWallet={onAsk} linkedAddress={address}
    />
  );

  return (
    <div className="page stablecoin-page sc simple" ref={rootRef}>
      <header><h1 tabIndex={-1}>{address === null ? "Get your wallet" : "Your wallet"}</h1></header>
      {notices}
      {trip && open === null && <WalletTripPanel wallet={bitcorn} trip={trip} contractState={contractState} linkedAddress={address} names={names} />}

      {address === null && (
        <section className="panel ops">
          <div className="panel-body">
            <BitcornWalletStep wallet={bitcorn} member={member} disabled={offline} feePct={feePct} onLinked={onChanged} />
            <p className="quiet">Your dollars are held as USDC, a digital dollar. This is optional: Lightning payments and your membership work without it.</p>
          </div>
        </section>
      )}

      {address !== null && open === null && (
        <section className="home" aria-label="Your money">
          <div className="hl hl-1">
            <div className="hl-label">Your money</div>
            <div className="hl-value"><span className="hl-num">{balance ? `$${groupThousands(balance.balance_human)}` : "—"}</span></div>
            {onItsWayUnits(payments.pending) > 0n
              ? <div className="hl-sub">{dollars(onItsWayUnits(payments.pending))} is on its way out</div>
              : (!balance || balance.staleness_seconds > OLD_S) && <div className="hl-sub">{balanceNote}</div>}
            <div className="hl-sub">Held as USDC, a digital dollar.</div>
          </div>
          {!member && <p>You can still move your money out. BitCorn covers the network fee for that too.</p>}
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
                balanceUnits={units} people={paidPeople(payments.rows)} pending={payments.pending} names={names} disabled={offline} bitcorn={bitcorn}
                onClose={close} onAddMoney={() => go({ kind: "add" })}
              />
            )}
            {open.kind === "add" && (
              <>
                <BuyOnBase walletAddress={address} disabled={offline} startNow walletName="your BitCorn wallet" title="Add money" onClose={close} />
                <div className="f">
                  <div className="lab">Already have USDC?</div>
                  <div><button type="button" className="txt" disabled={offline} onClick={() => { if (bitcorn.start({ type: "collect", address: address as `0x${string}` })) close(); }}>Bring it over from MetaMask</button></div>
                  <div><button type="button" className="txt" onClick={() => go({ kind: "getpaid" })}>Send it here from somewhere else</button></div>
                  <div className="hint">In another BitCorn wallet of yours? Open that one at {new URL(bitcorn.url).host} and move the money to this wallet's address. If you only lost a device, get back into this wallet instead: your money is still in it.</div>
                </div>
              </>
            )}
            {open.kind === "getpaid" && <GetPaid walletAddress={address} feeBps={contractState?.current_fee_bps ?? null} testNetwork={wallet.test_network} onClose={close} />}
          </div>
        </section>
      )}

      {open === null && list}
      {address !== null && open === null && (
        <WalletLines wallet={wallet} contractState={contractState} title="Your wallet" bitcorn={bitcorn} member={member} names={names} onChanged={onChanged} />
      )}
    </div>
  );
}
