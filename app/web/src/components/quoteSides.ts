// Which side of a swap pays which fee (loopout.go and loopin.go at v0.33: the
// swap service's fee is taken in Lightning, the Bitcoin network fee from the wallet).

/** Loop Out: the wallet gets the amount less the network fee; the swap fee
 *  leaves the connection on top of the amount. */
export function loopOutReceivedSats(q: { amount_sat: number; miner_fee_sat?: number }): number {
  return q.amount_sat - (q.miner_fee_sat ?? 0);
}

/** Loop In: the connection gets the amount less the swap fee; the network fee
 *  leaves the wallet on top of the amount. */
export function loopInReceivedSats(q: { amount_sat: number; swap_fee_sat?: number }): number {
  return q.amount_sat - (q.swap_fee_sat ?? 0);
}
