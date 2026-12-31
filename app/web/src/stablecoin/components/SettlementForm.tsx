// SettlementForm: "Send USDC" with MetaMask, in place on the Stablecoin page. Who,
// how much, a check screen, then the wallet. The BitCorn wallet's is MoneyForm.tsx.
//
// Spec: bitcorn-research/specs/2026-05-20-stablecoin-settlement-rail-v1.md §8.4
//
// The check screen is there because MetaMask shows BitCorn's payment contract,
// not the person being paid (Ethan, 2026-12-22): this page is the only place
// to check the address. So the whole address shows from the moment it is
// entered, and nothing but the check screen's own button reaches the wallet.
// The address is never filled in for the member except by their own "Choose" or
// "Pay again", and then it shows in full with "Change" beside it.
//
// The send itself is useSettle.ts; ApproveInWallet.tsx shows it.
//
// The member types what they get, and BitCorn's fee goes on top (amountTyped.ts). So
// everything from here on, the wallet's request and the search for earlier tries included, goes by
// the total. The rate it is worked out with stands still from the check screen on. When the
// contract has another one by then, nothing is sent, and the new figures are shown first.
//
// A payment that may have gone (unclearTries.ts) is told of here on every screen of
// the form, held when it is sent again, and let go only by proof or by the member's
// word (EarlierTry.tsx). While there is one, by MetaMask or by the BitCorn wallet, no
// sentence here says that nothing was sent: only that this try sent nothing.

import { useEffect, useMemo, useRef, useState } from "react";
import type { SubscriptionStatus } from "../../api/client";
import { hasTypo, isOwn, OWN_ADDRESS, shortAddress, TYPO, typedAddress } from "../address";
import { AMOUNT_TYPED } from "../amountTyped";
import type { ContractStateResponse, SettlementRow, SyncCursorResponse } from "../client";
import { formatUsdcExact, formatUsdcGrouped, inCents, withoutThousandsCommas } from "../contract";
import { feePreviewSplit, shownBill } from "../feePreview";
import { droppedBill, sameBillPaidAt, timesPaid, type PaidPerson } from "../payments";
import type { PendingEntry } from "../pendingStore";
import { isRailGated } from "../railAccess";
import { isAddressLike } from "../submitGuard";
import { useAccount } from "wagmi";
import { useConnectLinked, useLinkedConnected } from "../useConnectLinked";
import { elsewhere, fromKnownWallets, heldElsewhere, lastAt, LOOKED } from "../twoWallets";
import { aboutThisTry, holdOn, lastLook, othersHold, saidAnother, saidNo, saidYes, tryToLookFor } from "../unclearTries";
import type { BitcornWallet } from "../useBitcornWallet";
import { useBackSteps } from "../useBackSteps";
import { useSettle } from "../useSettle";
import { dayAtTime, dayOf, onDay } from "../useBlockTimes";
import { useUnclearTries } from "../useUnclearTries";
import { DEFAULT_CHAIN } from "../wagmi";
import { switchButtonLabel, switchPromptLabel, wrongChainMessage } from "../walletChain";
import { walletHint } from "../walletPrompt";
import AddressInFours from "./AddressInFours";
import ApproveInWallet from "./ApproveInWallet";
import EarlierTry, { nameOf, OthersNotRead, PaidElsewhere } from "./EarlierTry";
import PaymentNumbers from "./PaymentNumbers";
import SupportText from "./SupportText";
import { Icon, Tick } from "../../components/icons";

/** A second click or Enter meant for "Next" must not press "Send", which
 *  appears in its place. */
const CHECK_SCREEN_SETTLES_MS = 500;

const SAID_NO = "Noted. If you send it again now, it goes at once. If the first one did go, you pay twice.";
const SAID_NO_OTHERS = "Noted. This page checks your other earlier tries before it sends.";

/** The last amount, as the form asks for it (what they got, or what left), and its day once that is known. */
const lastOf = (p: PaidPerson, timeOf: Props["timeOf"]): string =>
  (AMOUNT_TYPED === "what_they_get" ? ` they got ${inCents(p.lastGot)}` : `: ${formatUsdcGrouped(p.lastUnits)}`) + onDay(timeOf(p.lastBlock));

