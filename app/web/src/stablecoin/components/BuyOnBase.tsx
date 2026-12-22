// BuyOnBase — buy USDC (or ETH, for the network fee) through Coinbase, sent to
// the linked wallet.
//
// Two clicks on purpose. The first asks the API for a Coinbase page; the API
// picks the destination from its database and returns it. The second leaves for
// Coinbase, and only after the page has shown that address in full: anyone on
// the member's network can link a wallet, so the member checks it before paying.

import { useEffect, useState } from "react";
import { stablecoinApi, type OnrampAsset, type OnrampSessionResponse } from "../client";

/** Coinbase's page works for 5 minutes; stop offering it a little before. */
const SESSION_USABLE_MS = 4.5 * 60_000;

type BuyState =
  | { kind: "idle" }
  | { kind: "loading"; asset: OnrampAsset }
  | { kind: "ready"; session: OnrampSessionResponse }
  | { kind: "opened"; asset: OnrampAsset }
  | { kind: "expired" }
  | { kind: "error"; message: string };

export default function BuyOnBase({ disabled }: { disabled: boolean }) {
  const [state, setState] = useState<BuyState>({ kind: "idle" });

  useEffect(() => {
    if (state.kind !== "ready") return;
    const id = setTimeout(() => setState({ kind: "expired" }), SESSION_USABLE_MS);
    return () => clearTimeout(id);
  }, [state]);

  async function start(asset: OnrampAsset) {
    setState({ kind: "loading", asset });
    try {
      setState({ kind: "ready", session: await stablecoinApi.createOnrampSession(asset) });
    } catch (err) {
      const detail = (err as { detail?: string }).detail;
      setState({
        kind: "error",
        message: detail ?? "Couldn't reach your node. Nothing was bought. Try again in a minute.",
      });
    }
  }

  const loading = state.kind === "loading";
  return (
    <section className="panel ops">
      <header className="panel-header">
        <div className="panel-title">
          <span className="icon">+</span>
          <h2>Buy USDC</h2>
        </div>
      </header>
      <div className="panel-body">
        {state.kind === "ready" ? (
          <>
            <p>
              Coinbase will send your {state.session.asset} on Base to your linked wallet:
            </p>
            <p>
              <code className="stablecoin-mini-address" style={{ wordBreak: "break-all" }}>
                {state.session.wallet_address}
              </code>
            </p>
            <p>Check that this is your wallet's address before you go on.</p>
            <div className="stablecoin-actions" style={{ marginTop: 12 }}>
              <a
                className="btn btn-primary"
                href={state.session.url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => setState({ kind: "opened", asset: state.session.asset })}
              >
                Continue to Coinbase
              </a>
              <button className="btn btn-ghost btn-sm" onClick={() => setState({ kind: "idle" })}>
                Cancel
              </button>
            </div>
          </>
        ) : (
          <>
            <p>
              Buy with your Coinbase account, sent straight to your linked wallet. You also need a
              little ETH on Base to pay the network fee when you send.
            </p>
            {state.kind === "opened" && (
              <p>
                Coinbase opened in a new tab.{" "}
                {state.asset === "USDC"
                  ? "Your USDC shows in your balance here soon after Coinbase sends it."
                  : "Your ETH shows in your wallet once Coinbase sends it."}
              </p>
            )}
            {state.kind === "expired" && <p>That Coinbase page expired. Start again below.</p>}
            {state.kind === "error" && (
              <div className="sub-alert sub-alert-amber">
                <span className="sub-alert-icon" aria-hidden>⚠</span>
                <div className="sub-alert-body">{state.message}</div>
              </div>
            )}
            <div className="stablecoin-actions" style={{ marginTop: 12 }}>
              <button
                className="btn btn-primary"
                disabled={disabled || loading}
                onClick={() => void start("USDC")}
              >
                {loading && state.asset === "USDC" ? "Opening…" : "Buy USDC"}
              </button>
              <button
                className="btn btn-outline"
                disabled={disabled || loading}
                onClick={() => void start("ETH")}
              >
                {loading && state.asset === "ETH" ? "Opening…" : "Buy ETH for fees"}
              </button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
