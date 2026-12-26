// The warning about a payment that may have gone (unclearTries.ts): what it was,
// from when it can be sent again, and the member's way to say that it didn't go.
// That way isn't offered while the wait has a time, and it starts with a question
// about what the wallet shows, so that a careless tap ends nothing.

import { useState } from "react";
import { formatUsdcExact } from "../contract";
import { shortAddress } from "../submitGuard";
import { canSayNo, isLive, type Hold, type UnclearTry } from "../unclearTries";

/** What the page does with that payment now. */
function nextStep(hold: Hold | null, walletName: string): string {
  switch (hold?.kind) {
    case "wait": {
      const from = new Date(Math.ceil(hold.until / 60_000) * 60_000);
      const time = from.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      return `You can send it again here from ${time}, if it isn't there by then.`;
    }
    case "node_behind":
      return (
        "It takes longer now: your node is behind. You can send it again here " +
        "once the node has caught up, if it isn't there then."
      );
    case "unread":
      return "This page can't check right now whether it went. You can try again in a minute.";
    case "ask":
      return `${walletName} hasn't told this page how it ended. If it didn't go, say so below. You can then send it again here a few minutes later, if it isn't there by then.`;
    case "other_wallet":
      return `It was from wallet ${shortAddress(hold.on.from!)}, which isn't linked now, so it won't show in your history below. Look in that wallet before you send it again.`;
    default:
      return "Check there before you send it again.";
  }
}

export default function EarlierTry({
  tried,
  hold,
  walletName,
  justRefused,
  justEnded,
  onSaidNo,
}: {
  tried: UnclearTry;
  /** Why this payment isn't sent again yet. */
  hold: Hold | null;
  walletName: string;
  /** The member pressed Send, and the wallet wasn't asked. */
  justRefused: boolean;
  /** The message above is about this very try and says where to look. */
  justEnded: boolean;
  onSaidNo: () => void;
}) {
  const live = isLive(tried);
  const elsewhere = hold?.kind === "other_wallet";
  const [asking, setAsking] = useState(justRefused && hold?.kind === "ask");
  const mayAsk = hold?.kind !== "wait" && canSayNo(tried);
  if (justEnded && (live || !hold)) return null;
  return (
    <div className="sub-alert sub-alert-amber" style={{ marginTop: 8 }}>
      <span className="sub-alert-icon" aria-hidden>⚠</span>
      <div className="sub-alert-body">
        {justRefused && "This try sent nothing. "}
        {!justEnded &&
          `An earlier try to send ${formatUsdcExact(BigInt(tried.units))} USDC to ` +
            `${shortAddress(tried.recipient)} (${new Date(tried.asked_at).toLocaleString()}) may have gone. ` +
            (elsewhere ? "" : "It can take a few minutes to show in your history below. ")}
        {nextStep(live && !elsewhere ? null : hold, walletName)}
        {mayAsk && !asking && (
          <div style={{ marginTop: 8 }}>
            <button type="button" className="btn btn-outline btn-sm" onClick={() => setAsking(true)}>
              It didn't go
            </button>
          </div>
        )}
        {mayAsk && asking && (
          <div style={{ marginTop: 8 }}>
            <strong>
              Open {elsewhere ? `wallet ${shortAddress(hold.on.from!)}` : walletName} and look at its activity. Is this payment there, or still waiting for your answer?
            </strong>
            <div style={{ marginTop: 4 }}>One marked failed may still have gone.</div>
            <div className="stablecoin-actions" style={{ marginTop: 8 }}>
              <button type="button" className="btn btn-outline btn-sm" onClick={() => setAsking(false)}>
                Yes, or I'm not sure
              </button>
              <button type="button" className="btn btn-outline btn-sm" onClick={() => { setAsking(false); onSaidNo(); }}>
                No, it didn't go
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
