// guards: money, integrity
// catches: two payments sharing a reference; and a payment that went taken for one that didn't, because the node's list was believed too soon,
// for another network or router than the payment's, or when nobody could say how far it goes.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { askedHere } from "./askedHere";
import type { AskedPayment } from "./client";
import { lookInList, newTradeRef, type Reads } from "./tradeRef";

const [ROUTER, OLD_ROUTER] = [`0x${"Aa".repeat(20)}`, `0x${"bb".repeat(20)}`];
const REF = `0x${"11".repeat(32)}` as const;
const CHAIN = 84532;
const MINUTE = 60_000;
const ASKED = 1_900_000_000_000;
/** Now: the newest block that can have been read twice was made some time ago. */
const NOW = ASKED + 120 * MINUTE;
beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ["Date"] }); });
afterEach(() => { vi.useRealTimers(); });

it("every reference is new, and none is the empty one", () => {
  const all = Array.from({ length: 50 }, newTradeRef);
  expect(new Set(all).size).toBe(50);
  for (const r of all) expect(r).toMatch(/^0x(?!0{64})[0-9a-f]{64}$/);
});

/** What the page makes of one payment in doubt, last asked for at ASKED. `made`: when the network made the block up to which the node's list is whole. */
const look = async (over: { to?: object | null | undefined; made?: number | null; read?: Partial<Reads>; router?: string | null } = {}) => {
  const { made = ASKED + 86 * MINUTE, read = {}, router = ROUTER } = over;
  const to = "to" in over ? over.to : {};
  const found = await lookInList({
    completeTo: async () => (!to ? to : { chain_id: CHAIN, settlement_router_address: ROUTER.toLowerCase(), block_number: 7, ...to }) as never,
    timeOf: async () => { if (made === null) throw new Error("no answer"); return made; },
    notListed: async () => [{ trade_ref: REF, state: "maybe" } as AskedPayment],
    ...read,
  }, CHAIN, () => ({ last: ASKED, router }));
  return found.get(REF);
};

it("a payment would be in the node's list once that is whole, for its own network and router, past the last moment it can have left; and not before", async () => {
  expect(await look()).toBe("over");
  expect(await look({ made: ASKED + 85 * MINUTE })).toBe("looking");
  for (const [why, unknown] of Object.entries({
    "nothing is promised yet": { to: null }, "an older node": { to: undefined }, "another router": { to: { settlement_router_address: OLD_ROUTER } }, "another network": { to: { chain_id: 8453 } },
    "asked for through a router nobody knows": { router: null }, "no time for the block": { made: null }, "no answer": { read: { completeTo: async () => { throw new Error("down"); } } },
  })) expect(await look(unknown), why).toBe("can't");
});

it("a browser that can't ask the network goes by the time that the node gives for that block, and by the same rule", async () => {
  for (const [minutes, says] of [[86, "over"], [85, "looking"]] as const) expect(await look({ made: null, to: { made_at: ASKED + minutes * MINUTE } }), says).toBe(says);
});

// catches: a payment asked for a minute ago called missing by the block times of another network, which run months ahead (review G, 3)
it("a time that lies in the future is nobody's: not the node's, which the page then asks the network about itself, nor the network's", async () => {
  const later = NOW + 11 * MINUTE;
  expect(await look({ made: ASKED + 60 * MINUTE, to: { made_at: later } })).toBe("looking");
  for (const to of [{}, { made_at: later }]) expect(await look({ made: later, to })).toBe("can't");
  expect(await look({ made: null, to: { made_at: NOW + 9 * MINUTE } })).toBe("over"); // a clock may be so wrong
});

it("one that the node finds while the page is looking isn't called missing", async () => {
  // The node is at block 6, without the payment. Between any two of the page's reads it reads the next part, finds the payment there, and promises that part.
  let reads = 0;
  const found = () => reads++ > 0;
  expect(await look({ read: {
    completeTo: async () => ({ chain_id: CHAIN, settlement_router_address: ROUTER, block_number: found() ? 7 : 6 }),
    timeOf: async (block) => ASKED + (block === 7 ? 90 : 60) * MINUTE,
    notListed: async () => (found() ? [] : [{ trade_ref: REF, state: "maybe" } as AskedPayment]),
  } })).not.toBe("over");
});

it("asked for through one router and then another, no one router's list answers for it", () => {
  const kept = new Map<string, string>();
  const here = askedHere(() => ({ getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) }) as unknown as Storage);
  here.askAnew(REF, OLD_ROUTER);
  expect(here.of(REF)!.router).toBe(OLD_ROUTER);
  for (let i = 0; i < 2; i++) { here.askAnew(REF, ROUTER); expect(here.of(REF)!.router).toBeNull(); }
});
