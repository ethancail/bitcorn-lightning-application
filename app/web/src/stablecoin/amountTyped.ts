// What the amount means that a member types when they pay somebody.
//
// The contract takes BitCorn's fee out of what is sent (SettlementRouter.sol,
// `fee = amount * feeBps / 10_000`, rounded down), so there are two ways to ask:
//
//   "what_you_pay"   $1,850.10 leaves the wallet, and they get $1,845.47.
//   "what_they_get"  they get $1,850.10, and $1,854.74 leaves the wallet.
//
// ETHAN DECIDES, HERE AND NOWHERE ELSE. He chose "what_they_get" on 2026-12-28 for the BitCorn wallet, and on 2026-12-29 for
// MetaMask too (R-131), the treasury's page included. The words on the page follow this. The
// wallet's own window doesn't change: it shows what leaves, the fee and what they
// get, whichever way it was asked.

export type AmountTyped = "what_you_pay" | "what_they_get";
export const AMOUNT_TYPED: AmountTyped = "what_they_get";

const CENT = 10_000n;
const ALL = 10_000n;
const upToCents = (units: bigint): bigint => ((units + CENT - 1n) / CENT) * CENT;

/** What the contract takes. */
export const feeOn = (pays: bigint, feeBps: number): bigint => (pays * BigInt(feeBps)) / ALL;

/** The least that has to be paid, in whole cents, for them to get at least this much once the contract has taken its fee. */
export function toDeliver(gets: bigint, feeBps: number): bigint {
  if (gets <= 0n) return 0n;
  // They get pays - floor(pays * bps / 10,000), which is pays * (10,000 - bps) / 10,000 rounded UP. The least that reaches `gets` is one more than
  // the most that stops at `gets - 1`.
  return upToCents(((gets - 1n) * ALL) / (ALL - BigInt(feeBps)) + 1n);
}

/** The most somebody can get out of this much, in whole cents: typed as "what they get", it still fits, and a cent more doesn't. */
export function mostTheyCanGet(has: bigint, feeBps: number): bigint {
  const pays = (has / CENT) * CENT;
  return ((pays - feeOn(pays, feeBps)) / CENT) * CENT;
}

export interface Bill { pays: bigint; fee: bigint; gets: bigint }
export function billFor(typed: bigint, feeBps: number, means: AmountTyped = AMOUNT_TYPED): Bill {
  const pays = means === "what_they_get" ? toDeliver(typed, feeBps) : typed;
  const fee = feeOn(pays, feeBps);
  return { pays, fee, gets: pays - fee };
}
