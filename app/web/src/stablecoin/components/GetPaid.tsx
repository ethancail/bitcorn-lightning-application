// GetPaid: the member's own address, to give to whoever is paying them.

import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { copyText } from "../../components/copyText";
import { formatFeeRatePct } from "../contract";
import AddressInFours from "./AddressInFours";

export default function GetPaid({
  walletAddress,
  feeBps,
  onClose,
}: {
  walletAddress: string;
  /** null when not known. */
  feeBps: number | null;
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

  return (
    <>
      <div className="task-h">
        <h2 tabIndex={-1} data-task-title>Get paid</h2>
        <button type="button" className="txt" onClick={onClose}>Close</button>
      </div>
      <p>Give this address to whoever is paying you.</p>
      <AddressInFours address={walletAddress} label="Your address" boxed />
      {qrUrl && <img className="qr" src={qrUrl} alt={`QR code for ${walletAddress}`} width={148} height={148} />}
      <div className="acts">
        <CopyAddress address={walletAddress} className="btn btn-primary btn-lg" />
      </div>
      <p className="hint">
        Ask them to send USDC on the Base network. If they pay through BitCorn, a{" "}
        {feeBps === null ? "" : `${formatFeeRatePct(feeBps)}% `}fee comes out of what you receive and the payment shows
        in your list. Any other way, it only shows in your balance.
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
