// FeeDisplay — canonical fee format per spec amendment §8.
//
// "Fee: X.XX USDC (Y.Y% rate)" — explicit about both amount and rate so
// a future user reading old fee=0 settlements doesn't wonder whether the
// zero fee was an exception or the rate.
//
// Two variants:
//   variant="history"   → past-tense rate ("0.0% rate")
//   variant="preview"   → present-tense rate ("0.0% current rate"), used
//                          in the settlement form (the actual fee at
//                          execution is the rate on-chain at that moment;
//                          v1 accepts the rare-race underestimate/overestimate
//                          per spec §5)
//
// The rate is shown to the basis point (25 bps is "0.25%", not "0.3%"). The
// settlement form passes `feeHuman` exact (formatUsdcExact: 0.0025, not 0.00).
//
// The preview variant can also say who bears the fee (`split`): the router
// takes it out of the amount, so the recipient receives the amount less the
// fee and the sender is debited the amount entered (feePreview.ts
// feePreviewSplit, from SettlementRouter.sol _settle).

import { formatFeeRatePct, formatUsdcExact } from "../contract";

export default function FeeDisplay({
  feeHuman,
  feeBps,
  variant,
  compact,
  split,
}: {
  feeHuman: string;
  feeBps: number;
  variant: "history" | "preview";
  compact?: boolean;
  split?: { senderPays: bigint; recipientGets: bigint } | null;
}) {
  const rateLabel = variant === "preview" ? "current rate" : "rate";
  const ratePct = formatFeeRatePct(feeBps);
  const prefix = variant === "preview" ? "Fee Preview" : "Fee";
  if (compact) {
    return (
      <span className="stablecoin-fee-compact">
        {prefix}: {feeHuman} USDC <span className="stablecoin-fee-rate">({ratePct}% {rateLabel})</span>
      </span>
    );
  }
  return (
    <div className="stablecoin-fee">
      <span className="stablecoin-fee-label">{prefix}:</span>{" "}
      <span className="stablecoin-fee-value">{feeHuman} USDC</span>{" "}
      <span className="stablecoin-fee-rate">({ratePct}% {rateLabel})</span>
      {split && (
        <div className="stablecoin-fee-split">
          The fee comes out of the amount: the recipient receives{" "}
          {formatUsdcExact(split.recipientGets)} USDC, and {formatUsdcExact(split.senderPays)} USDC
          leaves your wallet.
        </div>
      )}
    </div>
  );
}
