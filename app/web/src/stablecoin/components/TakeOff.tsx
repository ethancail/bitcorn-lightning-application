// A payment or a move that nobody can say the end of: where to look for it, and
// taking it off the list. Taking it off is never "it wasn't sent", so that is said
// right beside the button.

import { basescanAddressUrl } from "../contract";
import { DEFAULT_CHAIN } from "../wagmi";

/** What came into this wallet and went out of it, on the network's own record. */
export function YourWalletOnScan({ wallet }: { wallet: string }) {
  return (
    <a className="txt" href={`${basescanAddressUrl(DEFAULT_CHAIN.id, wallet)}#tokentxns`} target="_blank" rel="noopener noreferrer">
      See what left your wallet, on BaseScan&nbsp;↗
    </a>
  );
}

export function RemoveIt({ onRemove }: { onRemove: () => void }) {
  return (
    <div className="s" data-remove>
      <button type="button" className="txt" onClick={onRemove}>Remove from list</button>{" "}
      <span>This only takes it off the list. It may still have gone.</span>
    </div>
  );
}
