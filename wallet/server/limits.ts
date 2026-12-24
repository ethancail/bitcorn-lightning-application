// What BitCorn pays for in any 24 hours. These are Ethan's numbers to change, here and
// nowhere else. Why these: reports/bitcorn-wallet.md and bitcorn-wallet-fixes.md; what they stop: SECURITY.md.
//
// Every operation is counted at the MOST it could cost before Coinbase is asked to pay,
// and at its real cost once it is done. One that never ran is given back when the sponsor's
// yes has ended. So the totals are ceilings that can't be passed.
// 1 gwei = a billionth of an ETH. At $1,472 an ETH, 1,000,000 gwei is about $1.47. A real
// payment cost 3,464 gwei on 2026-12-22, half a cent.

export type Purpose = "create" | "move" | "recover";
export type Counted = "calls" | "looks";

export const LIMITS = {
  /** Operations per wallet. `move` is paying and sending together: a busy buyer pays 20 to 30 farmers a day. The last few are kept for a recovery. */
  perWallet: { move: 40, recover: 45 },
  /**
   * What one part of the internet may use: first one connection, then the blocks around it, because one person can hold a
   * whole block of IPv6 addresses. The wider ones are looser: a phone company can have many members in one block.
   *   calls: calls to Coinbase. A payment takes four, so 400 is two busy buyers behind one line, with room for second tries.
   *   looks: questions about what became of an operation. They go to the Base node, not Coinbase. A payment asks a few times, a slow one about 30.
   *   newWallets: a family or an office on one line.
   *   share: the part of each pot it can hold at one time.
   */
  perSource: [
    /* an IPv4 address, or an IPv6 /56 */ { calls: 400, looks: 3_000, newWallets: 5, share: 0.1 },
    /* the IPv6 /48 around it          */ { calls: 1_200, looks: 9_000, newWallets: 10, share: 0.2 },
    /* the IPv6 /32 around that        */ { calls: 4_000, looks: 30_000, newWallets: 40, share: 0.5 },
  ],
  /** Everyone together, in gwei. Three separate pots, so a flood of new wallets can't stop payments, or payments a recovery. */
  total: { create: 4_000_000, move: 15_000_000, recover: 4_000_000 } satisfies Record<Purpose, number>,
  /** The most one operation may cost, in gwei. The window holds to it too, whatever the server says. Above it the network is unusually expensive, and we wait. No more than one share of the smallest pot. */
  perOperation: 400_000,
  /** The most gas one operation may be counted at. An ordinary one is about 2,900,000 by the same count. */
  gasPerOperation: 4_000_000,
};
export const DAY_MS = 24 * 60 * 60 * 1000;
