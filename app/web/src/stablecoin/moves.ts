// Money moved out of the BitCorn wallet, and brought into it from MetaMask, as this
// browser asked for it. Neither is a payment through BitCorn, so the node knows of
// neither, and the network's record can't tell one move from another like it. Each
// has the id of the request it was asked by, and the wallet knows it by that.
//
// It holds two things:
//   - A DOUBT: asked for, and nobody has said how it ended. It stays until the
//     wallet answers for that very request, or the member takes it off the list.
//     No answer about another request settles it, however alike the two are.
//   - What went, for the list of payments and for the balance.
//
// In this browser and not on the node: the node's API has no login, so any device
// on the farm's network could take a doubt away there, and the money would be sent
// a second time.

import type { Hex } from "viem";

const KEY = "bitcorn:stablecoin:moves";
/** Those that went. A doubt is never dropped to make room. */
const KEEP = 500;

export interface Move {
  /** The request's own. */
  id: string;
  kind: "send" | "collect";
  /** Small letters, like the node's. */
  wallet: string;
  /** Where it went to; null for money that came in. */
  to: string | null;
  /** null for money that came in, until the network's record has been read: the wallet doesn't say. */
  units: string | null;
  /** What the member called that place when they moved it. */
  name: string | null;
  /** First asked for. */
  at: number;
  /** How often it was asked for. */
  times: number;
  state: "maybe" | "sent";
  /** The wallet was asked about it, and doesn't remember it: nobody but the member can find out what became of it. */
  forgotten?: true;
  /** When the wallet said that it went. */
  sentAt?: number;
  txHash?: Hex;
  block?: number;
}
export interface MoveAsk { type: "send" | "collect"; id: string; address: string; recipient?: string; amount?: string; name?: string; nth?: number }

export function movesHere(store: () => Storage) {
  const all = (): Move[] => {
    try {
      const kept: unknown = JSON.parse(store().getItem(KEY) ?? "[]");
      return Array.isArray(kept) ? kept.filter((m) => typeof m?.id === "string" && typeof m.at === "number") : [];
    } catch {
      return [];
    }
  };
  const write = (now: Move[]): void => {
    const went = now.filter((m) => m.state === "sent").slice(-KEEP);
    store().setItem(KEY, JSON.stringify(now.filter((m) => m.state !== "sent" || went.includes(m))));
  };
  const change = (id: string, how: (was: Move) => Partial<Move>): void => write(all().map((m) => (m.id === id ? { ...m, ...how(m) } : m)));

  return {
    KEY, all,
    /** It is among those that went. */
    went: (id: string): Move | undefined => all().find((m) => m.id === id && m.state === "sent"),
    forgot: (id: string): void => change(id, () => ({ forgotten: true })),
    /** About to be asked of the wallet. The how-manieth time that is: after the last one on this page (`nth`), also when the store was emptied since. */
    asked(ask: MoveAsk, now = Date.now()): number {
      const was = all().find((m) => m.id === ask.id);
      const times = Math.max(was?.times ?? 0, ask.nth ?? 0) + 1;
      if (was) change(ask.id, () => ({ times }));
      else write([...all(), { id: ask.id, kind: ask.type, wallet: ask.address.toLowerCase(), to: ask.recipient?.toLowerCase() ?? null, units: ask.amount ?? null, name: ask.name ?? null, at: now, times, state: "maybe" }]);
      return times;
    },
    /** The wallet's own no to this request: it sent nothing, and never will. */
    over: (id: string): void => write(all().filter((m) => m.id !== id || m.state === "sent")),
    /**
     * The window was closed after it had said that nothing had left. That speaks for that one window. Asked for only once, there is no other, and it is
     * over: true. Asked for again, in whatever tab, another window can have sent it, or still can.
     */
    closed(id: string, nth = 1): boolean {
      if (Math.max(all().find((m) => m.id === id)?.times ?? 1, nth) > 1) return false;
      this.over(id);
      return true;
    },
    sent: (id: string, txHash?: Hex, now = Date.now()): void => change(id, (was) => ({ state: "sent", sentAt: was.sentAt ?? now, ...(txHash ? { txHash } : {}) })),
    /** What the network's record of its transaction says. */
    seen: (id: string, block: number, units?: bigint): void => change(id, (was) => ({ block, units: was.units ?? units?.toString() ?? null })),
    /** Taken off the list by the member. */
    dismiss: (id: string): void => write(all().filter((m) => m.id !== id)),
  };
}
export type MovesHere = ReturnType<typeof movesHere>;
