// BuyBitcoin — every "Fund Node" and "Buy Bitcoin" button: bitcoin through
// Coinbase, to this node's own on-chain wallet. See onrampSession.ts for why
// it takes two clicks.

import type { CSSProperties, ReactNode } from "react";
import { api } from "../api/client";
import { CATCHING_UP_LINE, useCatchingUp } from "../components/catchingUp";
import { OnrampNotice, ReadyStep } from "./OnrampSteps";
import { useOnrampSession } from "./onrampSession";

const requestBitcoin = (_asset: "BTC", signal: AbortSignal) => api.createBitcoinOnrampSession(signal);

export default function BuyBitcoin({
  label,
  loadingLabel = "Opening…",
  buttonClassName,
  buttonStyle,
}: {
  label: ReactNode;
  loadingLabel?: ReactNode;
  buttonClassName: string;
  buttonStyle?: CSSProperties;
}) {
  const { state, rootRef, start, cancel, follow } = useOnrampSession(requestBitcoin);
  const catchingUp = useCatchingUp();
  const loading = state.kind === "loading";
  return (
    <div ref={rootRef} className="onramp-bitcoin" data-step={state.kind}>
      {state.kind === "ready" ? (
        <ReadyStep
          session={state.session}
          lead="Coinbase will send your bitcoin to this node's own wallet:"
          check={catchingUp && CATCHING_UP_LINE}
          onFollow={follow}
          onCancel={cancel}
        />
      ) : (
        <button
          type="button"
          className={buttonClassName}
          style={buttonStyle}
          disabled={loading}
          data-onramp-next
          onClick={() => void start("BTC")}
        >
          {loading ? loadingLabel : label}
        </button>
      )}
      <OnrampNotice
        state={state}
        opened={() => (catchingUp ? CATCHING_UP_LINE : "Your bitcoin shows in your balance once Coinbase sends it and the network confirms it.")}
      />
    </div>
  );
}
