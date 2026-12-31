// Stablecoin page, both shells: members, and the treasury since 2026-12-21
// (Ethan), so its operator can pay a member in USDC. This supersedes §9.1's "not
// shown to the treasury operator UI shell".
//
// Spec: bitcorn-research/specs/2026-05-20-stablecoin-settlement-rail-v1.md §9.1
// Spec amendment: bitcorn-research/specs/2026-05-26-stablecoin-rail-frontend-ux.md
//
// A member with the BitCorn wallet, or with none on a node that offers it, has a page
// of its own (components/WalletHome.tsx). It hangs on `bitcorn`, which is null where
// the wallet is off, and on the treasury: then, and for a member linked with
// MetaMask, the page is design A as below.
//
// Design A, MetaMask only (Ethan, 2026-12-22). The member's money first, with
// Send, Add USDC and Get paid; each of those opens in place. Then their
// payments, their wallet on one line, and the fee and contract details folded
// away. A new member gets numbered steps instead (GettingStarted.tsx).
//
// Members pay in USDC only (R-106): nothing here asks for ETH.
//
// Error model (§9 revised 2026-05-27, Path A): the page reads the API
// container's local cache; the read endpoints never proxy to the Worker in
// real time. So Worker degradation (JWT or RPC) surfaces only as §7
// staleness (StaleBanner), NOT as a distinct error banner. The single
// reachable error state is "the browser can't reach the API at all" (all reads
// reject), which renders RailErrorBanner and turns sending off.

import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  stablecoinApi,
  type AskedPayment,
  type BalanceResponse,
  type ContractStateResponse,
  type SyncCursorResponse,
  type WalletStatusResponse,
} from "../stablecoin/client";
import { api, type SubscriptionStatus } from "../api/client";
import { useSubscriptionStatus } from "../components/useSubscriptionStatus";
import { railGateNoticeFor } from "../stablecoin/railAccess";
import BuyOnBase from "../stablecoin/components/BuyOnBase";
import GetPaid from "../stablecoin/components/GetPaid";
import GettingStarted from "../stablecoin/components/GettingStarted";
import LinkWalletStep from "../stablecoin/components/LinkWalletStep";
import PaymentsList from "../stablecoin/components/PaymentsList";
import RailErrorBanner from "../stablecoin/components/RailErrorBanner";
import SettlementForm, { type SentPayment } from "../stablecoin/components/SettlementForm";
import StaleBanner from "../stablecoin/components/StaleBanner";
import WalletLines from "../stablecoin/components/WalletLines";
import WalletHome from "../stablecoin/components/WalletHome";
import WalletTripPanel from "../stablecoin/components/WalletTripPanel";
import { basescanTxUrl, formatUsdcGrouped, groupThousands, inCents } from "../stablecoin/contract";
import { nextStartStep, onItsWayUnits, paidPeople } from "../stablecoin/payments";
import type { Move } from "../stablecoin/moves";
import { askAgain, moveAgain, useBitcornWallet } from "../stablecoin/useBitcornWallet";
import { PENDING_CHANGED_EVENT, reconcileAgainstSettled } from "../stablecoin/pendingStore";
import { usePassOverOldSteps } from "../stablecoin/useBackSteps";
import { useBlockTimes } from "../stablecoin/useBlockTimes";
import { useNames } from "../stablecoin/useNames";
import { forgetListed, isFrom, tryToLookFor } from "../stablecoin/unclearTries";
import { useUnclearTries } from "../stablecoin/useUnclearTries";
import { usePayments, type Payments } from "../stablecoin/usePayments";
import { isLive } from "../stablecoin/walletTrips";
import { DEFAULT_CHAIN } from "../stablecoin/wagmi";
import { hasRegisteredWallet, isAwaitingFirstSync } from "../stablecoin/walletStatusView";
import { Icon, Tick } from "../components/icons";

const POLL_INTERVAL_MS = 15_000;

type Task =
  /** `to`: the address of the payment whose "Pay again" was clicked. */
  | { kind: "send"; to: string | null }
  | { kind: "add" }
  | { kind: "getpaid" };

