// The warning about a payment that may have gone: what it was, from when it can be
// sent again, and the member's way to say whether it went. That way isn't offered
// while the wait has a time, and each answer comes after a question, with what a
// "no" does, so that a careless tap ends nothing.
//
// EarlierTry is about one MetaMask was asked for in this browser (unclearTries.ts), on
// MetaMask's form and on the BitCorn wallet's. PaidElsewhere is about one that another
// wallet of the member's paid, or may have (twoWallets.ts), on either form.

import { useState, type ReactNode } from "react";
import { shortAddress, withCapitals } from "../address";
import { basescanTxUrl, dollars, formatUsdcGrouped } from "../contract";
import { lastAt, PATIENCE, readLater, type Elsewhere, type OthersRead } from "../twoWallets";
import { canSayNo, isLive, noCountsFrom, type Hold, type UnclearTry } from "../unclearTries";
import { dayOf } from "../useBlockTimes";
import { DEFAULT_CHAIN } from "../wagmi";
import { Icon } from "../../components/icons";

/** On the BitCorn wallet's page amounts are in dollars, and its payments aren't MetaMask's. */
export type On = "metamask" | "bitcorn";

function clock(at: number): string {
  return new Date(Math.ceil(at / 60_000) * 60_000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** Which payment it was: with two invoices of the same amount, only this tells them apart. */
export function nameOf(t: UnclearTry, on: On = "metamask"): string {
  const units = BigInt(t.units);
  return (
    `${on === "bitcorn" ? dollars(units) : `${formatUsdcGrouped(units)} USDC`} to ${shortAddress(on === "bitcorn" ? withCapitals(t.recipient) : t.recipient)} ` +
    `(${new Date(t.asked_at).toLocaleString()}, ${t.note ? `note “${t.note}”` : "no note"})`
  );
}

const OTHERS_CHECKED = "this page checks your other earlier tries before it sends.";
const SAME_BILL = "With BitCorn's fee, that can be this same bill. ";
const FEW_MINUTES = "It can take a few minutes to show in your payments. ";

/** What the page does with that payment now. `mayAnswer`: the member can say whether it went.
 *  `asked`: the question about that is open, and says where to look. */
function nextStep(
  tried: UnclearTry,
  hold: Hold | null,
  walletName: string,
  linkedWallet: string,
  mayAnswer: boolean,
  asked: boolean,
  on: On,
): string {
  const orLook = mayAnswer && !asked ? ` If you can't wait, look in ${walletName}.` : "";
  switch (hold?.kind) {
    case "wait":
      return `If it isn't there by ${clock(hold.until)}, you can try again here. This page checks first whether it went.`;
    case "node_behind":
      return `Your node is behind, so it takes longer now. You can try again here once the node has caught up.${orLook}`;
    case "unread":
      return `This page can't check right now whether it went. You can try again in a minute.${orLook}`;
    case "ask":
      return `This page can't tell whether it went.${asked ? "" : ` Look in ${walletName} before you send it again.`}`;
    case "other_wallet": {
      // Paid to the wallet that is linked now, it does show there, as received.
      const shows = tried.recipient === linkedWallet.toLowerCase();
      const there = on === "bitcorn" ? "MetaMask" : "that wallet";
      return (
        (on === "bitcorn"
          ? `It was from MetaMask${tried.from ? ` (${shortAddress(withCapitals(tried.from))})` : ""}`
          : `It was from wallet ${shortAddress(tried.from!)}, which isn't linked now`) +
        (shows ? ". " : ", so it won't show in your payments here. ") +
        // Not ended: this page's own request, still open there.
        (asked
          ? ""
          : mayAnswer || tried.ended_at === undefined
          ? `Look in ${there} before you ${on === "bitcorn" ? "pay" : "send"} it again.`
          : `Look in ${there}. From ${clock(noCountsFrom(tried))} you can say here whether it went.`)
      );
    }
    default:
      return "Check there before you send it again.";
  }
}

export default function EarlierTry({
  tried,
  hold: found,
  linkedWallet,
  walletName,
  justRefused,
  justEnded,
  otherNote,
  otherAmount = false,
  othersHold,
  on = "metamask",
  onSaidYes,
  onSaidNo,
  onSaidAnother,
}: {
  tried: UnclearTry;
  /** Why this payment isn't sent again yet. */
  hold: Hold | null;
  linkedWallet: string;
  walletName: string;
  /** The member pressed Send, and the wallet wasn't asked. */
  justRefused: boolean;
  /** The message above is about this very try and says where to look. */
  justEnded: boolean;
  /** The form has another note than that try had. */
  otherNote: boolean;
  /** The form comes to another amount than that try did, by no more than BitCorn's fee can make of one bill. */
  otherAmount?: boolean;
  /** Another try may hold this payment too: no answer about this one sends it at once. */
  othersHold: boolean;
  on?: On;
  onSaidYes: () => void;
  onSaidNo: () => void;
  onSaidAnother: () => void;
}) {
  const live = isLive(tried);
  const elsewhere = found?.kind === "other_wallet";
  const hold = live && !elsewhere ? null : found;
  // Without a hold a Send checks by itself, which is better than the member's word.
  const mayAnswer = hold !== null && hold.kind !== "wait" && canSayNo(tried);
  const canBeAnother = otherNote || otherAmount;
  const [asking, setAsking] = useState<"went" | "another" | null>(
    justRefused && !canBeAnother && mayAnswer && (elsewhere || hold.kind === "ask") ? "went" : null,
  );
  if (justEnded && (live || !hold)) return null;
  // On the BitCorn wallet's page the wallet opens only by a tap on Pay, so no answer sends anything by itself.
  const bitcorn = on === "bitcorn";
  const where = elsewhere && !bitcorn ? `wallet ${shortAddress(tried.from!)}` : walletName;
  const mayStillShow = hold === null || hold.kind === "wait";
  return (
    <Warning about={tried.id}>
      {justRefused && "This try sent no USDC. "}
      {(!justEnded || asking) &&
        `An earlier try to send ${nameOf(tried, on)} may have gone. ` + (otherAmount ? SAME_BILL : "") + (mayStillShow ? FEW_MINUTES : "")}
      {nextStep(tried, hold, walletName, linkedWallet, mayAnswer, asking === "went", on)}
      {!asking && (mayAnswer || canBeAnother) && (
        <div className="acts">
          {mayAnswer && (
            <button type="button" className="btn btn-outline" onClick={() => setAsking("went")}>
              I've looked in {elsewhere && !bitcorn ? "that wallet" : walletName}
            </button>
          )}
          {canBeAnother && (
            <button type="button" className="btn btn-outline" onClick={() => setAsking("another")}>
              This is another payment
            </button>
          )}
        </div>
      )}
      {asking === "went" && mayAnswer && (
        <Question
          ask={`Open ${where} and look at its activity. Is that earlier payment there?`}
          answers={[
            ["Yes, it's there", onSaidYes],
            ["No, it didn't go", onSaidNo],
            ["I'm not sure", () => setAsking(null)],
          ]}
        >
          {tried.ended_at === undefined && "If it still waits there for your answer, answer it there first. "}
          One marked failed may still have gone. If you can't tell, ask the person you paid.{" "}
          {tried.ended_at === undefined
            ? "If you say no, you can try again here a few minutes later. This page may then ask you again."
            : othersHold
            ? `If you say no and ${bitcorn ? "pay" : "send"} it again, ${bitcorn ? "this page asks about your other earlier tries first." : OTHERS_CHECKED} If that one did go, you pay twice.`
            : `If you say no and ${bitcorn ? "pay it again, you only have to approve it in your wallet" : "send it again, it goes at once"}. If the first one did go, you pay twice.`}
        </Question>
      )}
      {asking === "another" && (
        <AnotherPayment goesNow={!othersHold && !bitcorn} onYes={onSaidAnother} onNo={() => setAsking(null)}>
          {otherAmount ? "If it is for the same thing, you could pay twice." : "If you only changed the note, it is the same payment, and you could pay twice."}
          {othersHold && ` If you say yes, ${bitcorn ? "this page asks about your other earlier tries first." : OTHERS_CHECKED}`}
        </AnotherPayment>
      )}
    </Warning>
  );
}

/** What another wallet paid, or may have paid, in words: "You paid $100.26 to 0x90F7…b906 with your BitCorn wallet (…)". Whether it went comes after. */
function byAnother(p: Elsewhere, on: On): string {
  const [amount, to] = on === "bitcorn" ? [dollars(p.units), shortAddress(withCapitals(p.recipient))] : [`${formatUsdcGrouped(p.units)} USDC`, shortAddress(p.recipient)];
  // On the BitCorn wallet's page another BitCorn wallet is meant, and on MetaMask's another MetaMask account.
  const wallet = p.wallet === null ? "" : ` (${shortAddress(on === "bitcorn" ? withCapitals(p.wallet) : p.wallet)})`;
  const which = p.by === "bitcorn" ? (on === "bitcorn" ? `the BitCorn wallet you had linked before${wallet}` : "your BitCorn wallet") : on === "bitcorn" ? `MetaMask${wallet}` : `the wallet you had linked before${wallet}`;
  const read = readLater(p);
  const when = [p.at === null ? "" : new Date(p.at).toLocaleString(), read === null ? "" : `on the network by ${new Date(read).toLocaleString()}`, p.moved ? "" : p.note ? `note “${p.note}”` : p.at === null ? "" : "no note"].filter(Boolean).join(", ");
  // Your node was only told of it: that isn't the member's own knowledge, nor the network's.
  const did = p.state === "sent" ? `${p.told ? "Your node was told that you" : "You"} sent ${amount} to ${to}, from ${which}` : p.moved ? (p.state === "went" ? `You moved ${amount} to ${to}, out of ${which}` : `You asked ${which} to move ${amount} to ${to}`) : p.state === "went" ? `You paid ${amount} to ${to}, from ${which}` : `You asked ${which} to pay ${amount} to ${to}`;
  return `${did}${when && ` (${when})`}`;
}

/** With several, the member has to see each: of two equal bills the first one told of can be the other one, and the one being paid now further down. */
const SHOWN = 6;
function inShort(p: Elsewhere, on: On): string {
  const at = lastAt(p);
  return [on === "bitcorn" ? dollars(p.units) : `${formatUsdcGrouped(p.units)} USDC`, at === null ? "" : dayOf(at), p.moved ? "money you moved" : p.note ? `note “${p.note}”` : "no note", p.state === "went" ? "" : p.state === "sent" ? "not confirmed yet" : "may have gone"].filter(Boolean).join(", ");
}

/** This same bill was paid by another wallet of the member's, or may have been (twoWallets.ts). Held alike: what is known of the first one only changes the words. One question for all of them. */
export function PaidElsewhere({ payments, on = "metamask", justRefused, othersHold, onLook, onSaidAnother }: {
  /** The surest first. */
  payments: readonly Elsewhere[];
  on?: On;
  /** The member pressed Send, and the wallet wasn't asked. */
  justRefused: boolean;
  /** Something else holds this payment too: the answer sends nothing at once. */
  othersHold: boolean;
  /** Close, and look at the payments: the row there can ask the wallet, or be taken off. */
  onLook: () => void;
  onSaidAnother: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const [payment, ...more] = payments;
  const { state } = payment;
  const latest = Math.max(...more.map((p) => lastAt(p) ?? 0));
  const inDoubt = more.filter((p) => p.state === "maybe").length;
  return (
    <Warning about={payment.key}>
      {justRefused && "This try sent no USDC. "}
      {byAnother(payment, on)}{state === "sent" ? ". It isn't confirmed yet" : `, and it ${state === "went" ? "went" : "may have gone"}`}. {payment.moved ? "" : SAME_BILL}
      {more.length > 0 && <>{`There ${more.length === 1 ? "is 1 more" : `are ${more.length} more`} like it from your other wallets${latest > 0 ? `, the last on ${dayOf(latest)}` : ""}. ${inDoubt > 0 && state !== "maybe" ? `Of those, ${inDoubt} may have gone: look at the top of your payments. ` : ""}`}
        <ul className="hint">
          {more.slice(0, SHOWN).map((p) => <li key={p.key}>{inShort(p, on)}</li>)}
          {more.length > SHOWN && <li>and {more.length - SHOWN} more</li>}
        </ul>
      </>}
      {state === "maybe" ? "Settle that one first: it is at the top of your payments." : `${more.length > 0 ? "If one of them is this bill" : "If it is"}, don't ${on === "bitcorn" ? "pay" : "send"} it again${state === "sent" ? " unless you know that it failed or was cancelled" : ""}.`}
      {payment.txHash && <> <a className="txt" href={basescanTxUrl(DEFAULT_CHAIN.id, payment.txHash)} target="_blank" rel="noopener noreferrer">See it on BaseScan&nbsp;↗</a></>}
      {!asking && (
        <div className="acts">
          {(state === "maybe" || inDoubt > 0) && <button type="button" className="btn btn-primary" onClick={onLook}>Look at my payments</button>}
          <button type="button" className="btn btn-outline" onClick={() => setAsking(true)}>This is another payment</button>
        </div>
      )}
      {asking && (
        <AnotherPayment many={more.length > 0} goesNow={!othersHold && on !== "bitcorn"} onYes={onSaidAnother} onNo={() => setAsking(false)}>
          {state === "went" ? "If it is for the same thing, you pay twice." : "If it is for the same thing, you could pay twice."}
        </AnotherPayment>
      )}
    </Warning>
  );
}

/** "on Dec 28 at 3:12 PM", or "by" then, when only the node's reading of it is known. */
const onOrBy = (p: Elsewhere): string => {
  const at = lastAt(p);
  return at === null ? "" : ` ${p.at === null ? "by" : "on"} ${dayOf(at)} at ${new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
};
/** This very wallet has paid the same bill in the last days (`paidBefore`). A warning and no question: the button stays as it is. In the words of the wallet's own window. */
export function PaidBefore({ payments: [last, ...more] }: { /** The surest first, never none. */ payments: readonly Elsewhere[] }) {
  const paid = `${last.told ? "Your node was told that you sent" : last.moved ? "You already moved" : "You already paid"} ${dollars(last.units)} to this address${onOrBy(last)}${last.moved ? "" : last.note ? ` (note “${last.note}”)` : " (no note)"}`;
  return (
    <div className="alert-in amber" role="status" data-paid-before={last.key}>
      <i aria-hidden><Icon name="warn" /></i>
      <div>
        <strong>{paid}{last.told ? ". It isn't confirmed yet." : ", and it went."}</strong>{" "}
        {more.length > 0 && <>{more.length === 1 ? "There is 1 more like it:" : `There are ${more.length} more like it:`}
          <ul className="hint">
            {more.slice(0, SHOWN).map((p) => <li key={p.key}>{inShort(p, "bitcorn")}</li>)}
            {more.length > SHOWN && <li>and {more.length - SHOWN} more</li>}
          </ul>
        </>}
        {more.length > 0 ? "If one of them is this bill" : "If this is the same bill"}, don't pay it again.
        {last.txHash && <> <a className="txt" href={basescanTxUrl(DEFAULT_CHAIN.id, last.txHash)} target="_blank" rel="noopener noreferrer">See it on BaseScan&nbsp;↗</a></>}
      </div>
    </div>
  );
}

/** This page never read what the member's other wallets paid, so nobody knows whether this bill is among it (twoWallets.ts). */
export function OthersNotRead({ others, on = "metamask", justRefused, onTryAgain, onSaidNotPaid }: { others: OthersRead; on?: On; justRefused: boolean; onTryAgain: () => void; onSaidNotPaid: () => void }) {
  const [asking, setAsking] = useState(false);
  return (
    <Warning about="unread">
      {justRefused && "This try sent no USDC. "}
      We can't check right now whether another wallet of yours has paid this bill. This page keeps trying.
      {!asking && (
        <div className="acts">
          <button type="button" className="btn btn-primary" onClick={onTryAgain}>Try again</button>
          {others.fails >= PATIENCE && <button type="button" className="btn btn-outline" onClick={() => setAsking(true)}>I've looked myself</button>}
        </div>
      )}
      {asking && (
        <Question
          ask={`Look in ${on === "bitcorn" ? "MetaMask" : "your BitCorn wallet"}, and in any other wallet you've used here. Is this bill paid already?`}
          answers={[[on === "bitcorn" ? "No, it isn't paid" : "No, send it now", onSaidNotPaid], ["Yes, or I'm not sure", () => setAsking(false)]]}
        >
          If one of them has paid it, you pay twice.
        </Question>
      )}
    </Warning>
  );
}

function Warning({ about, children }: { /** Of which payment, for the checks. */ about: string; children: ReactNode }) {
  return (
    <div className="alert-in amber" role="status" data-earlier={about}>
      <i aria-hidden><Icon name="warn" /></i>
      <div>{children}</div>
    </div>
  );
}

function AnotherPayment({ many = false, goesNow, onYes, onNo, children }: { many?: boolean; goesNow: boolean; onYes: () => void; onNo: () => void; children: ReactNode }) {
  return (
    <Question
      ask={`Is this payment for something else than the earlier one${many ? "s" : ""}?`}
      answers={[
        [goesNow ? "Yes, send it now" : "Yes, it's another one", onYes],
        [many ? "No, it's one of them" : "No, it's the same one", onNo],
      ]}
    >
      {children}
    </Question>
  );
}

function Question({
  ask,
  answers,
  children,
}: {
  ask: string;
  answers: [label: string, onAnswer: () => void][];
  children: ReactNode;
}) {
  return (
    <div className="f" style={{ marginTop: 12 }}>
      <strong>{ask}</strong>
      <div>{children}</div>
      <div className="acts">
        {answers.map(([label, onAnswer]) => (
          <button key={label} type="button" className="btn btn-outline" onClick={onAnswer}>
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}
