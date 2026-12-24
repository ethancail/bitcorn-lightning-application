// The first step on a node that offers the BitCorn wallet: create one, with
// MetaMask as the other way (LinkWalletStep.tsx). Also inside "Use a different
// wallet". Creating, opening and linking happen in the wallet's own window; this
// only asks. What it says back shows in WalletTripPanel.tsx.

import { useState } from "react";
import type { BitcornWallet } from "../useBitcornWallet";
import { isLive } from "../walletTrips";
import LinkWalletStep from "./LinkWalletStep";

export default function BitcornWalletStep({
  wallet,
  member,
  disabled,
  onLinked,
}: {
  wallet: BitcornWallet;
  /** Whether BitCorn pays for this member. Making a wallet costs BitCorn; opening one doesn't. */
  member: boolean;
  disabled: boolean;
  onLinked: () => void;
}) {
  const [metaMask, setMetaMask] = useState(false);
  const busy = disabled || isLive(wallet.trip);
  const open = () => { wallet.start({ type: "open" }); };

  if (metaMask) {
    return (
      <>
        <LinkWalletStep onLinked={onLinked} />
        <div className="acts">
          <button type="button" className="btn btn-ghost" onClick={() => setMetaMask(false)}>Back to the BitCorn wallet</button>
        </div>
      </>
    );
  }
  return (
    <>
      <p>A wallet holds your USDC. BitCorn never holds it, and can't open your wallet or move your money.</p>
      {!member && (
        <div className="mark warn">
          <i aria-hidden>⚠</i>
          <span>BitCorn pays to set up a new wallet, so you can create one once your membership is active.</span>
        </div>
      )}
      <div className="acts">
        <button type="button" className={member ? "btn btn-primary btn-lg" : "btn btn-outline btn-lg"} disabled={busy} onClick={open}>
          {member ? "Create your BitCorn wallet" : "Link a BitCorn wallet I have"}
        </button>
        <button type="button" className={member ? "btn btn-outline btn-lg" : "btn btn-primary btn-lg"} disabled={busy} onClick={() => setMetaMask(true)}>
          Use MetaMask instead
        </button>
      </div>
      <p className="hint">
        It's free, and there's no app to install. It opens on its own page, {new URL(wallet.url).host}, where you unlock
        it with your face, a fingerprint or a PIN. {member && "Already have one? The same button opens it."}
      </p>
    </>
  );
}