/** The member shell's page: gated on this member's own subscription. */
export default function Stablecoin() {
  return <StablecoinPage subStatus={useSubscriptionStatus()} />;
}

/**
 * The treasury shell's page. The treasury has no subscription, so it never
 * mounts useSubscriptionStatus (that hook is member-shell only). `null` is
 * railAccess.ts's "not applicable to this node": never gated, so the treasury
 * can always send. Its Worker token is full scope (tokenIssuance.ts). The
 * linked-wallet check and every other send check still apply (submitGuard.ts).
 */
export function TreasuryStablecoin() {
  return <StablecoinPage subStatus={null} treasury />;
}

// Both shells wrap with RailScope (WagmiProvider + QueryClientProvider)
// — see App.tsx note. This page assumes those providers are in scope.
function StablecoinPage({ subStatus, treasury = false }: { subStatus: SubscriptionStatus | null; treasury?: boolean }) {
  const [walletStatus, setWalletStatus] = useState<WalletStatusResponse | null>(null);
  const [walletReadFailed, setWalletReadFailed] = useState(false);
  const [balance, setBalance] = useState<BalanceResponse | null>(null);
  const [contractState, setContractState] = useState<ContractStateResponse | null>(null);
  const [cursor, setCursor] = useState<SyncCursorResponse | null>(null);
  const [memberPubkey, setMemberPubkey] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [initialLoadDone, setInitialLoadDone] = useState(false);
  const [task, setTask] = useState<Task | null>(null);
  const [sent, setSent] = useState<SentPayment | null>(null);
  const [useAnother, setUseAnother] = useState(0);

  // Local node identity (member pubkey is the localStorage key namespace for
  // the Pending store, per architectural decision-1). Read on every poll until
  // it has a pubkey, not once: a page opened while the API restarts, or before
  // the first LND sync (200 with no pubkey), used to lose Send and the
  // payments for the whole visit.
  const nodePubkeyRef = useRef<string | null>(null);
  const fetchNodeUntilKnown = useCallback(async () => {
    if (nodePubkeyRef.current) return;
    try {
      const n = await api.getNode();
      if (n?.pubkey) {
        nodePubkeyRef.current = n.pubkey;
        setMemberPubkey(n.pubkey);
      }
    } catch {
      // Try again on the next poll.
    }
  }, []);

  const fetchAll = useCallback(async () => {
    void fetchNodeUntilKnown();
    const results = await Promise.allSettled([
      stablecoinApi.getWalletStatus(),
      stablecoinApi.getContractState(),
      stablecoinApi.getSyncCursor(),
    ]);

    // Only a total read failure (all calls reject) means "offline". A
    // partial success still renders — partial data beats nothing, and a
    // reachable API is by definition not offline.
    const errors = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    if (errors.length === results.length) {
      // All reads rejected → the browser can't reach the API at all. This
      // is the one reachable §9 error state ("Bitcorn is offline"). Worker
      // degradation never lands here — it leaves the API serving cached
      // 200s and surfaces as §7 staleness instead.
      setOffline(true);
      setInitialLoadDone(true);
      return;
    }

    setOffline(false);

    const [wResult, cResult, cursorResult] = results;
    if (wResult.status === "fulfilled") setWalletStatus(wResult.value);
    setWalletReadFailed(wResult.status === "rejected");
    if (cResult.status === "fulfilled") setContractState(cResult.value);
    if (cursorResult.status === "fulfilled") setCursor((was) => ((wResult.status === "fulfilled" ? hasRegisteredWallet(wResult.value) : was) ? cursorResult.value : null)); // none without a wallet: StaleBanner.tsx

    // Balance only meaningful if we have a registered wallet.
    if (wResult.status === "fulfilled" && wResult.value.wallet_address && wResult.value.is_active) {
      try {
        const bal = await stablecoinApi.getBalance();
        setBalance(bal);
      } catch (err) {
        // 404 balance_not_cached_yet during cold-start is expected for a
        // newly-registered wallet; surface as "—". A non-404 here is a
        // partial failure while other reads succeeded (so the API is up,
        // not offline) — show "—" without an offline banner.
        setBalance(null);
      }
    } else {
      setBalance(null);
    }

    setInitialLoadDone(true);
  }, [fetchNodeUntilKnown]);

  useEffect(() => {
    void fetchAll();
    const id = setInterval(() => void fetchAll(), POLL_INTERVAL_MS);
    return () => clearInterval(id);
  }, [fetchAll]);

  const walletAddress = hasRegisteredWallet(walletStatus) ? walletStatus!.wallet_address! : null;
  const fromHere = usePayments({ memberPubkey, walletAddress, contractState });
  const bitcorn = useBitcornWallet({ walletStatus, contractState, onLinked: () => void fetchAll(), rows: fromHere.view.kind === "loaded" ? fromHere.rows : null });
  // On their way: from this browser, and those the node keeps for the BitCorn wallet.
  // MetaMask's that may have gone. The linked wallet's own shows in the list if it did; the form tells of any other.
  const tries = useUnclearTries(memberPubkey);
  const maybeGone = walletAddress === null ? undefined : tryToLookFor(tries.filter((t) => isFrom(t, walletAddress)), null);
  const payments: Payments = bitcorn?.linked ? { ...fromHere, pending: [...bitcorn.onTheirWay, ...fromHere.pending] } : fromHere;

  // The day of each. With the BitCorn wallet linked WalletHome asks for them itself.
  const timeOf = useBlockTimes(bitcorn?.linked ? [] : [...payments.rows, ...payments.known.filter((r) => r.direction === "sent")]);

  // One that MetaMask may have sent, and that the node has: it went. It isn't in doubt any more, and still holds the same bill (twoWallets.ts).
  // Nor is it "on its way" any more: the list has a line of its own for it.
  // Only what the node has read from the network: these notes stop a second payment, and no word from the member's network may take one away.
  const went = (bitcorn?.went ?? []).filter((p) => p.indexed);
  const wentNow = useRef(went);
  wentNow.current = went;
  const wentKey = went.map((p) => `${p.trade_ref} ${p.tx_hash}`).join();
  useEffect(() => {
    if (memberPubkey === null || wentNow.current.length === 0) return;
    forgetListed(memberPubkey, wentNow.current.map((p) => p.trade_ref));
    const { removed } = reconcileAgainstSettled(memberPubkey, new Set(wentNow.current.flatMap((p) => (p.tx_hash ? [p.tx_hash.toLowerCase()] : []))), new Set(wentNow.current.map((p) => p.trade_ref)));
    if (removed > 0) window.dispatchEvent(new Event(PENDING_CHANGED_EVENT));
  }, [memberPubkey, wentKey]);

  // A task belongs to the wallet it was opened for.
  useEffect(() => {
    setTask(null);
    setSent(null);
  }, [walletAddress]);

  // Subscription gate (railAccess.ts). Its notice takes the place of the
  // staleness banner for a payment-scope tier: a gated member's Worker reads are
  // refused, so the data is not late, the member is not entitled, and saying
  // both would give two explanations for one cause.
  //
  // NOT a send-path gate, deliberately. The contract-state cache is never
  // cleared on lapse, so a member who was `current` when it was last written
  // still has a router address and CAN submit a settlement. That is consistent
  // with the rail being non-custodial — their wallet talks to BASE directly and
  // Bitcorn was never in the path. What lapses is Bitcorn's view, not their
  // ability to move their own money.
  const gateNotice = railGateNoticeFor(subStatus, bitcorn === null ? null : bitcorn.linked ? "linked" : walletAddress === null ? "offered" : null);

  const feeBps = contractState?.current_fee_bps ?? null;
  const balanceHuman = balance ? groupThousands(balance.balance_human) : null;
  /** The node offered the BitCorn wallet once and doesn't any more: only its own page opens it. Until another one is linked, nothing here may lead money into it or say that one is ready for use. */
  const turnedOff = bitcorn === null && walletStatus?.wallet_kind === "bitcorn";
  const startStep = initialLoadDone && walletStatus !== null && !(turnedOff && walletAddress !== null)
    ? nextStartStep({
        hasWallet: walletAddress !== null,
        payments: payments.view.kind === "loaded" && bitcorn?.others.read !== false ? payments.rows.length + payments.pending.length + (bitcorn?.maybe.length ?? 0) + (bitcorn?.went.length ?? 0) + (maybeGone ? 1 : 0) : null,
        balanceUnits: balance ? BigInt(balance.balance_units_raw) : null,
        awaitingFirstSync: isAwaitingFirstSync(walletStatus),
      })
    : null;
  const canAct = walletAddress !== null && memberPubkey !== null && !gateNotice.render && !turnedOff;
  // A lapse, or a wallet unlinked elsewhere, closes whatever was open.
  const openTask = canAct ? task : null;

  // My Dashboard's Send and Get paid open theirs right away, once: ?open=send, ?open=getpaid.
  const [params, setParams] = useSearchParams();
  const asked = params.get("open");
  const canOpen = canAct && !offline && startStep === null;
  useEffect(() => {
    if (asked === null) return;
    if (startStep !== null) setParams({}, { replace: true }); // a new wallet: the steps come first
    if (!canOpen || (asked !== "send" && asked !== "getpaid")) return;
    setTask(asked === "send" ? { kind: "send", to: null } : { kind: "getpaid" });
    setParams({}, { replace: true });
  }, [canOpen, startStep, asked, setParams]);

  // While the wallet is open on something, or has just said what became of it, that is what this page is about.
  const trip = bitcorn?.trip ?? null;
  usePassOverOldSteps(isLive(trip));
  const names = useNames(bitcorn !== null && !bitcorn.linked && walletAddress !== null);

  // Opening or closing a task replaces the button just used: focus goes to the
  // task's title, or back to the page's.
  const rootRef = useRef<HTMLDivElement>(null);
  const taskKind = openTask?.kind ?? null;
  const lastTask = useRef(taskKind);
  useEffect(() => {
    if (lastTask.current === taskKind) return;
    lastTask.current = taskKind;
    const title = rootRef.current?.querySelector<HTMLElement>("[data-task-title]");
    (title ?? rootRef.current?.querySelector<HTMLElement>("h1"))?.focus();
  }, [taskKind]);

  const onAskWallet = bitcorn && !offline ? (p: AskedPayment) => { bitcorn.start(askAgain(p)); } : undefined;
  const onAskMove = bitcorn && !offline ? (m: Move) => { bitcorn.start(moveAgain(m)); } : undefined;
  const inDoubt = bitcorn ? bitcorn.maybe.length + bitcorn.movesInDoubt.length : 0;
  const close = () => setTask(null);
  const addUsdc = () => setTask({ kind: "add" });
  const sendTo = (to: string | null) => {
    setSent(null);
    setTask({ kind: "send", to });
  };

  const sentEntry = sent && payments.pending.find((p) => p.tx_hash === sent.txHash);

  const notices = (
    <>
      {offline && <RailErrorBanner onRetry={() => void fetchAll()} />}

      {gateNotice.render ? (
        <div className="alert-in amber" role="status">
          <i aria-hidden><Icon name="warn" /></i>
          <div>
            {gateNotice.headline && <strong>{gateNotice.headline}</strong>}
            {gateNotice.body}
            <br />
            <Link to="/settings" className="btn btn-primary">{gateNotice.action}</Link>
          </div>
        </div>
      ) : (
        !offline && <StaleBanner cursor={cursor} />
      )}

      {!initialLoadDone && <p className="hint" role="status">Loading…</p>}
      {walletReadFailed && walletStatus === null && !offline && (
        <div className="mark warn" role="status">
          <i aria-hidden><Icon name="warn" /></i>
          <span>
            Couldn't read your wallet from your node.{" "}
            <button type="button" className="txt" onClick={() => void fetchAll()}>Try again</button>
          </span>
        </div>
      )}
    </>
  );

  if (bitcorn && walletStatus && (bitcorn.linked || walletAddress === null)) {
    return (
      <WalletHome
        key={walletAddress ?? ""} notices={notices} bitcorn={bitcorn} wallet={walletStatus} balance={balance} balanceNote={balanceNote(balance, 0n, isAwaitingFirstSync(walletStatus))}
        contractState={contractState} cursor={cursor} memberPubkey={memberPubkey} subscriptionStatus={subStatus} payments={payments}
        member={!gateNotice.render} offline={offline} onChanged={() => void fetchAll()}
      />
    );
  }

  return (
    <div className="page stablecoin-page sc" ref={rootRef}>
      <header>
        <h1 tabIndex={-1}>Stablecoin</h1>
        <p className="sc-sub">
          {openTask?.kind === "send" && balanceHuman !== null
            ? `You have ${balanceHuman} USDC`
            : "Pay and get paid in USDC, a digital dollar."}
        </p>
      </header>

      {notices}

      {turnedOff && <WalletElsewhere linked={walletAddress !== null} />}

      {walletAddress !== null && openTask?.kind !== "send" && (
        <section className="bal" aria-label="Balance">
          <div className="hl hl-1">
            <div className="hl-label">Your balance</div>
            <div className="hl-value"><span className="hl-num">{balanceHuman ?? "—"}</span><span className="unit">USDC</span></div>
            <div className="hl-sub">{balanceNote(balance, onItsWayUnits(payments.pending.filter((p) => !p.wallet || p.wallet === walletAddress.toLowerCase())), isAwaitingFirstSync(walletStatus))}</div>
          </div>
          {canAct && openTask === null && startStep === null && (
            <div className="acts three">
              <button type="button" className="btn btn-primary btn-lg" onClick={() => sendTo(null)} disabled={offline}>Send</button>
              <button type="button" className="btn btn-outline btn-lg" onClick={addUsdc} disabled={offline}>Add USDC</button>
              <button type="button" className="btn btn-outline btn-lg" onClick={() => setTask({ kind: "getpaid" })}>Get paid</button>
            </div>
          )}
        </section>
      )}

      {bitcorn && trip && <WalletTripPanel wallet={bitcorn} trip={trip} linkedAddress={walletAddress} names={names} />}

      {openTask && walletAddress && memberPubkey ? (
        <section className="panel ops">
          <div className="panel-body">
            {openTask.kind === "send" && (
              <SettlementForm
                contractState={contractState}
                cursor={cursor}
                memberPubkey={memberPubkey}
                registeredWalletAddress={walletAddress}
                subscriptionStatus={subStatus}
                balance={balanceHuman}
                people={paidPeople(payments.known)}
                rows={payments.known}
                whole={payments.whole && cursor !== null && cursor.staleness_label !== "never_synced"}
                timeOf={timeOf}
                pending={payments.pending}
                payAgainTo={openTask.to}
                disabled={offline}
                bitcorn={bitcorn}
                onSent={(payment) => {
                  setSent(payment);
                  setTask(null);
                  void fetchAll();
                }}
                onClose={close}
                onAddUsdc={addUsdc}
              />
            )}
            {openTask.kind === "add" && (
              <BuyOnBase
                walletAddress={walletAddress}
                disabled={offline}
                startNow
                onUseAnother={() => setUseAnother((n) => n + 1)}
                onClose={close}
              />
            )}
            {openTask.kind === "getpaid" && (
              <GetPaid
                walletAddress={walletAddress}
                feeBps={feeBps}
                testNetwork={walletStatus?.test_network}
                onUseAnother={() => setUseAnother((n) => n + 1)}
                onClose={close}
              />
            )}
          </div>
        </section>
      ) : (
        <>
          {sentEntry && <SentPanel payment={sent} failed={sentEntry.status === "failed"} />}
          {turnedOff && startStep === "link" ? (
            // Without the steps, and still with the way to another wallet: nothing else on this page has one while none is linked.
            <section className="panel ops">
              <div className="panel-body"><LinkWalletStep onLinked={() => void fetchAll()} /></div>
            </section>
          ) : startStep !== null && (startStep === "link" || canAct) ? (
            <GettingStarted
              step={startStep}
              linkWallet={<LinkWalletStep onLinked={() => void fetchAll()} />}
              onAddUsdc={addUsdc}
              onGetPaid={() => setTask({ kind: "getpaid" })}
              disabled={offline}
            />
          ) : (
            walletAddress !== null && (
              <PaymentsList
                payments={payments}
                cursor={cursor}
                feeBps={feeBps}
                offline={offline}
                onPayAgain={canAct && !offline ? sendTo : undefined}
                bitcorn={bitcorn}
                onAskWallet={onAskWallet}
                onAskMove={onAskMove}
                linkedAddress={walletAddress}
                timeOf={timeOf}
                maybeGone={maybeGone}
              />
            )
          )}
          {/* No wallet is linked, or a new one: a payment from the one before that may have been sent isn't settled by that. */}
          {startStep !== null && bitcorn && inDoubt > 0 && (
            <PaymentsList payments={payments} cursor={cursor} feeBps={feeBps} offline={offline} bitcorn={bitcorn} onAskWallet={onAskWallet} onAskMove={onAskMove} linkedAddress={walletAddress} timeOf={timeOf} />
          )}
          {startStep === "link" && (
            <p className="quiet">This is optional. Lightning payments and your membership work without it.</p>
          )}
        </>
      )}

      {walletAddress !== null && (
        <WalletLines
          key={walletAddress}
          wallet={walletStatus!}
          contractState={contractState}
          title={treasury ? "Treasury wallet" : "Your wallet"}
          bitcorn={bitcorn}
          member={!gateNotice.render}
          useAnother={useAnother}
          onChanged={() => void fetchAll()}
        />
      )}
    </div>
  );
}

