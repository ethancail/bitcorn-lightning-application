// WhoseWallet: is the linked wallet theirs? Asked by Add USDC and Get paid before money can go to it.
//
// A WALLET THAT ISN'T CONNECTED IN THIS BROWSER IS ASKED ABOUT FIRST (Ethan, 2026-12-30: a purchase
// went into somebody else's wallet, linked on the same node). It is a question and not a lock: with
// MetaMask on the phone only, nothing can be connected here, and the wallet is still theirs. So
// "It's mine, continue" goes on. The BitCorn wallet is never connected in a browser: a panel doesn't ask about that one.

import { useState } from "react";
import { useAccount } from "wagmi";
import { useConnectLinked, useLinkedConnected } from "../useConnectLinked";
import { walletHint } from "../walletPrompt";
import { Icon } from "../../components/icons";
import AddressInFours from "./AddressInFours";

/** For the panel, which outlives the question: a connection under way isn't lost when the question goes. */
export function useWhoseWallet(address: string) {
  const { isConnected } = useAccount();
  const here = useLinkedConnected(address);
  const link = useConnectLinked(address);
  /** The address the member went on with: another one is asked about again. */
  const [knows, setKnows] = useState<string | null>(null);
  return {
    address,
    isConnected,
    link,
    /** Connected here, or the member said so. */
    theirs: here || knows === address.toLowerCase(),
    itsMine: () => setKnows(address.toLowerCase()),
  };
}

export default function WhoseWallet({
  whose: { address, isConnected, link, itsMine },
  goesTo,
  mineClass = "btn btn-ghost",
  onUseAnother,
}: {
  whose: ReturnType<typeof useWhoseWallet>;
  /** The sentence the address ends. */
  goesTo: string;
  mineClass?: string;
  /** Go to where another wallet is linked. */
  onUseAnother?: () => void;
}) {
  return (
    <div className="alert-in amber" role="status" data-not-connected>
      <i aria-hidden><Icon name="warn" /></i>
      <div>
        {goesTo}
        <AddressInFours address={address} label="The linked wallet's address" boxed />
        Is it yours? Connect it to be sure, or link another wallet first.
        <div className="acts">
          <button type="button" className="btn btn-primary" onClick={link.connect} disabled={link.connecting}>
            {link.connecting ? "Approve the connection in MetaMask…" : isConnected ? "Connect the linked account" : "Connect MetaMask"}
          </button>
          {link.connecting && <button type="button" className="btn btn-ghost" onClick={link.cancel}>Cancel</button>}
          {onUseAnother && <button type="button" className="btn btn-outline" onClick={onUseAnother}>Use a different wallet</button>}
          <button type="button" className={mineClass} onClick={itsMine}>It's mine, continue</button>
        </div>
        {link.showHint && <p className="hint">{walletHint("MetaMask")}</p>}
        {link.message && <p role="alert">{link.message}</p>}
      </div>
    </div>
  );
}
