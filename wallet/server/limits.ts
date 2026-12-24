// What BitCorn pays for in any 24 hours. These are Ethan's numbers to change, here and
// nowhere else. What they stop: SECURITY.md.
//
// BitCorn pays for members. A member's node gets a ticket for them (server/index.ts, /ticket), and what the ticket pays for is
// counted to that member, wherever they are. Two things work without one, for a wallet that belonged to a member, because
// whoever lost everything may have no node: getting back in, and sending their own money out. Those have small room of their own.
//
// Every operation is counted at the MOST it could cost before Coinbase is asked to pay,
// and at its real cost once it is done. One that never ran is given back a minute or so after
// the sponsor's yes has ended. So the totals are ceilings that can't be passed.
// 1 gwei = a billionth of an ETH. At $1,472 an ETH, 1,000,000 gwei is about $1.47. A real
// payment cost 3,464 gwei on 2026-12-22, half a cent.

/** `recover` and `out` are the two that work without a ticket: getting back in, and sending out. */
export type Purpose = "create" | "move" | "recover" | "out";

export const LIMITS = {
  /**
   * A ticket is good for an hour: long enough to write 12 words on paper before the wallet is made. `uses`: how often one may
   * be asked with, each time three calls to Coinbase. "Try again" is a use. So a copied ticket can't use up its member's hour.
   */
  ticket: { minutes: 60, uses: 10 },
  perMember: {
    /** In one hour by the clock. A payment takes one ticket and three calls to Coinbase. */
    tickets: 60, calls: 300,
    /** In 24 hours. `move` is paying and sending together: a busy buyer pays 20 to 30 farmers a day. */
    aDay: { create: 3, move: 40, recover: 5, out: 0 } satisfies Record<Purpose, number>,
    /**
     * How many wallets of one member BitCorn ever remembers as a member's. Each has a little room without a ticket, so this is what
     * keeps one member from holding a pot that way. Over it no new one is made: a wallet we don't remember couldn't be got back into.
     */
    wallets: 20,
    /** The part of each pot one member can hold at one time. */
    share: 0.1,
  },
  withoutTicket: {
    /** In 24 hours, for all the wallets of one member together, or having many would be a way round their day. Only what really ran counts, and only their own keys can make it run. */
    perMember: { aDay: { recover: 5, out: 10 } },
    /** For one of those wallets, once its connection's calls are used up: a neighbour can't use these up without naming that very wallet. */
    perWallet: { calls: 9 },
    /**
     * What one part of the internet may use: first one connection, then the blocks around it, because one person can hold a
     * whole block of addresses. `calls` are for one hour by the clock, `share` is the part of each pot it can hold at one time.
     */
    perSource: [
      /* one IPv4 address, or an IPv6 /56 */ { calls: 60, share: 0.1 },
      /* the /24, or the IPv6 /48         */ { calls: 180, share: 0.2 },
      /* the /16, or the IPv6 /32         */ { calls: 600, share: 0.5 },
    ],
  },
  /** Questions an hour about what became of an operation, for a connection and the blocks around it. They go to the Base node, at most 4 calls each. A payment asks a few times, a slow one about 30. */
  looks: [1_000, 3_000, 10_000],
  /** How often one operation we agreed to may be handed to the bundler. Counted for the operation: nobody else can use it up. */
  sendsPerOperation: 3,
  /** Everyone together, in gwei. Separate pots, so that a rush of one thing can't stop another. */
  total: { create: 4_000_000, move: 11_000_000, recover: 4_000_000, out: 4_000_000 } satisfies Record<Purpose, number>,
  /** The most one operation may cost, in gwei. The window holds to it too, whatever the server says. Above it the network is unusually expensive, and we wait. No more than one share of the smallest pot. */
  perOperation: 400_000,
  /** The most gas one operation may be counted at. An ordinary one is about 2,900,000 by the same count. */
  gasPerOperation: 4_000_000,
};
export const DAY_MS = 24 * 60 * 60 * 1000;
