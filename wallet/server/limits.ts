// What BitCorn pays for in any 24 hours. These are Ethan's numbers to change, here and
// nowhere else. Why these: reports/bitcorn-wallet.md and bitcorn-wallet-fixes.md; what they stop: SECURITY.md.
//
// Every operation is counted at the MOST it could cost before Coinbase is asked to pay,
// and at its real cost once it is done. One that never ran is given back a minute or so after
// the sponsor's yes has ended. So the totals are ceilings that can't be passed.
// 1 gwei = a billionth of an ETH. At $1,472 an ETH, 1,000,000 gwei is about $1.47. A real
// payment cost 3,464 gwei on 2026-12-22, half a cent.

export type Purpose = "create" | "move" | "recover";
export type Counted = "calls" | "recoveries" | "looks";

export const LIMITS = {
  /** Operations per wallet. `move` is paying and sending together: a busy buyer pays 20 to 30 farmers a day. The last few are kept for a recovery. */
  perWallet: { move: 40, recover: 45 },
  /**
   * What one part of the internet may use: first one connection, then the blocks around it, because one person can hold a
   * whole block of addresses. The wider ones are looser: a phone company can have many members in one block.
   * The first four are for one hour by the clock, so whoever uses them up shuts their neighbours out for under an hour.
   *   calls: calls to Coinbase before a yes. A payment takes three, so 300 is 100 payments an hour behind one line.
   *   recoveries: the same, for getting back into a wallet. Counted apart, so payments can't use up a recovery's.
   *   looks: questions about what became of an operation. They go to the Base node, at most 4 calls each. A payment asks a few times, a slow one about 30.
   *   newWallets: wallets we hadn't met. A family or an office on one line.
   *   share: the part of each pot it can hold at one time. A place nobody used comes back in about 3 minutes and can be taken again, so this one can be held for as long as somebody keeps asking.
   */
  perSource: [
    /* one IPv4 address, or an IPv6 /56 */ { calls: 300, recoveries: 60, looks: 1_000, newWallets: 5, share: 0.1 },
    /* the /24, or the IPv6 /48         */ { calls: 900, recoveries: 180, looks: 3_000, newWallets: 10, share: 0.2 },
    /* the /16, or the IPv6 /32         */ { calls: 3_000, recoveries: 600, looks: 10_000, newWallets: 40, share: 0.5 },
  ],
  /** Calls an hour for getting back into one wallet BitCorn already knows, once its connection's calls are used up. It is room for calls only: the connection's share of the pot still holds, or one connection could fill the pot by naming wallets we know. It is the wallet's, whoever asks from wherever: only someone who names that very wallet can use it up, and all of it together is this many times the number of wallets. */
  ownRecoveries: 9,
  /** How often one operation we agreed to may be handed to the bundler. Counted for the operation, not the connection: a neighbour can't use it up. */
  sendsPerOperation: 3,
  /** Everyone together, in gwei. Three separate pots, so a flood of new wallets can't stop payments, or payments a recovery. */
  total: { create: 4_000_000, move: 15_000_000, recover: 4_000_000 } satisfies Record<Purpose, number>,
  /** The most one operation may cost, in gwei. The window holds to it too, whatever the server says. Above it the network is unusually expensive, and we wait. No more than one share of the smallest pot. */
  perOperation: 400_000,
  /** The most gas one operation may be counted at. An ordinary one is about 2,900,000 by the same count. */
  gasPerOperation: 4_000_000,
};
export const DAY_MS = 24 * 60 * 60 * 1000;
