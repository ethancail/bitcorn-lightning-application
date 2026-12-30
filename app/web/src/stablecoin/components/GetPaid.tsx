// GetPaid: the member's own address, to give to whoever is paying them.
//
// A wallet that isn't connected in this browser is asked about first (WhoseWallet.tsx): until then there is no address
// to copy and no QR code.

import { useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { copyText } from "../../components/copyText";
import { AMOUNT_TYPED } from "../amountTyped";
import { formatFeeRatePct } from "../contract";
import AddressInFours from "./AddressInFours";
import { Icon } from "../../components/icons";
import WhoseWallet, { useWhoseWallet } from "./WhoseWallet";

interface Props {
  walletAddress: string;
  /** null when not known. */
  feeBps: number | null;
  /** This node isn't on Base's main network. undefined: the node doesn't offer the BitCorn wallet and doesn't say. */
  testNetwork?: boolean;
  /** The BitCorn wallet is never connected in a browser, so it isn't asked about. */
  bitcornWallet?: boolean;
  /** Go to where another wallet is linked. */
  onUseAnother?: () => void;
  onClose: () => void;
}

/** Keyed on the linked wallet: what the member said of one says nothing of the next. */
export default function GetPaid(props: Props) {
  return <GetPaidPanel key={props.walletAddress.toLowerCase()} {...props} />;
}

function GetPaidPanel({ walletAddress, feeBps, testNetwork, bitcornWallet = false, onUseAnother, onClose }: Props) {
  const whose = useWhoseWallet(walletAddress);
  const ask = !bitcornWallet && !whose.theirs;
  // The button that answered is gone: without this, focus falls back to the top of the page.
  const title = useRef<HTMLHeadingElement>(null);
  const asked = useRef(ask);
  useEffect(() => {
    if (asked.current && !ask && document.activeElement === document.body) title.current?.focus();
    asked.current = ask;
  }, [ask]);
  return (
    <>
      <div className="task-h">
        <h2 tabIndex={-1} data-task-title ref={title}>Get paid</h2>
        <button type="button" className="txt" onClick={onClose}>Close</button>
      </div>
      {ask ? (
        // With a frame, unlike at Add USDC: on a phone it is the one button that always works.
        <WhoseWallet whose={whose} goesTo="Money sent to this address goes to a wallet that isn't connected in this browser:" mineClass="btn btn-outline" onUseAnother={onUseAnother} />
      ) : (
        <TheAddress walletAddress={walletAddress} feeBps={feeBps} testNetwork={testNetwork} />
      )}
    </>
  );
}

function TheAddress({ walletAddress, feeBps, testNetwork }: Pick<Props, "walletAddress" | "feeBps" | "testNetwork">) {
  const [qrUrl, setQrUrl] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setQrUrl(null);
    QRCode.toDataURL(walletAddress, { width: 264, margin: 1, color: { dark: "#0a0a0c", light: "#ffffff" } })
      .then((url) => { if (!cancelled) setQrUrl(url); })
      .catch(() => { /* No QR code: the address and Copy are still there. */ });
    return () => { cancelled = true; };
  }, [walletAddress]);

  const rate = feeBps === null ? "" : `${formatFeeRatePct(feeBps)}% `;
  return (
    <>
      {testNetwork && (
        <div className="mark warn" role="status">
          <i aria-hidden><Icon name="warn" /></i>
          <span>This node is on a test network. Don't have anyone send real USDC here: it could be lost for good.</span>
        </div>
      )}
      <p>
        Give this address to whoever is paying you. They must send {testNetwork ? "test USDC on the Base Sepolia test network" : "USDC on the Base network"}. With another coin or network, the money could be lost.
      </p>
      <AddressInFours address={walletAddress} label="Your address" boxed />
      {qrUrl && <img className="qr" src={qrUrl} alt={`QR code for ${walletAddress}`} width={148} height={148} />}
      <div className="acts">
        <CopyAddress address={walletAddress} className="btn btn-primary btn-lg" />
      </div>
      <p className="hint">
        {AMOUNT_TYPED === "what_they_get"
          // Not a promise: the contract takes its fee out of what it is sent, so whoever asks it without this page's total, an older one included, brings less.
          ? `Ask for the full amount you're owed. If they pay through BitCorn, its ${rate}fee goes on top and they pay it. If their BitCorn is an older version, the fee can come out of what you get. Paid any other way, it shows only in your balance, not in your list.`
          : `If they pay through BitCorn, a ${rate}fee comes out of what you receive and the payment shows in your list. Any other way, it only shows in your balance.`}
      </p>
    </>
  );
}

export function CopyAddress({ address, className }: { address: string; className: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={className}
      onClick={async () => {
        if (!(await copyText(address))) return;
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      }}
    >
      {copied ? "✓ Copied" : "Copy address"}
    </button>
  );
}
