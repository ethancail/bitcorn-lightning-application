// The treasury's own fee, typed when no estimate comes: the Close dialog and the
// New Channel panel. A member's page has no such box.

import type { ExchangeRate } from "../../api/client";
import { FeeCost } from "../amount/FeeCost";
import { FEE_COPY, typedFee } from "./feeEstimatesDescriptor";

export function TypedFeeRate({ id, value, onChange, act, rate }: {
  id: string;
  value: string;
  onChange: (text: string) => void;
  act: "open" | "close";
  /** For the cost in dollars. */
  rate: ExchangeRate | null | undefined;
}) {
  const fee = typedFee(value);
  return (
    <div className="typed-fee" style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: "0.8125rem" }}>
      <div>{FEE_COPY.unavailable}</div>
      <label htmlFor={id}>{FEE_COPY.typeRate}</label>
      <input
        id={id}
        className={`form-input${value !== "" && !fee ? " has-error" : ""}`}
        inputMode="numeric"
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(e.target.value.trim())}
        style={{ width: 120 }}
      />
      <div className="form-helper">{FEE_COPY.typeRateHint}</div>
      {fee && <FeeCost sats={fee.cost_sats[act]} rate={rate} />}
    </div>
  );
}
