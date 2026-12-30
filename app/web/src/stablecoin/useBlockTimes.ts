// When payments happened: the time of the block each one is in.
//
// The node gives it with the payment (`block_made_at`) where it knows it. It doesn't for
// one it stored before it kept times, or while the Worker gives none, and when it SAW a
// payment can be days later (a node that was off, or a wallet linked later). A block's
// number says nothing about its time either: Base's blocks have changed pace, on both
// networks, in the autumn of 2026. So the network is asked for such a block, once, and
// its time kept: that never changes.

import { useEffect, useState } from "react";
import { usePublicClient } from "wagmi";
import type { SettlementRow } from "./client";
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

/** The time of these payments' blocks in ms, or undefined while it isn't known. */
export function useBlockTimes(rows: readonly Pick<SettlementRow, "block_number" | "block_made_at">[]): (block: number) => number | undefined {
  const client = usePublicClient({ chainId: DEFAULT_CHAIN.id });
  const [times, setTimes] = useState(read);
  const told = new Map(rows.flatMap((r) => (r.block_made_at == null ? [] : [[r.block_number, r.block_made_at] as const])));
  const missing = [...new Set(rows.map((r) => r.block_number))].filter((b) => !told.has(b) && times[b] === undefined).join();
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
  return (block) => told.get(block) ?? times[block];
}

/** "Dec 3", with the year when it isn't this one. */
export const dayOf = (ms: number, now = new Date()): string => {
  const day = new Date(ms);
  return day.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(day.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
};
/** "today at 10:23 AM", or "on Dec 3 at 10:23 AM". */
export const dayAtTime = (ms: number, now = new Date()): string =>
  `${new Date(ms).toDateString() === now.toDateString() ? "today" : `on ${dayOf(ms, now)}`} at ${new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
/** ", on Dec 3", to go after what was paid then. Nothing while the day isn't known. */
export const onDay = (ms: number | undefined): string => (ms === undefined ? "" : `, on ${dayOf(ms).replaceAll(" ", "\u00a0")}`);
export const dayAndTime = (ms: number): string => new Date(ms).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
