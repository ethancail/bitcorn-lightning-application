// SettlementForm: "Send USDC", in place on the Stablecoin page. Who, how much,
// a check screen, then the wallet.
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

import { useEffect, useMemo, useRef, useState } from "react";
import type { SubscriptionStatus } from "../../api/client";
import { hasTypo, shortAddress, TYPO } from "../address";
import { stablecoinApi, type ContractStateResponse, type SyncCursorResponse } from "../client";
import { formatUsdcGrouped, withoutThousandsCommas } from "../contract";
import { feePreviewSplit } from "../feePreview";
import { timesPaid, type PaidPerson } from "../payments";
import type { PendingEntry } from "../pendingStore";
import { isRailGated } from "../railAccess";
import { isAddressLike } from "../submitGuard";
import { useAccount } from "wagmi";
import { useConnectLinked, useLinkedConnected } from "../useConnectLinked";
import { newTradeRef } from "../tradeRef";
import { useBitcornSettle } from "../useBitcornSettle";
import type { BitcornWallet } from "../useBitcornWallet";
import { useSettle, type Sender, type SenderOptions } from "../useSettle";
import { DEFAULT_CHAIN } from "../wagmi";
import { switchButtonLabel, switchPromptLabel, wrongChainMessage } from "../walletChain";
import { walletHint } from "../walletPrompt";
import AddressInFours from "./AddressInFours";
import ApproveInWallet from "./ApproveInWallet";
import PaymentNumbers from "./PaymentNumbers";
import SupportText from "./SupportText";

/** A second click or Enter meant for "Next" must not press "Send", which
 *  appears in its place. */
const CHECK_SCREEN_SETTLES_MS = 500;

const EARLIER_TRY = "An earlier try may have gone. Look for it in your list before you send it again.";

export interface SentPayment {
  txHash: `0x${string}`;
  amountUnits: bigint;
  recipientGets: bigint;
}

type Phase = "who" | "amount" | "check";

