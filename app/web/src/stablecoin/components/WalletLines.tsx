// WalletLines: the linked wallet on one line with Manage, and the fee and
// contract details, both folded away under everything else.

import { useState } from "react";
import { useAccount } from "wagmi";
import { shortAddress } from "../address";
import { stablecoinApi, type ContractStateResponse, type WalletStatusResponse } from "../client";
import { basescanAddressUrl, formatFeeRatePct } from "../contract";
import { useLinkedConnected } from "../useConnectLinked";
import { DEFAULT_CHAIN } from "../wagmi";
import { chainName } from "../walletChain";
import AddressInFours from "./AddressInFours";
import { CopyAddress } from "./GetPaid";
import type { BitcornWallet } from "../useBitcornWallet";
import BitcornWalletStep from "./BitcornWalletStep";
import LinkWalletStep from "./LinkWalletStep";
import SendOut from "./SendOut";

export default function WalletLines({
  wallet,
  contractState,
  title,
  bitcorn = null,
  member = true,
  balanceUnits = null,
  onChanged,
}: {
  wallet: WalletStatusResponse;
  contractState: ContractStateResponse | null;
  /** "Your wallet", or the treasury's. */
  title: string;
  /** null on a node that doesn't offer the BitCorn wallet. */
  bitcorn?: BitcornWallet | null;
  /** Whether BitCorn pays for this member. */
  member?: boolean;
  balanceUnits?: bigint | null;
  /** The linked wallet changed or was unlinked. */
  onChanged: () => void;
}) {
  const address = wallet.wallet_address!;
  const { connector } = useAccount();
  const isBitcorn = bitcorn?.linked ?? false;
  const connected = useLinkedConnected(address) || isBitcorn;
  const [replacing, setReplacing] = useState(false);
  const [sendingOut, setSendingOut] = useState(false);
  const [unlinking, setUnlinking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function unlink() {
    setUnlinking(true);
    setError(null);
    try {
      await stablecoinApi.unregisterWallet();
      onChanged();
    } catch (err) {
      const e = err as { detail?: string; message?: string };
      setError(e.detail ?? e.message ?? "The wallet could not be unlinked.");
    } finally {
      setUnlinking(false);
    }
  }

  return (
    <div>
      <details className="wline">
        <summary>
          <span className={connected ? "dot" : "dot off"} aria-hidden />
          <span className="grow">
            <span>{title} <span className="ident">{shortAddress(address)}</span></span>
            <span className="quiet">
              {isBitcorn ? "BitCorn wallet" : connected ? `${connector?.name ?? "Wallet"}, connected` : "MetaMask isn't connected in this browser"}
            </span>
          </span>
          <span className="more">Manage</span>
        </summary>
        <div className="in">
          <AddressInFours address={address} label="Your address" />
          <p>
            {wallet.registered_at !== null && <>Linked {formatDay(wallet.registered_at)}. </>}
            It uses {chainName(DEFAULT_CHAIN.id)}, the network BitCorn pays on. <ScanLink address={address} />
          </p>
          {replacing ? (
            <>
              <p>Payments from this wallet no longer show here once you link another.</p>
              {bitcorn
                ? <BitcornWalletStep wallet={bitcorn} member={member} disabled={false} onLinked={() => { setReplacing(false); onChanged(); }} />
                : <LinkWalletStep onLinked={() => { setReplacing(false); onChanged(); }} />}
              <div className="acts">
                <button type="button" className="btn btn-outline" onClick={() => setReplacing(false)}>Keep this wallet</button>
              </div>
            </>
          ) : bitcorn && sendingOut ? (
            <SendOut wallet={bitcorn} address={address} balanceUnits={balanceUnits} onClose={() => setSendingOut(false)} />
          ) : (
            <>
              {bitcorn && isBitcorn && (
                <>
                  <div className="acts">
                    <button type="button" className="btn btn-outline" onClick={() => bitcorn.start({ type: "open", address: address as `0x${string}` })}>Open my wallet</button>
                    <button type="button" className="btn btn-outline" onClick={() => setSendingOut(true)}>Send USDC out</button>
                  </div>
                  <p>
                    Your wallet also has its own page, with your balance and the way back in if you lose a device:{" "}
                    <a className="txt" href={bitcorn.url} target="_blank" rel="noopener noreferrer">{new URL(bitcorn.url).host}&nbsp;↗</a>.
                    It works without your node.
                  </p>
                </>
              )}
              <div className="acts">
                <CopyAddress address={address} className="btn btn-outline" />
                <button type="button" className="btn btn-outline" onClick={() => setReplacing(true)} disabled={unlinking}>
                  Use a different wallet
                </button>
                <button type="button" className="btn btn-danger" onClick={() => void unlink()} disabled={unlinking}>
                  {unlinking ? "Unlinking…" : "Unlink wallet"}
                </button>
              </div>
              {error && <div className="mark warn" role="alert"><i aria-hidden>⚠</i><span>{error}</span></div>}
              <p className="quiet">
                Unlinking only removes the wallet from BitCorn. Your USDC stays in it. If you use a different wallet,
                payments from this one no longer show here.
              </p>
            </>
          )}
        </div>
      </details>
      {contractState && (
        <details className="wline">
          <summary>
            <span className="grow">Fee and contract details</span>
            <span className="more"><span className="when-shut">Show</span><span className="when-open">Hide</span></span>
          </summary>
          <div className="in">
            <p>
              BitCorn's fee is {formatFeeRatePct(contractState.current_fee_bps)}%. It comes out of what the recipient
              gets, not on top of what you send.
            </p>
            <p>
              Payments are {contractState.is_paused ? "paused" : "running"}. They go through BitCorn's payment contract{" "}
              <span className="ident">{shortAddress(contractState.settlement_router_address)}</span>.{" "}
              <ScanLink address={contractState.settlement_router_address} />
            </p>
          </div>
        </details>
      )}
    </div>
  );
}

function ScanLink({ address }: { address: string }) {
  return (
    <a className="txt" href={basescanAddressUrl(DEFAULT_CHAIN.id, address)} target="_blank" rel="noopener noreferrer">
      See it on BaseScan&nbsp;↗
    </a>
  );
}

function formatDay(ms: number): string {
  return new Date(ms).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
}
