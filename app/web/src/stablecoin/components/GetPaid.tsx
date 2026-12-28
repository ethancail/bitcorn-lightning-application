// GetPaid: the member's own address, to give to whoever is paying them.

import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { copyText } from "../../components/copyText";
import { AMOUNT_TYPED } from "../amountTyped";
import { formatFeeRatePct } from "../contract";
import AddressInFours from "./AddressInFours";

export default function GetPaid({
  walletAddress,
  feeBps,
  testNetwork,
  onClose,
}: {
  walletAddress: string;
  /** null when not known. */
  feeBps: number | null;
  /** This node isn't on Base's main network. undefined: the node doesn't offer the BitCorn wallet and doesn't say. Then nobody has one, and it isn't spoken of. */
  testNetwork?: boolean;
  onClose: () => void;
}) {
  const [qrUrl, setQrUrl] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setQrUrl(null);
    QRCode.toDataURL(walletAddress, { width: 264, margin: 1, color: { dark: "#0a0a0c", light: "#ffffff" } })
      .then((url) => { if (!cancelled) setQrUrl(url); })
      .catch(() => { /* No QR code: the address and Copy are still there. */ });
    return () => { cancelled = true; };
  }, [walletAddress]);

  const offered = testNetwork !== undefined;
  const rate = feeBps === null ? "" : `${formatFeeRatePct(feeBps)}% `;
  return (
    <>
      <div className="task-h">
        <h2 tabIndex={-1} data-task-title>Get paid</h2>
        <button type="button" className="txt" onClick={onClose}>Close</button>
      </div>
      {testNetwork && (
        <div className="mark warn" role="status">
          <i aria-hidden>⚠</i>
          <span>This node is on a test network. Don't have anyone send real USDC here: it could be lost for good.</span>
        </div>
      )}
      <p>
        Give this address to whoever is paying you.
        {offered && ` They must send ${testNetwork ? "test USDC on the Base Sepolia test network" : "USDC on the Base network"}. With another coin or network, the money could be lost.`}
      </p>
      <AddressInFours address={walletAddress} label="Your address" boxed />
      {qrUrl && <img className="qr" src={qrUrl} alt={`QR code for ${walletAddress}`} width={148} height={148} />}
      <div className="acts">
        <CopyAddress address={walletAddress} className="btn btn-primary btn-lg" />
      </div>
      <p className="hint">
        {!offered
          ? `Ask them to send USDC on the Base network. If they pay through BitCorn, a ${rate}fee comes out of what you receive and the payment shows in your list. Any other way, it only shows in your balance.`
          : AMOUNT_TYPED === "what_they_get"
          ? `Ask for the full amount you're owed. If they pay from a BitCorn wallet, BitCorn's ${rate}fee goes on top and they pay it. If they pay through BitCorn with MetaMask, the fee comes out of what you get. Paid any other way, it shows only in your balance, not in your list.`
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
