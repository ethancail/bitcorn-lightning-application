// What BitCorn pays for in any 24 hours. These are Ethan's numbers to change, here and
// nowhere else. Why these: reports/bitcorn-wallet.md; what they stop: SECURITY.md.
//
// Every operation is counted at the MOST it could cost before Coinbase is asked to pay,
// and at its real cost once it is done. So the totals are ceilings that can't be passed.
// 1 gwei = a billionth of an ETH. At $1,472 an ETH, 1,000,000 gwei is about $1.47. A real
// payment cost 3,464 gwei on 2026-12-22, half a cent.

export type Purpose = "create" | "move" | "recover";

export const LIMITS = {
  /** Operations per wallet. `move` is paying and sending together: a busy buyer pays 20 to 30 farmers a day. The last few are kept for a recovery. */
  perWallet: { move: 40, recover: 45 },
  /** New wallets per internet connection: a family or an office on one line. */
  newWalletsPerSource: 5,
  /** Requests of any kind per internet connection: two busy buyers behind one line, with room for second tries. */
  requestsPerSource: 100,
  /** Everyone together, in gwei. Three separate pots, so a flood of new wallets can't stop payments, or payments a recovery. */
  total: { create: 4_000_000, move: 15_000_000, recover: 4_000_000 } satisfies Record<Purpose, number>,
  /** The part of each pot one internet connection can hold: it takes ten to empty one. */
  sharePerSource: 0.1,
  /** The most one operation may cost, in gwei. The window holds to it too, whatever the server says. Above it the network is unusually expensive, and we wait. No more than one share of the smallest pot. */
  perOperation: 400_000,
  /** The most gas one operation may be counted at. An ordinary one is about 2,900,000 by the same count. */
  gasPerOperation: 4_000_000,
};
export const DAY_MS = 24 * 60 * 60 * 1000;
