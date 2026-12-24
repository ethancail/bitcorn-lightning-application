// EmptyState — two-parallel-CTA card per spec amendment §6.
//
// A member with no settlement history sees this in place of the list.
// Spec calls for two CTAs of equal visual weight:
//   - "Send USDC"            → opens the settlement form
//   - "Show my receive address" → surfaces wallet address + copy button + QR
//
// Empty-state population is genuinely mixed — farmers waiting on inbound
// payments need to share their receive address; merchants need to
// initiate. The first call presented matters less than that both are
// visible (spec §6 lock).

import { useCallback, useEffect, useState } from "react";
import QRCode from "qrcode";

export default function EmptyState({
  walletAddress,
  onSend,
}: {
  walletAddress: string;
  /** Absent when this member cannot send (membership not active): no button. */
  onSend?: () => void;
}) {
  const [showReceive, setShowReceive] = useState(false);
  const [qrUrl, setQrUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!showReceive) return;
    let cancelled = false;
    QRCode.toDataURL(walletAddress, {
      width: 200,
      margin: 1,
      color: { dark: "#0a0a0c", light: "#ffffff" },
    })
      .then((url) => { if (!cancelled) setQrUrl(url); })
      .catch(() => { /* QR unavailable — degrade gracefully */ });
    return () => { cancelled = true; };
  }, [walletAddress, showReceive]);

  const handleCopy = useCallback(async () => {
    const markCopied = () => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    };
    // navigator.clipboard exists only in secure contexts, and members reach
    // their node over plain HTTP on a Tailscale or LAN IP, so the fallback is
    // the common path. Same approach as AdminMembers.tsx's copy handler.
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(walletAddress);
        markCopied();
        return;
      } catch {
        // fall through
      }
    }
    const ta = document.createElement("textarea");
    ta.value = walletAddress;
    ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    try { if (document.execCommand("copy")) markCopied(); } catch { /* clipboard unavailable; user can still triple-click the code element */ }
    document.body.removeChild(ta);
  }, [walletAddress]);

  if (showReceive) {
    return (
      <div className="stablecoin-empty">
        <h2 className="stablecoin-empty-heading">Your receive address</h2>
        <p className="stablecoin-empty-body">
          Share this with another Bitcorn member or any BASE wallet. USDC settlements sent here
          can take a few minutes to appear in your history.
        </p>
        {qrUrl && (
          <div className="stablecoin-empty-qr">
            <img src={qrUrl} alt={`QR code for ${walletAddress}`} width={200} height={200} />
          </div>
        )}
        <code className="stablecoin-empty-address">{walletAddress}</code>
        <div className="stablecoin-empty-actions">
          <button className="btn btn-primary" onClick={handleCopy}>
            {copied ? "✓ Copied" : "Copy address"}
          </button>
          <button className="btn btn-outline" onClick={() => setShowReceive(false)}>
            Back
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="stablecoin-empty">
      <h2 className="stablecoin-empty-heading">No settlements listed yet</h2>
      <p className="stablecoin-empty-body">
        Settlements you send or receive will appear here. A new one can take a few minutes.
      </p>
      <div className="stablecoin-empty-actions">
        {onSend && (
          <button className="btn btn-primary" onClick={onSend}>
            Send USDC
          </button>
        )}
        <button className="btn btn-outline" onClick={() => setShowReceive(true)}>
          Show my receive address
        </button>
      </div>
    </div>
  );
}