export interface SentPayment {
  txHash: `0x${string}`;
  amountUnits: bigint;
  recipientGets: bigint;
}

type Phase = "who" | "amount" | "check";
const PHASES: readonly Phase[] = ["who", "amount", "check"];

interface Props {
  contractState: ContractStateResponse | null;
  cursor: SyncCursorResponse | null;
  memberPubkey: string;
  registeredWalletAddress: string;
  subscriptionStatus: SubscriptionStatus | null;
  /** The balance as the page shows it, or null. */
  balance: string | null;
  people: PaidPerson[];
  /** The linked wallet's payments that the node has read. */
  rows: readonly SettlementRow[];
  /** Whether those are all of them. If not, nothing here says that an address was never paid, or how often. */
  whole: boolean;
  /** When a block was made, or undefined. */
  timeOf: (block: number) => number | undefined;
  pending: PendingEntry[];
  /** The address of the row whose "Pay again" the member clicked. */
  payAgainTo: string | null;
  /** The node can't be reached: the input stays, sending is off. */
  disabled?: boolean;
  /** null on a node that doesn't offer the BitCorn wallet. */
  bitcorn?: BitcornWallet | null;
  onSent: (payment: SentPayment) => void;
  /** Close, and look at the payments. */
  onClose: () => void;
  onAddUsdc: () => void;
}

