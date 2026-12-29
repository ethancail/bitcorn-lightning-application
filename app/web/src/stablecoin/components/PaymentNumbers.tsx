// The numbers a member agrees to: what leaves their wallet, BitCorn's fee in it and what
// the other person gets, as three that add up (feePreview.ts, shownBill); and the
// wallet's own fee when it adds one. The same block before and during the send.

import type { ReactNode } from "react";
import { formatFeeRatePct, formatUsdcGrouped } from "../contract";
import type { shownBill } from "../feePreview";
import { WALLET_FEE_RESERVE_UNITS } from "../settleFlow";

/** What MetaMask charged when measured (2026-12-22), about 10 cents a payment. */
const WALLET_FEE_ABOUT = "0.10";

export default function PaymentNumbers({
  bill,
  feeBps,
  walletFeeFrom,
}: {
  bill: ReturnType<typeof shownBill>;
  feeBps: number;
  /** The wallet that adds its own fee in USDC, or null when none does. */
  walletFeeFrom: string | null;
}) {
  return (
    <div className="two">
      <Row label="Leaves your wallet">{bill.pays}</Row>
      <Row label={`BitCorn's fee (${formatFeeRatePct(feeBps)}%)`} small>{bill.fee}</Row>
      <Row label="They get">{bill.gets}</Row>
      {walletFeeFrom && <Row label={`${walletFeeFrom}'s own fee, on top`} small>about {WALLET_FEE_ABOUT}</Row>}
      {walletFeeFrom && (
        <div className="hint">
          Keep {formatUsdcGrouped(WALLET_FEE_RESERVE_UNITS)} USDC spare in your wallet for {walletFeeFrom}'s fee.
        </div>
      )}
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
