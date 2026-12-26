// When payments happened: the time of the block each one is in.
//
// The node has only when it SAW a payment, which can be days later (a node that was
// off, or a wallet linked later). And a block's number says nothing about its time:
// Base's blocks have changed pace, on both networks, in the autumn of 2026. So each
// block is asked for once, and its time kept: that never changes.

import { useEffect, useState } from "react";
import { usePublicClient } from "wagmi";
import { DEFAULT_CHAIN } from "./wagmi";

const KEY = `bitcorn:block-times:${DEFAULT_CHAIN.id}`;
const KEEP = 5_000;
const AT_ONCE = 4;
const AGAIN_MS = 30_000;

const read = (): Record<string, number> => {
  try { return (JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, number> | null) ?? {}; } catch { return {}; }
};
const write = (times: Record<string, number>): void => {
  try { localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(Object.entries(times).slice(-KEEP)))); } catch { /* asked again next time */ }
};

/** The time of a block in ms, or undefined while it isn't known. */
export function useBlockTimes(blocks: number[]): (block: number) => number | undefined {
  const client = usePublicClient({ chainId: DEFAULT_CHAIN.id });
  const [times, setTimes] = useState(read);
  const missing = [...new Set(blocks)].filter((b) => times[b] === undefined).join();
  useEffect(() => {
    if (!client || !missing) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const ask = async (left: string[]): Promise<void> => {
      if (left.length === 0 || stopped) return;
      const got = await Promise.all(left.slice(0, AT_ONCE).map((b) => client.getBlock({ blockNumber: BigInt(b) }).then((x) => [b, Number(x.timestamp) * 1000] as const, () => null)));
      if (stopped) return;
      const known = got.filter((x) => x !== null);
      if (known.length > 0) {
        const more = Object.fromEntries(known);
        write({ ...read(), ...more });
        return setTimes((was) => ({ ...was, ...more })); // the effect goes on with those still missing. Those known here stay, also when they can't be kept
      }
      timer = setTimeout(() => void ask(left), AGAIN_MS);
    };
    void ask(missing.split(","));
    return () => { stopped = true; clearTimeout(timer); };
  }, [client, missing]);
  return (block) => times[block];
}

/** "Dec 3", with the year when it isn't this one. */
export const dayOf = (ms: number, now = new Date()): string => {
  const day = new Date(ms);
  return day.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(day.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
};
export const dayAndTime = (ms: number): string => new Date(ms).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
