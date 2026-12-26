// How much this page asks of the network's public node to look for payments.
//
// That node is free and everybody's, and it refuses a browser that asks too much:
// this page then has no balances and no checks before a payment either. (On
// 2026-12-26 Base's main node refused every search from one computer, and answered
// the rest.) So there is a pause between two questions, none is asked again by
// itself when it is refused, and in any hour one page asks so many at most.
//
// Balances, checks and dates don't go through here. They are few.

import type { PublicClient } from "viem";

type Client = Pick<PublicClient, "getLogs" | "getBlock">;

/** For all the payments one page looks for together. One payment takes about 140, once, however long ago it was. */
export const MOST_AN_HOUR = 300;
/** Of those, what looking in the background may use. The rest is kept for the payment that the member is asking about right now. */
export const IN_THE_BACKGROUND = 220;
const PAUSE_MS = 100;
const HOUR_MS = 60 * 60_000;

/** The same client, sparing. `most`: this caller stops when the page has asked so many in the last hour. It throws then: that is "can't say", never "not there". */
export function sparing(client: Client, { now = Date.now, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) } = {}): (most: number) => Client {
  let asked: number[] = [];
  let last: Promise<unknown> = Promise.resolve();
  const wait = (most: number): Promise<void> => {
    const mine = last.then(async () => {
      asked = asked.filter((at) => at > now() - HOUR_MS);
      if (asked.length >= most) throw new Error("this page has asked the network's node enough for now");
      const since = now() - (asked.at(-1) ?? 0);
      if (since < PAUSE_MS) await sleep(PAUSE_MS - since);
      asked.push(now());
    });
    last = mine.catch(() => {});
    return mine;
  };
  return (most) => ({
    getLogs: async (q: never) => { await wait(most); return client.getLogs(q); },
    getBlock: async (q: never) => { await wait(most); return client.getBlock(q); },
  }) as unknown as Client;
}
