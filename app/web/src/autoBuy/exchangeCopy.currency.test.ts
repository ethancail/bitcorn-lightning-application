// guards: consent-text
// What money a Kraken buy spends (Ethan, 2026-12-09, ruling 4): Kraken buys are
// paid from USD whatever the currency preference says (E9; the Kraken policy's
// usdcBuys is false), so the page must not offer a USDC choice there, and the
// line in its place must say USD is spent and USDC never is. Coinbase keeps
// the choice. StrategyTab renders the choice only where currencyChoiceOffered.
import { describe, it, expect } from "vitest";
import { currencyChoiceOffered, KRAKEN_CURRENCY_LINE } from "./exchangeCopy";

describe("the currency a buy spends, per exchange", () => {
  it("Kraken offers no currency choice; Coinbase (and a missing provider, which is Coinbase) does", () => {
    expect(currencyChoiceOffered("kraken")).toBe(false);
    expect(currencyChoiceOffered("coinbase")).toBe(true);
    expect(currencyChoiceOffered(null)).toBe(true);
  });

  it("the Kraken line says buys are paid from USD and USDC is never spent", () => {
    expect(KRAKEN_CURRENCY_LINE).toBe("Kraken buys are paid from your USD balance. USDC on Kraken is never spent.");
  });
});
