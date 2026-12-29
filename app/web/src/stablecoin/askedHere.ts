// What this browser knows of the payments it asked the BitCorn wallet for, in all
// its tabs together. Only it can ask its wallet again without risking a second
// payment, and only it can say that nothing was sent.
//
// THE ONE CHECK. "Nothing was sent" may be said of a payment only while
// saysNoneSent() holds: every request ever made for it is over, whichever tab made
// it, and the node's list, whole for long enough, doesn't have it where that is needed.
// A new request, from any tab, makes it untrue again by itself, so nobody has to
// take the words back.
//
// Requests are counted, and the count never goes back: `nth` is the one the wallet is
// told, and a "no" from the wallet holds for every request up to the one it names
// (conversation.ts, `upTo`), a window that is still loading included.

const KEY = "bitcorn:stablecoin:asked-here";
const PAYMENTS = 500;
const IDS = 10;

export interface Here {
  ref: string;
  /** The last time it was asked for: it can't leave long after that (tradeRef.ts). */
  last: number;
  /** The router it was asked for through, by the node's word at the time. null: the node named none, or not the same one each time. */
  router: string | null;
  /** How often, ever. */
  times: number;
  /** Every request up to this one is over: nothing leaves by it any more. */
  over: number;
  /** None of the requests up to this one sent it, by the node's list: it would have it by now. */
  unlisted: number;
  /** For so many requests it is certain that none sent it. */
  none: number;
  /** The last requests' names, as the node knows them. */
  ids: string[];
  /** What the member picked it by when they first asked for it, or null for an address alone. The names on the node can have changed since. */
  name?: string | null;
  /** The wallet was asked about it, and doesn't remember it. */
  forgotten?: true;
  /** The wallet has said, to one of this browser's pages, that it went in this transaction. */
  txHash?: string;
  /** The node has listed it as one that went. When it calls the same one doubtful after that, its list is whole by then and doesn't have it (`OPEN` in the API's bitcornWallet.ts). */
  believed?: true;
}

export function askedHere(store: () => Storage) {
  const all = (): Here[] => {
    try {
      const kept: unknown = JSON.parse(store().getItem(KEY) ?? "[]");
      if (!Array.isArray(kept)) return [];
      return kept.filter((x) => typeof x?.ref === "string" && typeof x.last === "number" && typeof x.times === "number").map((x): Here => ({ router: null, over: 0, unlisted: 0, none: 0, ids: [], ...x }));
    } catch {
      return [];
    }
  };
  const of = (ref: string): Here | undefined => all().find((x) => x.ref === ref);
  const keep = (is: Here): void => store().setItem(KEY, JSON.stringify([...all().filter((x) => x.ref !== is.ref), is].slice(-PAYMENTS)));
  const change = (ref: string, how: (was: Here) => Partial<Here>): void => { const was = of(ref); if (was) keep({ ...was, ...how(was) }); };
  const allOver = (ref: string): boolean => { const it = of(ref); return it !== undefined && it.over >= it.times; };

  return {
    KEY, of, allOver,
    /**
     * A page here knows of a request by this number. A browser that dies loses what it wrote in its last minute, and a tab it brings back can still have its own note of a request
     * that this count has lost (node-client.ts). Then that one is counted, and nobody is sure of it any more. In a browser that hasn't died this changes nothing.
     */
    knowsOf: (ref: string, nth: number) => { const was = of(ref); if (was && nth > was.times) keep({ ...was, times: nth, last: Date.now() }); },
    /** One more request, through this router. `last`: the one it follows on this page, for when the store was emptied since. */
    askAnew(ref: string, router: string | null, last = 0): number {
      const was = of(ref);
      const nth = Math.max(was?.times ?? 0, was?.over ?? 0, last) + 1;
      keep({ ...(was ?? { ref, over: 0, unlisted: 0, none: 0, ids: [] }), last: Math.max(was?.last ?? 0, Date.now()), router: was && was.router !== router ? null : router, times: nth });
      return nth;
    },
    /**
     * The same, and whether nothing asked before can have sent it. `listed`: the node lists it as one that went, or may have. Then it has been asked for
     * at least once, also when this browser doesn't know of it any more: its own count goes with its stored data.
     *
     * When the node lists one that this browser is sure about, this browser has forgotten a request: one that dies loses what it wrote in its last minute. So it isn't sure
     * any more, and that request is counted. The wallet has no note of one by that number, or knows what became of it. `listed` null: the node's list hasn't been read
     * yet, so it can still turn out that way.
     */
    askNext(ref: string, router: string | null, last = 0, listed: boolean | null = false): { nth: number; firstTry: boolean } {
      this.knowsOf(ref, last);
      const sure = this.saysNoneSent(ref);
      const forgot = listed === true && sure;
      if (forgot) change(ref, () => ({ none: 0, unlisted: 0 }));
      const before = (of(ref)?.times ?? (last || Number(listed))) + Number(forgot);
      return { nth: this.askAnew(ref, router, before), firstTry: before === 0 || (sure && listed === false) };
    },
    /** Only the first time: asked for again, it is the same payment, to whom it was then. */
    picked: (ref: string, name: string | null) => change(ref, (was) => (was.name === undefined ? { name } : {})),
    /** What that request is called. */
    named: (ref: string, id: string) => change(ref, (was) => ({ ids: [...was.ids, id].slice(-IDS) })),
    /** The wallet's own no, for every request up to this one: it remembers them. */
    isOver: (ref: string, upTo: number) => change(ref, (was) => ({ over: Math.max(was.over, upTo) })),
    /** The window of this one request was closed with nothing sent, or its wallet said no and doesn't remember those before it. It speaks for no other, so it only counts when those before it are over. */
    wasClosed: (ref: string, nth: number) => change(ref, (was) => (was.over >= nth - 1 ? { over: Math.max(was.over, nth) } : {})),
    /** The node's list would have it by now if any request so far had sent it, and doesn't (tradeRef.ts, `over`). */
    notListed: (ref: string) => { const it = of(ref); if (it && it.unlisted < it.times) keep({ ...it, unlisted: it.times }); },
    /** None of the requests up to this one sent it, whatever is said of those after it. */
    clearTo: (ref: string): number => { const it = of(ref); return it ? Math.max(it.none, it.unlisted) : 0; },
    /** The node's list doesn't have it, or needn't be asked. The names of the requests that this settles; none when one isn't over, or was made meanwhile. */
    noneSent(ref: string): string[] {
      if (!allOver(ref)) return [];
      change(ref, (was) => ({ none: was.times }));
      return of(ref)!.ids;
    },
    saysNoneSent: (ref: string): boolean => { const it = of(ref); return it !== undefined && it.none >= it.times; },
    /** Is this the newest request there is? */
    isNewest: (ref: string, nth: number): boolean => (of(ref)?.times ?? Infinity) <= nth,

    forgot: (ref: string) => change(ref, () => ({ forgotten: true })),
    went: (ref: string, txHash: string) => change(ref, () => ({ txHash })),
    /** Written once: this browser's other tabs look at everything again whenever this changes. */
    believed: (ref: string) => { if (of(ref)?.believed === undefined) change(ref, () => ({ believed: true })); },
  };
}
export type AskedHere = ReturnType<typeof askedHere>;