interface Props {
  contractState: ContractStateResponse | null;
  cursor: SyncCursorResponse | null;
  memberPubkey: string;
  registeredWalletAddress: string;
  subscriptionStatus: SubscriptionStatus | null;
  /** The balance as the page shows it, or null. */
  balance: string | null;
  people: PaidPerson[];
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

/** One form, and the linked wallet's own way to send. The key: a form keeps the way it was opened with. */
export default function SettlementForm(props: Props) {
  return props.bitcorn?.linked
    ? <Form key="bitcorn" {...props} useSender={useBitcornSettle} viaBitcorn />
    : <Form key="metamask" {...props} useSender={useSettle} viaBitcorn={false} />;
}

function Form({
  contractState,
  cursor,
  memberPubkey,
  registeredWalletAddress,
  subscriptionStatus,
  balance,
  people,
  pending,
  payAgainTo,
  disabled = false,
  bitcorn = null,
  onSent,
  onClose,
  onAddUsdc,
  useSender,
  viaBitcorn,
}: Props & { useSender: (options: SenderOptions) => Sender; viaBitcorn: boolean }) {
  const [phase, setPhase] = useState<Phase>(payAgainTo ? "amount" : "who");
  const [recipient, setRecipient] = useState(payAgainTo ?? "");
  const [amount, setAmount] = useState("");
  const [reference, setReference] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  const { isConnected } = useAccount();
  const linkedConnected = useLinkedConnected(registeredWalletAddress);
  const link = useConnectLinked(registeredWalletAddress);

  const plainAmount = withoutThousandsCommas(amount);
  const split = useMemo(() => feePreviewSplit(contractState, plainAmount), [contractState, plainAmount]);
  const isPaused = contractState?.is_paused ?? false;
  const settle = useSender({
    bitcorn,
    onAsked: onClose,
    memberPubkey,
    registeredWalletAddress,
    subscriptionStatus,
    routerAddress: contractState?.settlement_router_address as `0x${string}` | undefined,
    isPaused,
    // Attempt, not success: tells "the loop hasn't run yet" from "the loop
    // runs and is being refused" (submitGuard.ts).
    railLoopHasRun: (cursor?.last_attempt_at ?? 0) > 0,
    onSubmitted: (txHash) => {
      if (split) onSent({ txHash, amountUnits: split.senderPays, recipientGets: split.recipientGets });
    },
  });
  const { step } = settle;

  // One payment, one reference: the same for as long as it is the same payment.
  const refFor = useRef<{ payment: string; tradeRef: `0x${string}`; /** The node has a note for it. */ noted: boolean } | null>(null);
  function referenceFor(payment: string) {
    if (refFor.current?.payment !== payment) refFor.current = { payment, tradeRef: newTradeRef(), noted: false };
    return refFor.current;
  }

  // Each screen replaces the control just used: focus goes to its title.
  const rootRef = useRef<HTMLDivElement>(null);
  const screen = settle.waiting ? "wallet" : step.kind === "idle" || step.kind === "error" ? phase : step.kind;
  const firstScreen = useRef(true);
  useEffect(() => {
    if (firstScreen.current) firstScreen.current = false;
    else rootRef.current?.querySelector<HTMLElement>("[data-task-title]")?.focus();
  }, [screen]);
  const checkShownAt = useRef(0);

  const numbers = split && contractState && (
    <PaymentNumbers
      split={split}
      feeBps={contractState.current_fee_bps}
      walletFeeFrom={settle.walletAddsFee ? settle.walletName : null}
    />
  );

  function goTo(next: Phase) {
    setProblem(null);
    settle.clear();
    if (next === "check") {
      checkShownAt.current = Date.now();
      settle.atCheckScreen({ recipient, amount: plainAmount });
    }
    setPhase(next);
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (disabled || settle.waiting) return;
    if (phase === "who") {
      if (bitcorn && isAddressLike(recipient) && hasTypo(recipient)) setProblem(TYPO);
      else if (isAddressLike(recipient)) goTo("amount");
      else setProblem("That isn't a full address. It starts with 0x and has 42 characters.");
      return;
    }
    if (phase === "amount") {
      const checked = settle.guard({ recipient, amount: plainAmount });
      if (checked.ok) goTo("check");
      else setProblem(checked.message);
      return;
    }
    if (Date.now() - checkShownAt.current < CHECK_SCREEN_SETTLES_MS) return;
    const input = { recipient, amount: plainAmount, reference, walletFeeShown: settle.walletAddsFee };
    if (!bitcorn || !split) return void settle.submit(input);
    const its = referenceFor(`${recipient.toLowerCase()} ${split.senderPays}`);
    const { tradeRef } = its;
    // The BitCorn wallet's note goes with its ticket. MetaMask's is kept on its own; without it the payment still goes. Sent
    // again from this form, the payment is the same one, with the note as it is now: an emptied one too. When the first try went
    // after all, though the page heard an error, it gets the newer note: the two are the same to MetaMask and on the chain.
    if (!viaBitcorn && (reference.trim() !== "" || its.noted)) {
      its.noted = true;
      void stablecoinApi.keepNote({ trade_ref: tradeRef, recipient_address: recipient, amount_units: split.senderPays.toString(), note: reference.trim() }).catch(() => {});
    }
    void settle.submit({ ...input, tradeRef });
  }

  // MetaMask, asked for this payment, gave an error that doesn't say whether it went. What is said after that, "Nothing was sent" or "Nothing has
  // left your wallet yet", is about the later try alone. Only where the BitCorn wallet is on: off, this page is as it was.
  const [unclear, setUnclear] = useState<string | null>(null);
  const thisPayment = `${recipient.trim().toLowerCase()} ${split?.senderPays}`;
  useEffect(() => {
    if (bitcorn && step.kind === "error" && !step.notSent) setUnclear(thisPayment);
    // Only when the answer comes, not when the member types.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  // A refusal goes back to the numbers, where it can be put right; one that
  // only asks for another look at them stays on the check screen.
  const refused = step.kind === "error" ? step : null;
  useEffect(() => {
    if (refused && refused.fix !== "see_wallet_fee") setPhase("amount");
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
          earlierTry={unclear === thisPayment ? EARLIER_TRY : undefined}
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
          <i aria-hidden>⚠</i>
          <span tabIndex={-1} data-task-title>{step.message}</span>
        </div>
        {step.mayBeSent ? (
          <>
            <p><strong>Don't send it again</strong> until you've looked for it in your payments.</p>
            <div className="acts">
              <button type="button" className="btn btn-primary btn-lg" onClick={onClose}>Look at my payments</button>
            </div>
          </>
        ) : (
          <>
            {unclear === thisPayment && <p>{EARLIER_TRY}</p>}
            <div className="acts">
              <button type="button" className="btn btn-primary btn-lg" onClick={() => goTo("amount")}>Back to the payment</button>
            </div>
          </>
        )}
      </div>
    );
  }

  if (step.kind === "wrong_chain") {
    return (
      <div ref={rootRef} className="sc-task">
        <div className="mark warn big" role="status">
          <i aria-hidden>⚠</i>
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
  const maybeSent = bitcorn?.inDoubt.find((p) => p.recipient_address.toLowerCase() === recipient.trim().toLowerCase());
  const paidBefore = (
    <>
      {maybeSent && (
        <div className="mark warn">
          <i aria-hidden>⚠</i>
          <span>
            A payment of {formatUsdcGrouped(BigInt(maybeSent.amount_units_raw))} to this address may already have been
            sent. Look for it in your payments before you pay again.
          </span>
        </div>
      )}
      {person ? (
        <div className="mark">
          <i aria-hidden>✓</i>
          <span>You've paid this address {timesPaid(person.times)}. Last time: {formatUsdcGrouped(person.lastUnits)}.</span>
        </div>
      ) : (
        !onItsWay && (
          <div className="mark warn">
            <i aria-hidden>⚠</i>
            <span>You haven't paid this address from this page before. Check it with them, by phone or in person.</span>
          </div>
        )
      )}
      {onItsWay && (
        <div className="mark warn">
          <i aria-hidden>⚠</i>
          <span>A payment of {formatUsdcGrouped(BigInt(onItsWay.amount_units_raw))} to this address is still on its way.</span>
        </div>
      )}
    </>
  );
  const alert = refused && (
    <div className="alert-in red" role="alert">
      <i aria-hidden>✕</i>
      <div>
        {refused.notSent && <strong>{unclear === thisPayment ? "This try wasn't sent" : "Not sent"}</strong>}
        <SupportText message={refused.message} />
        {!refused.notSent && <> Look for this payment in your list before you send it again.</>}
        {refused.notSent && unclear === thisPayment && <> {EARLIER_TRY}</>}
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
      {off && <div className="mark warn" role="status"><i aria-hidden>⚠</i><span>{off}</span></div>}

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
              onChange={(e) => { setRecipient(e.target.value.replace(/\s+/g, "")); setProblem(null); }}
              onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }}
            />
          </div>
          {problem && <Problem>{problem}</Problem>}
          {people.length > 0 && (
            <div>
              <div className="hint">Or choose someone you've paid before</div>
              <ul className="pays ppl">
                {people.map((p) => (
                  <li key={p.address}>
                    <div>
                      <div className="t"><span className="ident">{shortAddress(p.address)}</span></div>
                      <div className="s">
                        Paid {timesPaid(p.times)}. {p.times > 1 && "Last: "}{formatUsdcGrouped(p.lastUnits)}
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
              <span>How much?</span>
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
          {problem && <Problem>{problem}</Problem>}
          {!viaBitcorn && !linkedConnected && link.message && <Problem>{link.message}</Problem>}
          {!viaBitcorn && !isConnected ? (
            <>
              <div className="mark warn">
                <i aria-hidden>⚠</i>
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
                {!viaBitcorn && !linkedConnected && problem && (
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
              {settle.ready ? "Send " : "Checking "}{split ? formatUsdcGrouped(split.senderPays) : ""} USDC
            </button>
          </div>
          {viaBitcorn ? (
            <p>
              Your BitCorn wallet opens next. It shows this address and amount again: check that they are the same
              before you approve. Payments can't be undone. BitCorn pays the network fee.
            </p>
          ) : (
            <p>
              {settle.walletName} opens next. It shows BitCorn's payment contract, not the person you're paying, so
              check the address here. Payments can't be undone.
            </p>
          )}
        </>
      )}
    </form>
  );
}

function Problem({ children }: { children: React.ReactNode }) {
  return (
    <div className="mark warn" role="alert">
      <i aria-hidden>⚠</i>
      <span>{children}</span>
    </div>
  );
}
