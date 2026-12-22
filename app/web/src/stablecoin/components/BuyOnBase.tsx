// BuyOnBase — buy USDC (or ETH, for the network fee) through Coinbase, sent to
// the linked wallet.
//
// Two clicks on purpose (onramp/onrampSession.ts). The API picks the
// destination from its database and returns it, and the member leaves for
// Coinbase only after the page has shown that address in full: anyone on the
// member's network can link a wallet, so the member checks it before paying.

import { stablecoinApi, type OnrampAsset } from "../client";
import { OnrampNotice, ReadyStep } from "../../onramp/OnrampSteps";
import { useOnrampSession } from "../../onramp/onrampSession";

const PANEL_ID = "buy-on-base";

/** Take the member to the button that buys `asset`, or to the panel when a
 *  purchase is already under way there. */
export function goToBuy(asset: OnrampAsset): void {
  const panel = document.getElementById(PANEL_ID);
  const button = panel?.querySelector<HTMLElement>(`[data-buy="${asset}"]:not(:disabled)`);
  panel?.scrollIntoView({ block: "center" });
  (button ?? panel)?.focus({ preventScroll: true });
}

/**
 * Keyed on the linked wallet: a Coinbase page delivers to the wallet that was
 * linked when it was made, so replacing the wallet drops one still on offer.
 */
export default function BuyOnBase({ walletAddress, disabled }: { walletAddress: string; disabled: boolean }) {
  return <BuyPanel key={walletAddress.toLowerCase()} disabled={disabled} />;
}

const BUTTONS: Array<{ asset: OnrampAsset; label: string; className: string }> = [
  { asset: "USDC", label: "Buy USDC", className: "btn btn-primary" },
  { asset: "ETH", label: "Buy ETH for fees", className: "btn btn-outline" },
];

function BuyPanel({ disabled }: { disabled: boolean }) {
  const { state, rootRef, start, cancel, follow } = useOnrampSession(stablecoinApi.createOnrampSession);
  const loading = state.kind === "loading";
  // The button to come back to: the one that started this purchase.
  const last = state.kind === "idle" ? "USDC" : state.asset;
  return (
    <section className="panel ops" id={PANEL_ID} tabIndex={-1} aria-label="Buy USDC">
      <header className="panel-header">
        <div className="panel-title">
          <span className="icon">+</span>
          <h2>Buy USDC</h2>
        </div>
      </header>
      <div className="panel-body" ref={rootRef}>
        {state.kind === "ready" ? (
          <ReadyStep
            session={state.session}
            lead={<>Coinbase will send your {state.session.asset} on Base to your linked wallet:</>}
            check="Check that this is your wallet's address before you go on."
            onFollow={follow}
            onCancel={cancel}
          />
        ) : (
          <p>
            Buy with your Coinbase account, sent straight to your linked wallet. You also need a
            little ETH on Base to pay the network fee when you send.
          </p>
        )}
        <OnrampNotice
          state={state}
          opened={(asset) =>
            asset === "USDC"
              ? "Your USDC shows in your balance here soon after Coinbase sends it."
              : "Your ETH shows in your wallet once Coinbase sends it."
          }
        />
        {state.kind !== "ready" && (
          <div className="stablecoin-actions" style={{ marginTop: 12 }}>
            {BUTTONS.map(({ asset, label, className }) => (
              <button
                key={asset}
                type="button"
                className={className}
                disabled={disabled || loading}
                data-buy={asset}
                data-onramp-next={asset === last ? "" : undefined}
                onClick={() => void start(asset)}
              >
                {loading && state.asset === asset ? "Opening…" : label}
              </button>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
