// A fee-speed card's cost (Ethan's ruling "fix the five", 2026-11-16): the
// member Connect card, the treasury's open panel and its close dialog.
//
//   An estimate in the amount's form: "about $0.59" over "~770 sats"; with no
//   price, "~770 sats" alone (item 5). Each line never splits.
//
// fee-estimates (2026-11-17, MFRUI-ASKS (1)): every option, Economy included,
// now sends a live rate, so every option has a figure. "Fee set by your node"
// is retired everywhere it appeared.

import type { ExchangeRate } from "../../api/client";
import { Amount } from "./Amount";

export function FeeCost({ sats, rate }: { sats: number; rate: ExchangeRate | null | undefined }) {
  return <Amount sats={sats} rate={rate} approx />;
}
