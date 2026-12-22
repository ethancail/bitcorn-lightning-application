// What BitCorn pays for in any 24 hours. These are Ethan's numbers to change, here and
// nowhere else. Why these: reports/bitcorn-wallet.md; what they stop: SECURITY.md.
//
// Every operation is counted at the MOST it could cost, before Coinbase is asked to pay,
// so the totals are ceilings that can't be passed. The real cost is about a tenth of that.
// 1 gwei = a billionth of an ETH. At $1,472 an ETH, 1,000,000 gwei is about $1.47.

export type Purpose = "create" | "move" | "recover";

export const LIMITS = {
  /** Operations per wallet. `move` is paying and sending together: a busy buyer pays 20 to 30 farmers a day. */
  perWallet: { create: 3, move: 40, recover: 3 } satisfies Record<Purpose, number>,
  /** New wallets per internet connection: a family or an office on one line. */
  newWalletsPerSource: 5,
  /** Everyone together, in gwei. Three separate pots, so a flood of new wallets can't stop payments, or payments a recovery. */
  total: { create: 4_000_000, move: 15_000_000, recover: 1_000_000 } satisfies Record<Purpose, number>,
  /** The most one operation may cost, in gwei. Above it the network is unusually expensive, and we wait. */
  perOperation: 500_000,
};
export type Limits = typeof LIMITS;
export const DAY_MS = 24 * 60 * 60 * 1000;