export default function SettlementForm({
  contractState,
  cursor,
  memberPubkey,
  registeredWalletAddress,
  subscriptionStatus,
  balance,
  people,
  rows,
  whole,
  timeOf,
  pending,
  payAgainTo,
  disabled = false,
  bitcorn = null,
  onSent,
  onClose,
  onAddUsdc,
}: Props) {
  const [phase, setPhase] = useState<Phase>(payAgainTo ? "amount" : "who");
  const [recipient, setRecipient] = useState(payAgainTo ?? "");
  const [amount, setAmount] = useState("");
  const [reference, setReference] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  const { isConnected } = useAccount();
  const linkedConnected = useLinkedConnected(registeredWalletAddress);
  const link = useConnectLinked(registeredWalletAddress);

  // This box counts dollars, so a "$" before the amount is only how people write it.
  const plainAmount = withoutThousandsCommas(amount.replace(/^\s*\$/, ""));
  const nodeBps = contractState?.current_fee_bps ?? null;
  /** The contract's own rate, where the check before a payment found another than the node had: until the node has read one since. */
  const [newer, setNewer] = useState<{ bps: number; than: number | null } | null>(null);
  const bpsNow = newer !== null && newer.than === nodeBps ? newer.bps : nodeBps;
  /** The rate the check screen shows, and while the wallet is open too: no figure there changes by itself. */
  const [checkedBps, setCheckedBps] = useState<number | null>(null);
  const feeBps = phase === "check" ? checkedBps : bpsNow;
  const split = useMemo(() => feePreviewSplit(feeBps, plainAmount), [feeBps, plainAmount]);
  /** What leaves. Without figures what was typed, for the guard to say what is wrong with it. */
  const total = split ? formatUsdcExact(split.pays) : plainAmount;
  const isPaused = contractState?.is_paused ?? false;
  const settle = useSettle({
    memberPubkey,
    registeredWalletAddress,
    subscriptionStatus,
    routerAddress: contractState?.settlement_router_address as `0x${string}` | undefined,
    isPaused,
    // Attempt, not success: tells "the loop hasn't run yet" from "the loop
    // runs and is being refused" (submitGuard.ts).
    railLoopHasRun: (cursor?.last_attempt_at ?? 0) > 0,
    bitcorn,
    onSubmitted: (txHash) => {
      if (split) onSent({ txHash, amountUnits: split.pays, recipientGets: split.gets });
    },
  });
  const { step } = settle;

  // Each screen replaces the control just used: focus goes to its title.
  const rootRef = useRef<HTMLDivElement>(null);
  const screen = settle.waiting ? "wallet" : step.kind === "idle" || step.kind === "error" || step.kind === "held" ? phase : step.kind;
  const firstScreen = useRef(true);
  useEffect(() => {
    if (firstScreen.current) firstScreen.current = false;
    else rootRef.current?.querySelector<HTMLElement>("[data-task-title]")?.focus();
  }, [screen]);
  const checkShownAt = useRef(0);

  const numbers = split && feeBps !== null && (
    <PaymentNumbers
      bill={shownBill(split, plainAmount)}
      feeBps={feeBps}
      walletFeeFrom={settle.walletAddsFee ? settle.walletName : null}
    />
  );

  function goTo(next: Phase) {
    setProblem(null);
    setAnswered(null);
    settle.clear();
    if (next === "check") {
      checkShownAt.current = Date.now();
      setCheckedBps(bpsNow);
      settle.atCheckScreen({ recipient, amount: total });
    }
    setPhase(next);
  }

  // The browser's Back does what the page's own buttons do: one screen back, or close. Opened by "Pay again", the
  // form starts at the amount. While MetaMask is open, or the checks before it run, Back does nothing: the payment
  // may be going, and only "Stop waiting" ends the wait.
  const firstPhase = useRef(PHASES.indexOf(phase));
  firstPhase.current = Math.min(firstPhase.current, PHASES.indexOf(phase));
  useBackSteps(PHASES.indexOf(phase) - firstPhase.current + 1, (to) => {
    if (settle.waiting || (step.kind === "wrong_chain" && step.switching)) return false;
    if (to === 0) onClose();
    else goTo(PHASES[to - 1 + firstPhase.current]);
    return true;
  });

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (disabled || settle.waiting) return;
    if (phase === "who") {
      if (isAddressLike(recipient) && hasTypo(recipient)) setProblem(TYPO);
      else if (isAddressLike(recipient) && isOwn(recipient, registeredWalletAddress)) setProblem(OWN_ADDRESS);
      else if (isAddressLike(recipient)) goTo("amount");
      else setProblem("That isn't a full address. It starts with 0x and has 42 characters.");
      return;
    }
    if (phase === "amount") {
      const checked = settle.guard({ recipient, amount: total });
      if (checked.ok) goTo("check");
      else setProblem(checked.message);
      return;
    }
    if (Date.now() - checkShownAt.current < CHECK_SCREEN_SETTLES_MS) return;
    send();
  }

  /** `these`: payments by other wallets that the member has just said are for something else. */
  function send(these: readonly string[] = []) {
    if (!split || feeBps === null) return;
    const now = new Set([...others, ...these]);
    setOthers(now);
    setAnswered(null);
    void settle.submit({ recipient, amount: total, feeBps, reference, walletFeeShown: settle.walletAddsFee, others: now });
  }

  // Payments that may have gone, and what stands in the way of this one.
  const unclear = useUnclearTries(memberPubkey);
  const [answered, setAnswered] = useState<string | null>(null);
  const [others, setOthers] = useState<ReadonlySet<string>>(new Set());
  const typed = split && { recipient, amountUnits: split.pays, note: reference };
  const held = step.kind === "held" && step.hold.kind !== "elsewhere" && step.hold.kind !== "elsewhere_unread" ? step.hold : null;
  const notRead = step.kind === "held" && step.hold.kind === "elsewhere_unread";
  const byAnother = step.kind === "held" && step.hold.kind === "elsewhere" ? step.hold.on : null;
  // What this page knows by itself of other wallets' payments. The check before the payment reads it afresh.
  const known = bitcorn ? elsewhere({ asked: bitcorn.inDoubt, went: bitcorn.went, moves: bitcorn.moves, pending: fromKnownWallets(pending) }, registeredWalletAddress) : [];
  const earlierTry = held ? unclear.find((t) => t.id === held.on.id && !t.put_away_at) : tryToLookFor(unclear, typed);
  const cursorReadAt = useMemo(() => Date.now(), [cursor]);
  // Of the try the warning is about, whatever the form holds by now.
  const sameTries = unclear.filter((t) => !t.put_away_at && t.ref === earlierTry?.ref);
  const otherTries = earlierTry !== undefined && othersHold(unclear, earlierTry, typed);
  // What the check found, unless the wallet has answered that try since.
  const hold = held && held.on.ended_at === earlierTry?.ended_at
    ? held
    : holdOn(sameTries, registeredWalletAddress, cursor && lastLook(cursor, cursorReadAt));
  // Held for a try whose entry has gone since: the list has it, or another tab was told.
  const heldForNone = held !== null && !earlierTry;
  // What was said of the payment in the form ends when the form changes.
  const { clear } = settle;
  const wasHeld = step.kind === "held";
  useEffect(() => {
    setAnswered(null);
    setOthers(new Set());
    if (wasHeld) clear();
    // Only when the member changes something, not when the answer comes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recipient, amount, reference]);
  /** While one may have gone, no sentence here may say that nothing was sent. */
  const mayHaveGone = unclear.length > 0 || (bitcorn?.inDoubt.length ?? 0) > 0 || bitcorn?.others.read === false;
  const say = (message: string) => (mayHaveGone ? aboutThisTry(message) : message);
  const earlier = (
    <>
      {(answered !== null || heldForNone) && (
        <div className="mark warn" role="status">
          <i aria-hidden><Icon name="warn" /></i>
          <span>
            {heldForNone
              ? "This try sent no USDC. Your earlier try may be in your payments by now. Check there before you send again."
              : answered}
          </span>
        </div>
      )}
      {byAnother && typed && (
        <PaidElsewhere
          key={byAnother.map((p) => p.key).join()} payments={byAnother} justRefused onLook={onClose} onSaidAnother={() => send(byAnother.map((p) => p.key))}
          othersHold={heldElsewhere(known, { recipient, units: typed.amountUnits }, new Set([...others, ...byAnother.map((p) => p.key)])) !== null}
        />
      )}
      {notRead && bitcorn && <OthersNotRead others={bitcorn.others} justRefused onTryAgain={() => send()} onSaidNotPaid={() => send([LOOKED])} />}
      {earlierTry && !heldForNone && !byAnother && !notRead && (
        <EarlierTry
          key={`${earlierTry.id} ${step.kind} ${answered}`}
          tried={earlierTry}
          hold={hold}
          linkedWallet={registeredWalletAddress}
          walletName={settle.walletName}
          justRefused={held !== null}
          justEnded={step.kind === "stopped" && step.tryId === earlierTry.id}
          otherNote={held !== null && earlierTry.note !== reference.trim()}
          otherAmount={held !== null && typed !== null && earlierTry.units !== typed.amountUnits.toString()}
          othersHold={otherTries}
          onSaidYes={() => {
            saidYes(memberPubkey, earlierTry.ref);
            settle.clear();
            setAnswered(`Noted: the payment of ${nameOf(earlierTry)} went. If you send that payment again, you pay a second time.`);
          }}
          onSaidNo={() => {
            saidNo(memberPubkey, earlierTry.ref);
            settle.clear();
            // For one the wallet never answered, the wait starts: the warning says from when.
            setAnswered(earlierTry.ended_at === undefined ? null : otherTries ? SAID_NO_OTHERS : SAID_NO);
          }}
          onSaidAnother={() => {
            if (typed) saidAnother(memberPubkey, earlierTry.ref, typed);
            send();
          }}
        />
      )}
    </>
  );

  // A refusal goes back to the numbers, where it can be put right; one that
  // only asks for another look at them stays on the check screen.
  const refused = step.kind === "error" ? step : null;
  useEffect(() => {
    if (!refused || refused.fix === "see_wallet_fee") return;
    if (refused.fix !== "see_fee" || refused.feeBps === undefined) return setPhase("amount");
    setNewer({ bps: refused.feeBps, than: nodeBps });
    setCheckedBps(refused.feeBps);
    checkShownAt.current = Date.now(); // a tap meant for the figures before these doesn't send
    // Only when it is refused, not when the node reads the fee.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refused]);

  if (settle.waiting) {
    return (
      <div ref={rootRef} className="sc-task">
        <ApproveInWallet
          step={step}
          walletName={settle.walletName}
          routerAddress={contractState?.settlement_router_address}
          recipient={recipient}
          numbers={numbers}
          showHint={settle.showHint}
          mayHaveGone={mayHaveGone}
          onChooseUpgrade={settle.chooseUpgrade}
          onStop={settle.stop}
        />
      </div>
    );
  }

  if (step.kind === "stopped") {
    return (
      <div ref={rootRef} className="sc-task">
        <div className="mark warn big" role="status">
          <i aria-hidden><Icon name="warn" /></i>
          <span tabIndex={-1} data-task-title>{say(step.message)}</span>
        </div>
        {step.mayBeSent && <p><strong>Don't send it again</strong> until you've looked for it in your payments. It can take a few minutes to show there.</p>}
        {earlier}
        <div className="acts">
          {step.mayBeSent && <button type="button" className="btn btn-primary btn-lg" onClick={onClose}>Look at my payments</button>}
          <button type="button" className={step.mayBeSent ? "btn btn-outline btn-lg" : "btn btn-primary btn-lg"} onClick={() => goTo(isAddressLike(recipient) ? "amount" : "who")}>
            Back to the payment
          </button>
        </div>
      </div>
    );
  }

  if (step.kind === "wrong_chain") {
    return (
      <div ref={rootRef} className="sc-task">
        <div className="mark warn big" role="status">
          <i aria-hidden><Icon name="warn" /></i>
          <span tabIndex={-1} data-task-title>
            {wrongChainMessage(step.walletChainId, DEFAULT_CHAIN.id, "settle")}
            {step.reason && <> {step.reason}</>}
          </span>
        </div>
        {step.switching && (
          <p>
            {switchPromptLabel(DEFAULT_CHAIN.id, settle.walletName)}
            {settle.showHint && <> {walletHint(settle.walletName)}</>}
          </p>
        )}
        {earlier}
        <div className="acts">
          <button type="button" className="btn btn-primary btn-lg" onClick={() => void settle.retrySwitch()} disabled={step.switching}>
            {step.switching ? "Switching…" : switchButtonLabel(DEFAULT_CHAIN.id)}
          </button>
          <button type="button" className="btn btn-ghost" onClick={settle.stop}>
            {step.switching ? "Stop waiting" : "Back"}
          </button>
        </div>
      </div>
    );
  }

  const person = people.find((p) => p.address === recipient.trim().toLowerCase());
  const onItsWay = pending.find(
    (p) => p.status === "submitted" && p.recipient_address.toLowerCase() === recipient.trim().toLowerCase(),
  );
  const same = (address: string) => address.toLowerCase() === recipient.trim().toLowerCase();
  const maybeSent = bitcorn?.inDoubt.find((p) => same(p.recipient_address)) ?? (split ? droppedBill(rows, recipient, split.gets) : undefined);
  // By another wallet that was linked here: the list doesn't have it. It is told of, and takes the warning about a new address away no more than a
  // word to the node does: a device on the member's network can link a wallet of its own for a moment, and pay its own address a cent.
  const paidByAnother = known.find((p) => p.state === "went" && same(p.recipient));
  const paidAt = split && sameBillPaidAt(rows, recipient, split.gets, timeOf);
  const paidBefore = (
    <>
      {maybeSent && (
        <div className="mark warn">
          <i aria-hidden><Icon name="warn" /></i>
          <span>
            A payment of {formatUsdcGrouped(BigInt(maybeSent.amount_units_raw))} to this address may already have been
            sent. Look for it in your payments before you pay again.
          </span>
        </div>
      )}
      {split && paidAt !== null ? (
        // Ethan, 2026-12-30. It warns and doesn't hold: the same bill can come again.
        <div className="alert-in amber" role="status" data-same-bill>
          <i aria-hidden><Icon name="warn" /></i>
          <div>You already paid this address {inCents(split.gets)} USDC {dayAtTime(paidAt)}. Send it again only if this is another bill.</div>
        </div>
      ) : person ? (
        <div className="mark">
          <i aria-hidden><Tick /></i>
          <span>You've paid this address{whole && ` ${timesPaid(person.times)}`}{paidByAnother && " with this wallet"}. Last time{lastOf(person, timeOf)}.</span>
        </div>
      ) : (
        !onItsWay && (
          <div className="mark warn">
            <i aria-hidden><Icon name="warn" /></i>
            <span>
              {paidByAnother
                ? <>{whole && "None of this wallet's confirmed payments went to this address. "}Another wallet that was linked here {paidByAnother.moved ? "moved" : "paid it"} {formatUsdcGrouped(paidByAnother.units)}{paidByAnother.moved && " there"}{lastAt(paidByAnother) !== null && <> on {dayOf(lastAt(paidByAnother)!)}</>}.</>
                : whole && "None of your confirmed payments here went to this address."}{" "}
              Check it with them, by phone or in person.
            </span>
          </div>
        )
      )}
      {onItsWay && (
        <div className="mark warn">
          <i aria-hidden><Icon name="warn" /></i>
          <span>A payment of {formatUsdcGrouped(BigInt(onItsWay.amount_units_raw))} to this address is still on its way.</span>
        </div>
      )}
    </>
  );
  const alert = refused && (
    <div className="alert-in red" role="alert">
      <i aria-hidden><Icon name="stop" /></i>
      <div>
        <strong>{mayHaveGone ? "This try wasn't sent" : "Not sent"}</strong>
        <SupportText message={say(refused.message)} />
      </div>
    </div>
  );
  // Why sending is off, in the order that matters to the member.
  const off = disabled
    ? "This page can't reach your node, so sending is off. What you typed is kept."
    : isPaused
    ? "Payments are paused for everyone right now, so sending is off. Try again later."
    : !contractState
    ? "We can't read BitCorn's fee right now, so sending is off. Try again in a minute."
    : null;
  // The guard is the block; this only stops the button from inviting it.
  const canSend = off === null && !isRailGated(subscriptionStatus);

  return (
    <form ref={rootRef as never} className="stablecoin-form sc-task" onSubmit={handleSubmit}>
      <div className="task-h">
        <h2 tabIndex={-1} data-task-title>{phase === "check" ? "Check and send" : "Send USDC"}</h2>
        <button type="button" className="txt" onClick={phase === "check" ? () => goTo("amount") : onClose}>
          {phase === "check" ? "Back" : "Close"}
        </button>
      </div>
      {alert}
      {earlier}
      {off && <div className="mark warn" role="status"><i aria-hidden><Icon name="warn" /></i><span>{off}</span></div>}

      {phase === "who" && (
        <>
          <div className="f">
            <label htmlFor="sc-who">Who are you paying?</label>
            <textarea
              id="sc-who"
              className="in-box"
              rows={2}
              spellCheck={false}
              autoComplete="off"
              autoCapitalize="off"
              placeholder="Paste their address. It starts with 0x"
              value={recipient}
              // The page shows addresses in groups; one copied from it has gaps.
              onChange={(e) => { setRecipient(typedAddress(e.target.value)); setProblem(null); }}
              onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }}
            />
          </div>
          {problem && <Problem>{say(problem)}</Problem>}
          {people.length > 0 && (
            <div>
              <div className="hint">Or choose someone you've paid before</div>
              <ul className="pays ppl">
                {people.map((p) => (
                  <li key={p.address}>
                    <div>
                      <div className="t"><span className="ident">{shortAddress(p.address)}</span></div>
                      <div className="s">
                        {whole && `Paid ${timesPaid(p.times)}. `}Last time{lastOf(p, timeOf)}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-outline"
                      aria-label={`Choose ${p.address}`}
                      onClick={() => { setRecipient(p.address); goTo("amount"); }}
                    >
                      Choose
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="acts">
            <button type="submit" className="btn btn-primary btn-lg wide-ph" disabled={recipient === ""}>Next</button>
          </div>
        </>
      )}

      {phase === "amount" && (
        <>
          <div className="f">
            <div className="edit">
              <span className="lab">Who are you paying?</span>
              <button type="button" className="txt" onClick={() => goTo("who")}>Change</button>
            </div>
            <AddressInFours address={recipient} label="Paying" boxed />
            {refused?.fix !== "change_address" && paidBefore}
          </div>
          <div className="f">
            <label htmlFor="sc-amount">
              <span>{AMOUNT_TYPED === "what_they_get" ? "How much should they get?" : "How much?"}</span>
              {balance !== null && <span className="quiet">You have {balance}</span>}
            </label>
            <div className="amt-in">
              <input
                id="sc-amount"
                className="in-box"
                inputMode="decimal"
                autoComplete="off"
                placeholder="0.00"
                value={amount}
                onChange={(e) => { setAmount(e.target.value); setProblem(null); }}
              />
              <span>USDC</span>
            </div>
          </div>
          <div className="f">
            <label htmlFor="sc-note"><span>Note <span className="quiet">optional</span></span></label>
            <input
              id="sc-note"
              className="in-box"
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              maxLength={120}
              autoComplete="off"
            />
            <div className="hint">
              {bitcorn
                ? "Only you see it. It stays on your node and doesn't go with the payment."
                : "Only a code made from it goes with the payment. Keep your own copy of the words."}
            </div>
          </div>
          {numbers}
          {problem && <Problem>{say(problem)}</Problem>}
          {!linkedConnected && link.message && <Problem>{link.message}</Problem>}
          {!isConnected ? (
            <>
              <div className="mark warn">
                <i aria-hidden><Icon name="warn" /></i>
                <span>MetaMask isn't connected in this browser yet. Connecting costs nothing and sends nothing.</span>
              </div>
              <div className="acts">
                <button type="button" className="btn btn-primary btn-lg wide-ph" onClick={link.connect} disabled={link.connecting}>
                  {link.connecting ? "Approve the connection in MetaMask…" : "Connect MetaMask to send"}
                </button>
                {link.connecting && <button type="button" className="btn btn-ghost" onClick={link.cancel}>Cancel</button>}
              </div>
              {link.showHint && <p className="hint">{walletHint("MetaMask")}</p>}
            </>
          ) : refused?.fix === "change_address" ? (
            <div className="acts">
              <button type="button" className="btn btn-primary btn-lg wide-ph" onClick={() => { goTo("who"); setRecipient(""); }}>
                Change the address
              </button>
            </div>
          ) : (
            <>
              <div className="acts">
                <button type="submit" className="btn btn-primary btn-lg wide-ph" disabled={!canSend || amount.trim() === ""}>
                  Next: check it
                </button>
                {refused?.fix === "add_usdc" && (
                  <button type="button" className="btn btn-outline btn-lg" onClick={onAddUsdc}>Add USDC</button>
                )}
                {!linkedConnected && problem && (
                  <button type="button" className="btn btn-outline btn-lg" onClick={link.connect} disabled={link.connecting}>
                    Connect the linked account
                  </button>
                )}
              </div>
              <p>{settle.walletName} will ask you to confirm. Payments can't be undone.</p>
            </>
          )}
        </>
      )}

      {phase === "check" && (
        <>
          <div className="f">
            <div className="lab">To</div>
            <AddressInFours address={recipient} label="Paying" boxed />
          </div>
          {paidBefore}
          {numbers}
          {reference.trim() !== "" && <p className="hint">Note: {reference.trim()}</p>}
          <div className="acts">
            <button type="submit" className="btn btn-primary btn-lg wide-ph" disabled={!canSend || !split || !settle.ready}>
              {settle.ready ? "Send " : "Checking "}{split ? formatUsdcGrouped(split.pays) : ""} USDC
            </button>
          </div>
          <p>
            {settle.walletName} opens next. It shows BitCorn's payment contract, not the person you're paying, so
            check the address here. Payments can't be undone.
          </p>
        </>
      )}
    </form>
  );
}

function Problem({ children }: { children: React.ReactNode }) {
  return (
    <div className="mark warn" role="alert">
      <i aria-hidden><Icon name="warn" /></i>
      <span>{children}</span>
    </div>
  );
}
