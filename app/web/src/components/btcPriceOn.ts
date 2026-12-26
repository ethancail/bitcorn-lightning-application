/** A row of data/power-law-data.json; `btc` is null past the end of the history. */
export type BtcDay = { date: string; btc: number | null };

/**
 * Bitcoin's price on a day (UTC): the bundled history, then Coinbase's last
 * year, then, for today only, the live price. Null when none knows it: the
 * charts leave a gap there, and never draw a past day at today's price.
 */
export function btcPriceOn(d: BtcDay, today: string, historic: Map<string, number>, livePrice: number): number | null {
  if (d.date > today) return null;
  return d.btc ?? historic.get(d.date) ?? (d.date === today && livePrice > 0 ? livePrice : null);
}
