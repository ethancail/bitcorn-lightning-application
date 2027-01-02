// What BitCorn pays for in any 24 hours, and how many dollars it passes on. These are Ethan's numbers to change, here and
// nowhere else. What they stop: SECURITY.md.
//
// BitCorn pays for members. A member's node gets a ticket for them (server/index.ts, /ticket), and what the ticket pays for is
// counted to that member, wherever they are. Two things work without one, for a wallet that belonged to a member, because
// whoever lost everything may have no node: getting back in, and sending their own money out. Those have small room of their own,
// for each wallet and in the pots, so that nobody else can use it up.
//
// Every operation is counted at the MOST it could cost before Coinbase is asked to pay,
// and at its real cost once it is done. One that never ran is given back a minute or so after
// the sponsor's yes has ended. So the totals are ceilings for what is agreed to in a day (SECURITY.md has what that leaves).
// 1 gwei = a billionth of an ETH. At $1,472 an ETH, 1,000,000 gwei is about $1.47. A real
// payment cost 3,464 gwei on 2026-12-22, half a cent.

/** `recover` and `out` are the two that work without a ticket: getting back in, and sending out. With one, sending is a `move`. */
export type Purpose = "create" | "move" | "recover" | "out";
/** What is paid from together. `member`: all that a member's ticket pays for, but for new wallets. `recover` and `out`: only what is asked for without one. */
export type Pot = "create" | "member" | "recover" | "out";

export const LIMITS = {
  /**
   * What members may pay through BitCorn in 24 hours, in dollars of USDC, BitCorn's fee among them: Ethan, 2026-12-30. Raising one is a new decision of his. Paying alone counts.
   * Sending out and bringing in don't: a member can always take all of their money out.
   */
  dollars: { aPayment: 1_000, aMemberADay: 2_500, aDayInAll: 10_000 },
  /**
   * A ticket is good for an hour: long enough to write 12 words on paper before the wallet is made. `uses`: how often one may
   * be asked with, each time three calls to Coinbase. "Try again" is a use. So a copied ticket can't use up its member's hour.
   */
  ticket: { minutes: 60, uses: 10 },
  perMember: {
    /** In one hour by the clock. A payment takes one ticket and three calls to Coinbase. */
    tickets: 60, calls: 300,
    /** In 24 hours. `create` is wallets. `move` is paying and sending together: a busy buyer pays 20 to 30 farmers a day. Over it, getting back in and sending go as without a ticket. */
    aDay: { create: 3, move: 40, recover: 5, out: 0 } satisfies Record<Purpose, number>,
    /** Making one wallet, and finishing it when that stopped halfway: so many operations a day. */
    triesPerWallet: 3,
    /**
     * How many wallets of one member BitCorn ever remembers as a member's. Each has a little room without a ticket, so this is what
     * keeps one member from holding a pot that way. Over it no new one is made: a wallet we don't remember couldn't be got back into.
     */
    wallets: 20,
    /** The part of each pot one member can hold at one time. */
    share: 0.1,
  },
  withoutTicket: {
    /** In 24 hours, for all the wallets of one member together, or having many would be a way round their day. Only what ran counts, or was handed on to be sent, and only the wallets' own keys can sign that. */
    perMember: {
      aDay: { recover: 5, out: 10 },
      /**
       * The part of each of those two pots that the wallets of one member can hold at one time, but for the first places of each wallet (`perWallet.aDay`). The day alone doesn't
       * hold them to that: what ran at a nonce is only counted once the record has been read, minutes later, and until then one place after another can be asked for.
       */
      share: 0.1,
    },
    /**
     * `aDay`: of those, what each wallet always has, however much the member's other wallets have used. Not every wallet counted to a
     * member has to be theirs, and nobody may keep them from their money. So 20 wallets make at most 43 recoveries and 48 sends a day.
     * `calls`: for one wallet, once its connection's calls are used up: a neighbour can't use these up without naming that very wallet.
     */
    perWallet: { aDay: { recover: 2, out: 2 }, calls: 9 },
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
  /** This one and `reads` are counted in memory, and written down now and then (`count` in ledger.ts). Questions an hour about what became of an operation, for a connection and the blocks around it. They go to the Base node, at most 3 calls each. A payment asks a few times, a slow one about 30. */
  looks: [1_000, 3_000, 10_000],
  /**
   * Plain reads of the chain an hour (`/rpc`), for a connection and the blocks around it. Each is one call to the Base node. Counted on 2026-12-26 for a wallet with 3 keys: a payment
   * takes 19, from the window opening to its end, and one more when it is tapped so late that its price is asked for anew; the wallet's own page 12, linking 11, getting back in 26. So one connection has
   * room for six members who each make a whole day's 40 payments in the same hour.
   */
  reads: [5_000, 15_000, 50_000],
  /**
   * Questions an hour to the Base node about places in the book that a look before didn't settle, all of them together: 14,400 a day at most. One place takes about 8 each time
   * it is searched for, and that is about 20 times in a day (ledger.ts, `alarm`). Over it they wait for the next hour, those waiting longest first.
   */
  again: 600,
  /** How often one operation we agreed to may be handed to the bundler. Counted for the operation: nobody else can use it up. */
  sendsPerOperation: 3,
  /**
   * How often in an hour one operation we agreed to may be brought to us to be sent, whatever its signature: each time costs 3 calls to the Base node, before anybody knows whether
   * the wallet's own key signed it. Counted for the operation and not for the connection, so no neighbour can use it up. A window brings each one once.
   */
  triesPerOperation: 10,
  /** Everyone together, in gwei. Separate pots, so that a rush of one thing can't stop another, and nobody without a ticket can fill what members with one are paid from. */
  total: { create: 4_000_000, member: 11_000_000, recover: 4_000_000, out: 4_000_000 } satisfies Record<Pot, number>,
  /** The most one operation may cost, in gwei. The window holds to it too, whatever the server says. Above it the network is unusually expensive, and we wait. No more than one share of the smallest pot. */
  perOperation: 400_000,
  /** The most gas one operation may be counted at. An ordinary one is about 2,900,000 by the same count. */
  gasPerOperation: 4_000_000,
};
/** One dollar, as USDC counts. */
export const DOLLAR = 1_000_000;
export const DAY_MS = 24 * 60 * 60 * 1000;
