// The warning about a payment that may have gone (unclearTries.ts): what it was,
// from when it can be sent again, and the member's way to put it away. That way
// starts with a question about what the wallet shows, so that a careless tap
// doesn't open the wallet for the same payment again.

import { useState } from "react";
import { formatUsdcExact } from "../contract";
import { shortAddress } from "../submitGuard";
import { isLive, type Hold, type UnclearTry } from "../unclearTries";

/** What the page does with the same payment now. */
function nextStep(hold: Hold | null, walletName: string): string {
  switch (hold?.kind) {
    case "wait": {
      const from = new Date(Math.ceil(hold.until / 60_000) * 60_000);
      const time = from.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      return `You can send it again here from ${time}, if it isn't there by then.`;
    }
    case "node_behind":
      return (
        "It takes longer now, because your node is behind or not answering. You can send it again " +
        "here once the node has caught up, if it isn't there then."
      );
    case "ask":
      return `${walletName} hasn't told this page how it ended. You can send it again here once you've said below that it didn't go.`;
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
  onPutAway,
}: {
  tried: UnclearTry;
  /** Why this payment, still in the form, isn't sent again yet. */
  hold: Hold | null;
  walletName: string;
  /** The member pressed Send, and the wallet wasn't asked. */
  justRefused: boolean;
  /** The message above is about this very try and says where to look. */
  justEnded: boolean;
  onPutAway: () => void;
}) {
  const live = isLive(tried);
  const [asking, setAsking] = useState(justRefused && hold?.kind === "ask");
  if (justEnded && (live || tried.went || !hold)) return null;
  return (
    <div className="sub-alert sub-alert-amber" style={{ marginTop: 8 }}>
      <span className="sub-alert-icon" aria-hidden>⚠</span>
      <div className="sub-alert-body">
        {justRefused && "This try sent nothing. "}
        {!justEnded &&
          `An earlier try to send ${formatUsdcExact(BigInt(tried.units))} USDC to ` +
            `${shortAddress(tried.recipient)} (${new Date(tried.asked_at).toLocaleString()}) may have gone. ` +
            `It can take a few minutes to show in your history below. `}
        {nextStep(live ? null : hold, walletName)}
        {!live && !asking && (
          <div style={{ marginTop: 8 }}>
            <button type="button" className="btn btn-outline btn-sm" onClick={() => setAsking(true)}>
              It didn't go
            </button>
          </div>
        )}
        {!live && asking && (
          <div style={{ marginTop: 8 }}>
            <strong>
              Open {walletName} and look at its activity. Is this payment there, or still waiting for your answer?
            </strong>
            <div style={{ marginTop: 4 }}>One marked failed or cancelled didn't go.</div>
            <div className="stablecoin-actions" style={{ marginTop: 8 }}>
              <button type="button" className="btn btn-outline btn-sm" onClick={() => setAsking(false)}>
                Yes, or I'm not sure
              </button>
              <button type="button" className="btn btn-outline btn-sm" onClick={onPutAway}>
                No, it didn't go
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
