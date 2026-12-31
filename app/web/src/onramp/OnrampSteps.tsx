// The parts of a Coinbase purchase that every buy button shows the same way:
// the address with the link to Coinbase, and the line that says what happened.

import { useId, type MouseEvent, type ReactNode } from "react";
import SupportText from "../stablecoin/components/SupportText";
import type { OnrampSession, OnrampState } from "./onrampSession";
import { Icon } from "../components/icons";

/** After the first click: where the money goes, then the link that leaves. */
export function ReadyStep({
  session,
  lead,
  check,
  onFollow,
  onCancel,
}: {
  session: OnrampSession;
  lead: ReactNode;
  /** What to know before leaving: what to compare the address with, or when it arrives. */
  check?: ReactNode;
  onFollow: (event: MouseEvent) => void;
  onCancel: () => void;
}) {
  const about = useId();
  return (
    <>
      {/* Read out with the link, which takes focus when this appears. */}
      <div id={about} className="onramp-destination">
        <p>{lead}</p>
        <p><code className="stablecoin-mini-address">{session.wallet_address}</code></p>
        {check && <p>{check}</p>}
      </div>
      <div className="stablecoin-actions">
        <a
          className="btn btn-primary"
          href={session.url}
          target="_blank"
          rel="noopener noreferrer"
          aria-describedby={about}
          data-onramp-next
          onClick={onFollow}
        >
          Continue to Coinbase
        </a>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </>
  );
}

/** Always mounted: a screen reader only announces changes inside a region that
 *  was already there. */
export function OnrampNotice<A extends string>({
  state,
  opened,
}: {
  state: OnrampState<A, OnrampSession>;
  opened: (asset: A) => ReactNode;
}) {
  return (
    <>
      <div role="status">
        {state.kind === "opened" && <p>Coinbase opened in a new tab. {opened(state.asset)}</p>}
        {state.kind === "expired" && <p>That Coinbase link has expired. If you already bought, it's on its way. If not, start again.</p>}
      </div>
      <div role="alert">
        {state.kind === "error" && (
          <div className="sub-alert sub-alert-amber">
            <span className="sub-alert-icon" aria-hidden><Icon name="warn" /></span>
            <div className="sub-alert-body"><SupportText message={state.message} /></div>
          </div>
        )}
      </div>
    </>
  );
}
