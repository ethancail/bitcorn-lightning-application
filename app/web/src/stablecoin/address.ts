// Showing a 0x address.

/** "0xc25d…059f". Never where a member checks who they pay: use the full one. */
export function shortAddress(address: string): string {
  if (!address.startsWith("0x") || address.length < 12) return address;
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

/** ["0x", "c25d", "8e07", …], the whole address, so two can be compared by eye. */
export function inFours(address: string): string[] {
  return ["0x", ...(address.replace(/^0x/i, "").match(/.{1,4}/g) ?? [])];
}
