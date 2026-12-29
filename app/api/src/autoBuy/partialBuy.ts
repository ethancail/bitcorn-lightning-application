// powerlaw-dca R32 follow-up: how much a due buy may spend from the balances it
// found — the whole scheduled amount, a partial, or nothing. Pure: no I/O. The
// scheduler reads the balances, the exchange minimum and the provider's fee room,
// and records whatever this returns.
//
// The rulings (bitcorn-research decisions/2026-12-04-powerlaw-dca-r32-follow-up-
// rulings-r34-to-r46.md, with its R47–R49 addendum; R50 relayed):
//   R35  fee room: an order is at most floor-to-cent(available ÷ (1 + fee)); a
//        full buy only when that covers base × tier, otherwise a partial.
//   R49  the fee room is per provider: the fee when it is charged on top of the
//        order, 0 when it is taken out of the quote amount (ProviderPolicy.buyFeeRoom).
//   R36  a hard > 0 check before any order.
//   R37  under a *_preferred preference a partial pays from the larger allowed
//        balance; a tie goes to the preferred currency.
//   R45  never more than base × tier.
//   R32  a partial below the exchange minimum is skipped, never rounded up.
//   R50  a partial is not placed when the minimum could not be read. A full buy
//        keeps today's behaviour (the exchange refuses a too-small order itself).
//   R47  the minimum on the FULL amount is checked by the scheduler first; this
//        function only ever weighs the minimum against a partial.

import type { Currency, CurrencyPreference } from "./currency";
import { selectCurrency } from "./currency";

/**
 * Round DOWN to the cent. The nudge absorbs float dust (100.8 ÷ 1.008 is
 * 99.99999999999999 in binary), and is far too small to lift a real amount
 * over a cent boundary.
 */
export function floorToCent(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  return Math.floor(usd * 100 + 1e-6) / 100;
}

/** What one balance can buy once the fee is set aside (R35), to the cent. */
export function orderableUsd(balance: number, feeRoom: number): number {
  return floorToCent(balance / (1 + feeRoom));
}

/**
 * The balance that covers `usd` plus the fee room, rounded UP to the cent
 * (R53): the "needed" figure a refusal shows. orderableUsd of it is >= usd.
 */
export function neededWithFeeRoom(usd: number, feeRoom: number): number {
  return Math.ceil(usd * (1 + feeRoom) * 100 - 1e-6) / 100;
}

/** The amount a partial leaves unbought: Z = Y − X (R45), to the cent. */
export function shortUsd(intendedUsd: number, orderedUsd: number): number {
  return Math.round((intendedUsd - orderedUsd) * 100) / 100;
}

/** What a run's order was placed for: a partial's own amount (scheduler.ts partialReasonCode), else base × tier. */
export function orderedUsdOf(row: { error_code: string | null; intended_buy_usd: number }): number {
  const m = /^partial_funds:ordered=([0-9.]+)$/.exec(row.error_code ?? "");
  return m ? Number(m[1]) : row.intended_buy_usd;
}

/** The currencies a preference allows, preferred first. */
function allowedCurrencies(preference: CurrencyPreference): Currency[] {
  switch (preference) {
    case "usd_only": return ["USD"];
    case "usdc_only": return ["USDC"];
    case "usd_preferred": return ["USD", "USDC"];
    case "usdc_preferred": return ["USDC", "USD"];
  }
}

export type FundedBuy =
  /** The balances cover base × tier plus the fee room: buy exactly base × tier. */
  | { kind: "full"; usd: number; currency: Currency }
  /** Short of funds, but enough for an order at or above the minimum. */
  | { kind: "partial"; usd: number; currency: Currency; availableUsd: number }
  /**
   * No order. `minimum_unreadable` is R50; `below_minimum` covers a partial
   * under the minimum and one of nothing at all (the > 0 check, R36).
   */
  | { kind: "skip"; reason: "minimum_unreadable" | "below_minimum"; orderableUsd: number; minimumUsd: number | null };

export function decideFundedBuy(input: {
  /** base × tier, already to the cent. */
  intendedUsd: number;
  /** Already narrowed to usd_only by the scheduler for a provider without USDC buys. */
  preference: CurrencyPreference;
  usdBalance: number;
  usdcBalance: number;
  /** ProviderPolicy.buyFeeRoom (R49). */
  feeRoom: number;
  /** The exchange minimum in USD, or null when it could not be read. */
  minimumUsd: number | null;
}): FundedBuy {
  const { intendedUsd, preference, feeRoom, minimumUsd } = input;
  const orderable: Record<Currency, number> = {
    USD: orderableUsd(input.usdBalance, feeRoom),
    USDC: orderableUsd(input.usdcBalance, feeRoom),
  };
  const available: Record<Currency, number> = { USD: input.usdBalance, USDC: input.usdcBalance };

  // A full buy: the existing currency rule, weighed against what each balance
  // can buy after its fee room rather than against the raw balance (R35).
  if (intendedUsd > 0) {
    const full = selectCurrency(preference, orderable.USD, orderable.USDC, intendedUsd);
    if (full) return { kind: "full", usd: intendedUsd, currency: full };
  }

  // A partial: the larger allowed balance, the preferred one on a tie (R37).
  let currency: Currency | null = null;
  for (const c of allowedCurrencies(preference)) {
    if (currency === null || orderable[c] > orderable[currency]) currency = c;
  }
  const chosen = currency as Currency;
  const usd = Math.min(intendedUsd, orderable[chosen]); // R45: never more than base × tier

  if (minimumUsd === null) return { kind: "skip", reason: "minimum_unreadable", orderableUsd: usd, minimumUsd: null };
  if (!(usd > 0) || usd < minimumUsd) return { kind: "skip", reason: "below_minimum", orderableUsd: usd, minimumUsd };
  return { kind: "partial", usd, currency: chosen, availableUsd: available[chosen] };
}
