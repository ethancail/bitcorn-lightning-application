// The numbers a member agrees to: what leaves their wallet, what the other
// person receives (the recipient bears BitCorn's fee, feePreview.ts), and the
// wallet's own fee when it adds one. The same block before and during the send.

import type { ReactNode } from "react";
import { formatFeeRatePct, formatUsdcGrouped } from "../contract";
import { WALLET_FEE_RESERVE_UNITS } from "../settleFlow";

/** What MetaMask charged when measured (2026-12-22), about 10 cents a payment. */
const WALLET_FEE_ABOUT = "0.10";

export default function PaymentNumbers({
  split,
  feeBps,
  walletFeeFrom,
}: {
  split: { fee: bigint; senderPays: bigint; recipientGets: bigint };
  feeBps: number;
  /** The wallet that adds its own fee in USDC, or null when none does. */
  walletFeeFrom: string | null;
}) {
  return (
    <div className="two">
      <Row label="Leaves your wallet">{formatUsdcGrouped(split.senderPays)}</Row>
      <Row label="They receive">{formatUsdcGrouped(split.recipientGets)}</Row>
      {walletFeeFrom && <Row label={`${walletFeeFrom}'s own fee, on top`} small>about {WALLET_FEE_ABOUT}</Row>}
      <div className="hint">
        BitCorn's {formatFeeRatePct(feeBps)}% fee, {formatUsdcGrouped(split.fee)} USDC, comes out of what they
        receive.
        {walletFeeFrom && (
          <>
            {" "}Keep {formatUsdcGrouped(WALLET_FEE_RESERVE_UNITS)} USDC spare in your wallet
            for {walletFeeFrom}'s fee.
          </>
        )}
      </div>
    </div>
  );
}

function Row({ label, small, children }: { label: string; small?: boolean; children: ReactNode }) {
  return (
    <div className="r">
      <span>{label}</span>
      <strong className={small ? "small" : undefined}>{children} <small>USDC</small></strong>
    </div>
  );
}
