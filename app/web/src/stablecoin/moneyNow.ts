// How much money the member has, as this page can best say it.
//
// The node reads the balance once a minute, and the network's nodes can be a moment
// behind each other. So a balance is never shown without asking what it includes:
// what has left and isn't in it yet comes off it. Otherwise a member who has just
// moved all their money still sees it, thinks that it failed, and does it again.
//
// Pure of React and the network (useMoney.ts supplies both).

/** One look at the balance. */
export interface Read {
  units: bigint;
  /** The newest block that is certainly in it. */
  block: number;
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
  /** The node has it among its payments. It reads the balance before it looks for payments, so its own figure has it too. */
  onNode?: boolean;
}

/** A balance read this long after something was confirmed has it, whichever of the network's nodes was asked. */
const SURELY_IN_MS = 60_000;

const isIn = (read: Read, m: Moved): boolean => (m.block !== null && read.block >= m.block) || read.at >= m.heard + SURELY_IN_MS;

/**
 * The page's own read counts, because it says which block it is of. The node's takes its place once it surely has newer blocks, or is a good deal newer.
 * `missing`: money that came in isn't in this figure yet.
 */
export function moneyNow(network: Read | null, node: Read | null, moved: readonly Moved[]): { units: bigint; missing: boolean } | null {
  const read = network && (!node || (network.block >= node.block && network.at >= node.at - SURELY_IN_MS)) ? network : node;
  if (!read) return null;
  const not = moved.filter((m) => !isIn(read, m) && !(m.onNode && read === node));
  const left = not.reduce((sum, m) => sum + (m.into ? 0n : m.units ?? 0n), 0n);
  return { units: left > read.units ? 0n : read.units - left, missing: not.some((m) => m.into) };
}
/** Is there anything that a newer look would still change? */
export const isBehind = (network: Read | null, moved: readonly Moved[]): boolean => !network || moved.some((m) => !isIn(network, m));