/** For a member whose BitCorn wallet this node doesn't offer any more. The money in it is theirs, and this page can't move it. */
function WalletElsewhere({ linked }: { linked: boolean }) {
  return (
    <div className="alert-in amber" role="status" data-wallet-elsewhere>
      <i aria-hidden><Icon name="warn" /></i>
      <div>
        <strong>This page can't open your BitCorn wallet any more.</strong>{" "}
        Your money is still yours. Move it out at{" "}
        <a className="txt" href={`https://${WALLET_HOST}`} target="_blank" rel="noopener noreferrer">{WALLET_HOST}&nbsp;↗</a>: tap “Move money out”. It's free. Do that before you link another wallet{linked && ", and don't have anyone pay you here"}.
      </div>
    </div>
  );
}
/** Where every BitCorn wallet lives. This node's own setting for it is gone. */
const WALLET_HOST = "wallet.bitcornlightning.com";

/** The payment just sent, until it settles and its row says so. */
function SentPanel({ payment, failed }: { payment: SentPayment; failed: boolean }) {
  return (
    <section className="panel ops">
      <div className="panel-body" role="status">
        <div className={failed ? "mark warn big" : "mark big"}>
          <i aria-hidden>{failed ? <Icon name="warn" /> : <Tick />}</i>
          <span>
            {failed
              ? `The payment didn't go through. Your ${formatUsdcGrouped(payment.amountUnits)} USDC is still in your wallet.`
              : `${formatUsdcGrouped(payment.amountUnits)} USDC is on its way. They'll receive ${inCents(payment.recipientGets)} USDC.`}
          </span>
        </div>
        {!failed && (
          <p className="hint">
            It usually goes through within a few minutes. You can close this page. If your payments still say "On its
            way" after a few minutes, open Details before you send again.
          </p>
        )}
        <a className="txt" href={basescanTxUrl(DEFAULT_CHAIN.id, payment.txHash)} target="_blank" rel="noopener noreferrer">
          See it on BaseScan&nbsp;↗
        </a>
      </div>
    </section>
  );
}

function balanceNote(balance: BalanceResponse | null, onItsWay: bigint, awaitingFirstSync: boolean): string {
  if (!balance) return awaitingFirstSync ? "Checking your balance…" : "We can't read your balance right now";
  if (onItsWay > 0n) return `${formatUsdcGrouped(onItsWay)} is being confirmed.`;
  const seconds = Math.max(0, Math.floor(balance.staleness_seconds));
  if (seconds < 60) return `Updated ${plural(seconds, "second")} ago`;
  if (seconds < 3600) return `Updated ${plural(Math.floor(seconds / 60), "minute")} ago`;
  if (seconds < 86_400) return `Updated ${plural(Math.floor(seconds / 3600), "hour")} ago`;
  const day = new Date(Date.now() - seconds * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  return `Last updated ${day}`;
}

function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}
