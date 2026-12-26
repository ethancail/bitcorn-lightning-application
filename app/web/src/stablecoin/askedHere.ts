// What this browser knows of the payments it asked the BitCorn wallet for, in all
// its tabs together. Only it can ask its wallet again without risking a second
// payment, and only it can say that nothing was sent.
//
// THE ONE CHECK. "Nothing was sent" may be said of a payment only while
// saysNoneSent() holds: every request ever made for it is over, whichever tab made
// it, and the chain has been searched since the first of them where that is needed.
// A new request, from any tab, makes it untrue again by itself, so nobody has to
// take the words back.
//
// Requests are counted, and the count never goes back: `nth` is the one the wallet is
// told, and a "no" from the wallet holds for every request up to the one it names
// (conversation.ts, `upTo`), a window that is still loading included.

import { together, type Asked, type Searched } from "./tradeRef";

const KEY = "bitcorn:stablecoin:asked-here";
/** How far the chain has been searched for each payment, one asked for in another browser too, so that a page loaded again goes on from there. */
const SEARCHED = "bitcorn:stablecoin:searched";
const SEARCHES = 100;
const PAYMENTS = 500;
const IDS = 10;

export interface Here {
  ref: string;
  /** When it was asked for: it can only have left within some time of that. */
  asks: Asked[];
  /** How often, ever. */
  times: number;
  /** Every request up to this one is over: nothing leaves by it any more. */
  over: number;
  /** For so many requests it is certain that none sent it. */
  none: number;
  /** The last requests' names, as the node knows them. */
  ids: string[];
  /** What the member picked it by when they first asked for it, or null for an address alone. The names on the node can have changed since. */
  name?: string | null;
  /** The wallet was asked about it, and doesn't remember it. */
  forgotten?: true;
}

export function askedHere(store: () => Storage) {
  const all = (): Here[] => {
    try {
      const kept: unknown = JSON.parse(store().getItem(KEY) ?? "[]");
      if (!Array.isArray(kept)) return [];
      return kept.filter((x) => typeof x?.ref === "string" && Array.isArray(x.asks) && typeof x.times === "number").map((x): Here => ({ over: 0, none: 0, ids: [], ...x }));
    } catch {
      return [];
    }
  };
  const of = (ref: string): Here | undefined => all().find((x) => x.ref === ref);
  const keep = (is: Here): void => store().setItem(KEY, JSON.stringify([...all().filter((x) => x.ref !== is.ref), is].slice(-PAYMENTS)));
  const change = (ref: string, how: (was: Here) => Partial<Here>): void => { const was = of(ref); if (was) keep({ ...was, ...how(was) }); };
  const searches = (): [string, { parts: Record<string, unknown>[] }][] => {
    try {
      const kept: unknown = JSON.parse(store().getItem(SEARCHED) ?? "[]");
      return Array.isArray(kept) ? kept : [];
    } catch {
      return [];
    }
  };
  const allOver = (ref: string): boolean => { const it = of(ref); return it !== undefined && it.over >= it.times; };

  return {
    KEY, of, allOver,
    /** One more request. `last`: the one it follows on this page, for when the store was emptied since. */
    askAnew(ref: string, last = 0): number {
      const was = of(ref);
      const nth = Math.max(was?.times ?? 0, was?.over ?? 0, last) + 1;
      const now = Date.now();
      keep({ ...(was ?? { ref, over: 0, none: 0, ids: [] }), asks: together([...(was?.asks ?? []), { from: now, to: now }]), times: nth });
      return nth;
    },
    /**
     * The same, and whether nothing asked before can have sent it. `listed`: the node lists it as one that went, or may have. Then it has been asked for
     * at least once, also when this browser doesn't know of it any more: its own count goes with its stored data.
     */
    askNext(ref: string, last = 0, listed = false): { nth: number; firstTry: boolean } {
      const before = of(ref)?.times ?? (last || Number(listed));
      const firstTry = before === 0 || (!listed && this.saysNoneSent(ref));
      return { nth: this.askAnew(ref, before), firstTry };
    },
    /** Only the first time: asked for again, it is the same payment, to whom it was then. */
    picked: (ref: string, name: string | null) => change(ref, (was) => (was.name === undefined ? { name } : {})),
    /** What that request is called. */
    named: (ref: string, id: string) => change(ref, (was) => ({ ids: [...was.ids, id].slice(-IDS) })),
    /** The wallet's own no, for every request up to this one: it remembers them. */
    isOver: (ref: string, upTo: number) => change(ref, (was) => ({ over: Math.max(was.over, upTo) })),
    /** The window of this one request was closed with nothing sent, or its wallet said no and doesn't remember those before it. It speaks for no other, so it only counts when those before it are over. */
    wasClosed: (ref: string, nth: number) => change(ref, (was) => (was.over >= nth - 1 ? { over: Math.max(was.over, nth) } : {})),
    /** The chain has been searched and doesn't have it, or needn't be. The names of the requests that this settles; none when one was made meanwhile. */
    noneSent(ref: string): string[] {
      if (!allOver(ref)) return [];
      change(ref, (was) => ({ none: was.times }));
      return of(ref)!.ids;
    },
    saysNoneSent: (ref: string): boolean => { const it = of(ref); return it !== undefined && it.none >= it.times; },
    /** Is this the newest request there is? */
    isNewest: (ref: string, nth: number): boolean => (of(ref)?.times ?? Infinity) <= nth,

    forgot: (ref: string) => change(ref, () => ({ forgotten: true })),

    /** Take up the search where a page loaded before this one left it. What can't be read is searched again. */
    searchFrom(ref: string, searched: Searched): void {
      if (searched.has(ref)) return;
      const kept = searches().find(([r]) => r === ref)?.[1];
      if (!kept) return;
      try {
        const block = (x: unknown) => (x === null ? null : BigInt(x as string));
        const parts = kept.parts.map((p) => ({ from: Number(p.from), to: Number(p.to), done: p.done === true, start: BigInt(p.start as string), next: BigInt(p.next as string), early: block(p.early), end: block(p.end) }));
        searched.set(ref, { parts, whole: false, over: parts.length > 0 && parts.every((p) => p.done) });
      } catch { /* from the start */ }
    },
    searchedTo(ref: string, searched: Searched): void {
      const at = searched.get(ref);
      if (!at) return;
      const parts = at.parts.map((p) => ({ ...p, start: String(p.start), next: String(p.next), early: p.early === null ? null : String(p.early), end: p.end === null ? null : String(p.end) }));
      try { store().setItem(SEARCHED, JSON.stringify([...searches().filter(([r]) => r !== ref), [ref, { parts }]].slice(-SEARCHES))); } catch { /* this page still knows */ }
    },
  };
}
export type AskedHere = ReturnType<typeof askedHere>;
