// WalletLines: the linked wallet on one line with Manage, and the fee and
// contract details, both folded away under everything else.

import { useEffect, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { shortAddress, withCapitals } from "../address";
import { AMOUNT_TYPED } from "../amountTyped";
import { stablecoinApi, type ContractStateResponse, type WalletStatusResponse } from "../client";
import { basescanAddressUrl, formatFeeRatePct } from "../contract";
import { useConnectLinked, useLinkedConnected } from "../useConnectLinked";
import { DEFAULT_CHAIN } from "../wagmi";
import { chainName } from "../walletChain";
import { walletHint } from "../walletPrompt";
import AddressInFours from "./AddressInFours";
import { CopyAddress } from "./GetPaid";
import type { BitcornWallet } from "../useBitcornWallet";
import BitcornWalletStep from "./BitcornWalletStep";
import LinkWalletStep from "./LinkWalletStep";
import SavedNames from "./SavedNames";
import type { Names } from "../useNames";
import { Icon } from "../../components/icons";

export default function WalletLines({
  wallet,
  contractState,
  title,
  bitcorn = null,
  member = true,
  names = null,
  money = null,
  useAnother = 0,
  onUnlinked,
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
  /** The member's names for addresses, with the BitCorn wallet. */
  names?: Names | null;
  /** What is in it, in words, to say that it stays there. */
  money?: string | null;
  /** Counts how often somewhere else on the page "Use a different wallet" was pressed: each opens it here. */
  useAnother?: number;
  onUnlinked?: () => void;
  /** The linked wallet changed or was unlinked. */
  onChanged: () => void;
}) {
  const { connector } = useAccount();
  const isBitcorn = bitcorn?.linked ?? false;
  const address = isBitcorn ? withCapitals(wallet.wallet_address!) : wallet.wallet_address!;
  const connected = useLinkedConnected(address) || isBitcorn;
  const link = useConnectLinked(address);
  const [replacing, setReplacing] = useState(false);
  const [unlinking, setUnlinking] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const line = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (useAnother === 0 || !line.current) return;
    line.current.open = true;
    setReplacing(true);
    line.current.querySelector("summary")?.focus({ preventScroll: true });
    line.current.scrollIntoView?.({ block: "center" });
  }, [useAnother]);

  async function unlink() {
    setUnlinking(true);
    setError(null);
    try {
      await stablecoinApi.unregisterWallet();
      onUnlinked?.();
      onChanged();
    } catch (err) {
      const e = err as { detail?: string; message?: string };
      setError(e.detail ?? e.message ?? "The wallet could not be unlinked.");
    } finally {
      setUnlinking(false);
    }
  }

  // On the page for MetaMask; with the BitCorn wallet it is under Manage, like everything a member rarely needs.
  const feeDetails = contractState && (
    <details className="wline">
      <summary>
        <span className="grow">Fee and contract details</span>
        <span className="more"><span className="when-shut">Show</span><span className="when-open">Hide</span></span>
      </summary>
      <div className="in">
        <p>
          BitCorn's fee is {formatFeeRatePct(contractState.current_fee_bps)}%.{" "}
          {AMOUNT_TYPED === "what_they_get"
            ? `You type what the other person gets, and the fee goes on top.${isBitcorn ? " Moving money out has no BitCorn fee." : ""}`
            : "It comes out of what the recipient gets, not on top of what you send."}
        </p>
        <p>
          Payments are {contractState.is_paused ? "paused" : "running"}. They go through BitCorn's payment contract{" "}
          <span className="ident">{shortAddress(contractState.settlement_router_address)}</span>.{" "}
          <ScanLink address={contractState.settlement_router_address} />
        </p>
      </div>
    </details>
  );

  return (
    <div>
      <details className="wline" ref={line}>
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
              <p>
                Payments from this wallet no longer show here once you link another.
                {bitcorn && !isBitcorn && <> Your USDC stays in {connector?.name ?? "MetaMask"} until you bring it over.</>}
              </p>
              {bitcorn
                ? <BitcornWalletStep wallet={bitcorn} member={member} disabled={false} feePct={contractState && formatFeeRatePct(contractState.current_fee_bps)} onLinked={() => { setReplacing(false); onChanged(); }} />
                : <LinkWalletStep onLinked={() => { setReplacing(false); onChanged(); }} />}
              <div className="acts">
                <button type="button" className="btn btn-outline" onClick={() => setReplacing(false)}>Keep this wallet</button>
              </div>
            </>
          ) : (
            <>
              {bitcorn && isBitcorn && (
                <>
                  <div className="acts">
                    <button type="button" className="btn btn-outline" onClick={() => bitcorn.start({ type: "open", address: address as `0x${string}` })}>Open my wallet</button>
                  </div>
                  <p>
                    Lost a device? Your wallet has its own page, with your money and the way back in. It works without your node:{" "}
                    <a className="txt" href={bitcorn.url} target="_blank" rel="noopener noreferrer">{new URL(bitcorn.url).host}&nbsp;↗</a>
                  </p>
                  <p>Another BitCorn wallet of yours? Copy this wallet's address below, then open that same page. If it shows this wallet, tap “Open another wallet” there. Then move the money to the address you copied.</p>
                  <p>If your wallet has 12 words, this page never needs them. If you ever have to type them, open {new URL(bitcorn.url).host} yourself first, not through this page. There you can also check that the words on your paper are right.</p>
                  {names && <SavedNames names={names} />}
                </>
              )}
              <div className="acts">
                <CopyAddress address={address} className="btn btn-outline" />
                <button type="button" className="btn btn-outline" onClick={() => setReplacing(true)} disabled={unlinking}>
                  Use a different wallet
                </button>
                {!asking && (
                  <button type="button" className="btn btn-danger" onClick={() => (isBitcorn ? setAsking(true) : void unlink())} disabled={unlinking}>
                    {unlinking ? "Unlinking…" : "Unlink wallet"}
                  </button>
                )}
              </div>
              {asking && (
                <div className="alert-in amber" role="alert">
                  <i aria-hidden><Icon name="warn" /></i>
                  <div>
                    <strong>Take this wallet off this page?</strong>
                    Your {money ?? "money"} stays in it. You can link it again.
                    <div className="acts">
                      <button type="button" className="btn btn-outline" onClick={() => setAsking(false)}>Keep it here</button>
                      <button type="button" className="btn btn-danger" onClick={() => void unlink()} disabled={unlinking}>{unlinking ? "Unlinking…" : "Yes, unlink it"}</button>
                    </div>
                  </div>
                </div>
              )}
              {error && <div className="mark warn" role="alert"><i aria-hidden><Icon name="warn" /></i><span>{error}</span></div>}
              <p className="quiet">
                Unlinking only removes the wallet from BitCorn. Your USDC stays in it. If you use a different wallet,
                payments from this one no longer show here.
              </p>
              {isBitcorn && feeDetails}
            </>
          )}
        </div>
      </details>
      {!connected && (
        <div className="f" style={{ margin: "12px 0" }}>
          <div className="acts">
            <button type="button" className="btn btn-outline" onClick={link.connect} disabled={link.connecting}>
              {link.connecting ? "Approve the connection in MetaMask…" : "Connect MetaMask"}
            </button>
            {link.connecting && <button type="button" className="btn btn-ghost" onClick={link.cancel}>Cancel</button>}
          </div>
          {link.showHint && <p className="hint">{walletHint("MetaMask")}</p>}
          {link.message
            ? <div className="mark warn" role="alert"><i aria-hidden><Icon name="warn" /></i><span>{link.message}</span></div>
            : <p className="hint">Connecting costs nothing and sends nothing.</p>}
        </div>
      )}
      {!isBitcorn && feeDetails}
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
