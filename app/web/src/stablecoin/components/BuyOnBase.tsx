// BuyOnBase: "Add USDC", through Coinbase, sent to the linked wallet.
//
// Two clicks on purpose (onramp/onrampSession.ts). The API picks the
// destination from its database and returns it, and the member leaves for
// Coinbase only after the page has shown that address in full: anyone on the
// member's network can link a wallet, so the member checks it before paying.
// The page's "Add USDC" button is the first click (`startNow`).
//
// A wallet that isn't connected in this browser is asked about first (WhoseWallet.tsx); "It's mine, continue" goes on
// to the page's own check of the address. Not the BitCorn wallet: it has its own page, and the member is sent there to
// compare (`walletUrl`).

import { useEffect, useRef } from "react";
import { stablecoinApi } from "../client";
import { OnrampNotice } from "../../onramp/OnrampSteps";
import { useOnrampSession } from "../../onramp/onrampSession";
import { withCapitals } from "../address";
import AddressInFours from "./AddressInFours";
import WhoseWallet, { useWhoseWallet } from "./WhoseWallet";

interface Props {
  walletAddress: string;
  disabled: boolean;
  /** Ask for the Coinbase page as soon as this shows. */
  startNow?: boolean;
  /** Where the member can see this address again before they pay: "your MetaMask" when not said. */
  walletName?: string;
  /** The BitCorn wallet's own page, where the member can see the address without leaving this one. */
  walletUrl?: string;
  /** The BitCorn wallet's page says "Add money". */
  title?: string;
  /** Write the address with its capitals, as the BitCorn wallet does. */
  capitals?: boolean;
  /** Go to where another wallet is linked. */
  onUseAnother?: () => void;
  onClose?: () => void;
}

/**
 * Keyed on the linked wallet: a Coinbase page delivers to the wallet that was
 * linked when it was made, so replacing the wallet drops one still on offer.
 */
export default function BuyOnBase(props: Props) {
  return <BuyPanel key={props.walletAddress.toLowerCase()} {...props} />;
}

function BuyPanel({ walletAddress, disabled, startNow = false, walletName = "your MetaMask", walletUrl, title = "Add USDC", capitals = false, onUseAnother, onClose }: Props) {
  const { state, rootRef, start, cancel, follow } = useOnrampSession(stablecoinApi.createOnrampSession);
  // Where it goes by the node's own word, once there is one: another wallet may have been linked a moment ago.
  const goesTo = state.kind === "ready" ? state.session.wallet_address : walletAddress;
  const whose = useWhoseWallet(goesTo);
  const ask = !walletUrl && !whose.theirs && state.kind !== "opened";
  // In a timer, so React's development double mount starts one request, not two.
  const started = useRef(false);
  useEffect(() => {
    if (!startNow || disabled || ask || started.current) return;
    const id = setTimeout(() => { started.current = true; void start("USDC"); });
    return () => clearTimeout(id);
    // Once: when the panel opens, or when the question is answered.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ask]);
  const loading = state.kind === "loading";
  const head = (
    <div className="task-h">
      <h2 tabIndex={-1} data-task-title>{title}</h2>
      {(ask || state.kind !== "ready") && onClose && (
        <button type="button" className="txt" onClick={onClose}>Close</button>
      )}
    </div>
  );
  if (ask) {
    return (
      <div className="sc-task" ref={rootRef}>
        {head}
        <WhoseWallet whose={whose} goesTo="This USDC would go to a wallet that isn't connected in this browser:" onUseAnother={onUseAnother} />
      </div>
    );
  }
  return (
    <div className="sc-task" ref={rootRef}>
      {head}
      {state.kind === "ready" ? (
        <>
          <p>You buy from Coinbase, with your own Coinbase account. It sends the USDC to your wallet:</p>
          <AddressInFours address={capitals ? withCapitals(state.session.wallet_address) : state.session.wallet_address} label="Your wallet address" boxed />
          {walletUrl ? (
            // All of it: a look-alike address has the same first and last characters.
            <p id="sc-buy-check">
              Before you go on, open your wallet's own page,{" "}
              <a href={walletUrl} target="_blank" rel="noopener noreferrer">{new URL(walletUrl).host}&nbsp;↗</a>, and check that all
              of this address is the same there. If it isn't, stop and call BitCorn.
            </p>
          ) : (
            <p id="sc-buy-check">Check that this is the address in {walletName} before you go on.</p>
          )}
        </>
      ) : (
        state.kind !== "opened" && (
          <p>You buy from Coinbase, with your own Coinbase account. It sends the USDC to your wallet.</p>
        )
      )}
      {state.kind !== "opened" && (
        <p className="hint">Coinbase shows its own fee before you pay. The first time, it may ask you to verify your identity.</p>
      )}
      <OnrampNotice state={state} opened={() => "Your USDC shows in your balance here soon after Coinbase sends it."} />
      <div className="acts">
        {state.kind === "ready" ? (
          <>
            <a
              className="btn btn-primary btn-lg"
              href={state.session.url}
              target="_blank"
              rel="noopener noreferrer"
              aria-describedby="sc-buy-check"
              data-onramp-next
              onClick={follow}
            >
              Continue to Coinbase&nbsp;↗
            </a>
            <button type="button" className="btn btn-ghost" onClick={() => { cancel(); onClose?.(); }}>Cancel</button>
          </>
        ) : (
          <button
            type="button"
            className={state.kind === "opened" ? "btn btn-outline btn-lg" : "btn btn-primary btn-lg"}
            disabled={disabled || loading}
            data-onramp-next
            onClick={() => void start("USDC")}
          >
            {loading ? "Opening…" : state.kind === "opened" ? "Add more" : "Continue"}
          </button>
        )}
      </div>
    </div>
  );
}
