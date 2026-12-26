// The warning about a payment that may have gone (unclearTries.ts): what it was,
// from when it can be sent again, and the member's way to say whether it went.
// That way isn't offered while the wait has a time, and each answer comes after a
// question, with what a "no" does, so that a careless tap ends nothing.

import { useState } from "react";
import { formatUsdcExact } from "../contract";
import { shortAddress } from "../submitGuard";
import { canSayNo, isLive, noCountsFrom, type Hold, type UnclearTry } from "../unclearTries";

function clock(at: number): string {
  return new Date(Math.ceil(at / 60_000) * 60_000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** Which payment it was: with two invoices of the same amount, only this tells them apart. */
export function nameOf(t: UnclearTry): string {
  return (
    `${formatUsdcExact(BigInt(t.units))} USDC to ${shortAddress(t.recipient)} ` +
    `(${new Date(t.asked_at).toLocaleString()}, ${t.note ? `reference “${t.note}”` : "no reference"})`
  );
}

const OTHERS_CHECKED = "this page checks your other earlier tries before it sends.";
const FEW_MINUTES = "It can take a few minutes to show in your history below. ";

/** What the page does with that payment now. `mayAnswer`: the member can say whether it went.
 *  `asked`: the question about that is open, and says where to look. */
function nextStep(
  tried: UnclearTry,
  hold: Hold | null,
  walletName: string,
  linkedWallet: string,
  mayAnswer: boolean,
  asked: boolean,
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
      return (
        `It was from wallet ${shortAddress(tried.from!)}, which isn't linked now` +
        (shows ? ". " : ", so it won't show in your history below. ") +
        // Not ended: this page's own request, still open there.
        (asked
          ? ""
          : mayAnswer || tried.ended_at === undefined
          ? "Look in that wallet before you send it again."
          : `Look in that wallet. From ${clock(noCountsFrom(tried))} you can say here whether it went.`)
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
  othersHold,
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
  /** The form has another reference than that try had. */
  otherNote: boolean;
  /** Another try may hold this payment too: no answer about this one sends it at once. */
  othersHold: boolean;
  onSaidYes: () => void;
  onSaidNo: () => void;
  onSaidAnother: () => void;
}) {
  const live = isLive(tried);
  const elsewhere = found?.kind === "other_wallet";
  const hold = live && !elsewhere ? null : found;
  // Without a hold a Send checks by itself, which is better than the member's word.
  const mayAnswer = hold !== null && hold.kind !== "wait" && canSayNo(tried);
  const [asking, setAsking] = useState<"went" | "another" | null>(
    justRefused && !otherNote && mayAnswer && (elsewhere || hold.kind === "ask") ? "went" : null,
  );
  if (justEnded && (live || !hold)) return null;
  const where = elsewhere ? `wallet ${shortAddress(tried.from!)}` : walletName;
  const mayStillShow = hold === null || hold.kind === "wait";
  return (
    <div className="sub-alert sub-alert-amber" style={{ marginTop: 8 }}>
      <span className="sub-alert-icon" aria-hidden>⚠</span>
      <div className="sub-alert-body">
        {justRefused && "This try sent no USDC. "}
        {(!justEnded || asking) &&
          `An earlier try to send ${nameOf(tried)} may have gone. ` + (mayStillShow ? FEW_MINUTES : "")}
        {nextStep(tried, hold, walletName, linkedWallet, mayAnswer, asking === "went")}
        {!asking && (mayAnswer || otherNote) && (
          <div className="stablecoin-actions" style={{ marginTop: 8 }}>
            {mayAnswer && (
              <button type="button" className="btn btn-outline btn-sm" onClick={() => setAsking("went")}>
                I've looked in {elsewhere ? "that wallet" : walletName}
              </button>
            )}
            {otherNote && (
              <button type="button" className="btn btn-outline btn-sm" onClick={() => setAsking("another")}>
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
              ? `If you say no and send it again, ${OTHERS_CHECKED} If that one did go, you pay twice.`
              : "If you say no and send it again, it goes at once. If the first one did go, you pay twice."}
          </Question>
        )}
        {asking === "another" && (
          <Question
            ask="Is this payment for something else than the earlier one?"
            answers={[
              [othersHold ? "Yes, it's another one" : "Yes, send it now", onSaidAnother],
              ["No, it's the same one", () => setAsking(null)],
            ]}
          >
            If you only changed the reference, it is the same payment, and you could pay twice.
            {othersHold && ` If you say yes, ${OTHERS_CHECKED}`}
          </Question>
        )}
      </div>
    </div>
  );
}

function Question({
  ask,
  answers,
  children,
}: {
  ask: string;
  answers: [label: string, onAnswer: () => void][];
  children: React.ReactNode;
}) {
  return (
    <div style={{ marginTop: 8 }}>
      <strong>{ask}</strong>
      <div style={{ marginTop: 4 }}>{children}</div>
      <div className="stablecoin-actions" style={{ marginTop: 8 }}>
        {answers.map(([label, onAnswer]) => (
          <button key={label} type="button" className="btn btn-outline btn-sm" onClick={onAnswer}>
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}
