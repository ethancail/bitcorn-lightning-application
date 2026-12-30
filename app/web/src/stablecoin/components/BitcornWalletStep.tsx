// The first step on a node that offers the BitCorn wallet: create one, with
// MetaMask as the other way (LinkWalletStep.tsx). Also inside "Use a different
// wallet". Creating, opening and linking happen in the wallet's own window; this
// only asks. What it says back shows in WalletTripPanel.tsx.

import { useState } from "react";
import type { BitcornWallet } from "../useBitcornWallet";
import { AMOUNT_TYPED } from "../amountTyped";
import { isLive } from "../walletTrips";
import LinkWalletStep from "./LinkWalletStep";
import { Icon, Tick } from "../../components/icons";

export default function BitcornWalletStep({
  wallet,
  member,
  disabled,
  onLinked,
  feePct = null,
  unlinked = false,
}: {
  wallet: BitcornWallet;
  /** Whether BitCorn pays for this member. Making a wallet costs BitCorn; opening one doesn't. */
  member: boolean;
  disabled: boolean;
  onLinked: () => void;
  /** BitCorn's fee as the contract has it, or null when not known. */
  feePct?: string | null;
  /** The member has just taken their wallet off this page. */
  unlinked?: boolean;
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
  if (unlinked) {
    return (
      <>
        <div className="mark big"><i aria-hidden><Tick /></i><span>Your wallet is unlinked. Your money is still in it.</span></div>
        <div className="acts">
          <button type="button" className="btn btn-primary btn-lg wide-ph" disabled={busy} onClick={open}>Link it again</button>
        </div>
        <p className="hint">It opens on its own page, {new URL(wallet.url).host}.</p>
        <div>
          <button type="button" className="txt" disabled={busy} onClick={() => setMetaMask(true)}>I already use MetaMask</button>
        </div>
      </>
    );
  }
  return (
    <>
      <p>Pay and get paid in dollars, straight from this page. You open your wallet with your face, a fingerprint or a PIN.</p>
      <ul className="ticks">
        <li>BitCorn can't open it, and never holds your money.</li>
        <li>It's free to make, and there's no app to install.</li>
        {feePct !== null && <li>BitCorn's fee is {feePct}%. {AMOUNT_TYPED === "what_you_pay" ? "It comes out of what the other person gets." : "It goes on top of what you pay someone."}</li>}
      </ul>
      {!member && (
        <div className="mark warn">
          <i aria-hidden><Icon name="warn" /></i>
          <span>BitCorn pays to set up a new wallet, so you can create one once your membership is active.</span>
        </div>
      )}
      <div className="acts">
        <button type="button" className={member ? "btn btn-primary btn-lg wide-ph" : "btn btn-outline btn-lg wide-ph"} disabled={busy} onClick={open}>
          {member ? "Create my wallet" : "Link a BitCorn wallet I have"}
        </button>
      </div>
      <p className="hint">
        It opens on its own page, {new URL(wallet.url).host}. {member && "Already have a BitCorn wallet? The same button opens it."}
      </p>
      <div>
        <button type="button" className="txt" disabled={busy} onClick={() => setMetaMask(true)}>I already use MetaMask</button>
      </div>
    </>
  );
}
