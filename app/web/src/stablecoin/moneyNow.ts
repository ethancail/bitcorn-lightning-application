// How much money the member has, as this page can best say it.
//
// The node reads the balance once a minute while the page is open, and one that has just
// opened can get a figure of ten minutes ago when BitCorn's server is slow. The network's
// nodes can be a moment behind each other. So a balance is never shown without asking what it includes:
// what has left and isn't in it yet comes off it. Otherwise a member who has just
// moved all their money still sees it, thinks that it failed, and does it again.
//
// Pure of React and the network (useMoney.ts supplies both).

/** One look at the balance. */
export interface Read {
  units: bigint;
  /** The newest block that is certainly in it. */
  block: number;
  /** The newest block that can be in it. Left out: `block` is that. */
  newest?: number;
  /** When it was read, by this browser's clock. */
  at: number;
}
/** Money that went out, or came in, for certain. */
export interface Moved {
  /** null: not known. */
  units: bigint | null;
  into: boolean;
  /** null until the network's record has been read. */
  block: number | null;
  /** When this page heard of it. It had gone by then. */
  heard: number;
  /** The node has it among its payments. It reads the balance before it looks for payments, so its own figure has it too, unless this page still holds one from before. */
  onNode?: boolean;
}

/** A balance read this long after something was confirmed has it, as far as anybody can say who doesn't know its block. */
const SURELY_IN_MS = 60_000;

/** By the block, when that is known, and then by nothing else: a node of the network's can be minutes behind. */
const isIn = (read: Read, m: Moved): boolean => (m.block !== null ? read.block >= m.block : read.at >= m.heard + SURELY_IN_MS);
/** The node had already counted it when it read this balance. */
const counted = (read: Read, m: Moved): boolean => m.onNode === true && (m.block === null || (read.newest ?? Infinity) >= m.block);

/**
 * The page's own read counts, because it says which block it is of. The node's takes its place once it surely has newer blocks, or is a good deal newer.
 * `missing`: money that came in isn't in this figure yet.
 */
export function moneyNow(network: Read | null, node: Read | null, moved: readonly Moved[]): { units: bigint; missing: boolean } | null {
  const read = network && (!node || (network.block >= node.block && network.at >= node.at - SURELY_IN_MS)) ? network : node;
  if (!read) return null;
  const not = moved.filter((m) => !isIn(read, m) && !(read === node && counted(read, m)));
  const left = not.reduce((sum, m) => sum + (m.into ? 0n : m.units ?? 0n), 0n);
  return { units: left > read.units ? 0n : read.units - left, missing: not.some((m) => m.into) };
}
/** Is there anything that a newer look would still change? */
export const isBehind = (network: Read | null, moved: readonly Moved[]): boolean => !network || moved.some((m) => !isIn(network, m));
