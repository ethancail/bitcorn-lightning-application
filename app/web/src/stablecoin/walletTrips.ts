// What was asked of the BitCorn wallet, and what may be said about it.
//
// Pure of React and the network, so the rules test without either
// (useBitcornWallet.ts supplies both). wallet/README.md, "The contract with the
// app", is the source of the rules:
//
//   - Only two things end a request with nothing sent. The wallet's own "cancelled"
//     or "failed": it holds for every request up to the one it names, but for its
//     own alone when the wallet doesn't remember an earlier one. Or its window
//     said that nothing had left and was then closed: that is the end of that one
//     request, and of no other. A page that stayed where it was because there is no
//     internet (`offline`) is the second kind, never the first: nobody asked the wallet.
//   - A payment wasn't sent only when every request ever made for it has ended so,
//     in any tab, and the node's list of payments, whole for long enough by then
//     (tradeRef.ts), doesn't have it. That takes about two hours. The list isn't
//     waited for when the only request there ever was has ended so, or one after others
//     that are known to have sent nothing. The wallet says "sending" before a payment
//     leaves, and this page hears that before it sees the window closed (node-client.ts),
//     so a window closed without it sent nothing. Nor is the list waited for when the wallet
//     itself knows of every request there was, up to the newest this page knows of,
//     and has nothing on record that left by any (`all`; knowsAll in wallet/src/money.ts).
//     askedHere.ts keeps count, and is asked again each time it is said (`stillTrue`),
//     because another tab can ask for the same payment at any time.
//   - "unsure", or silence when something may have left, is "we can't tell yet",
//     never "not paid". The node keeps it as maybe sent. Once the node lists it, it
//     was sent, whatever anybody said of it (`stillTrue`, `settled`).
//   - Asked again about a payment that may have gone, nothing is said about what is
//     still in the wallet until it answers. It may have, unless all that was asked
//     before is known to have sent nothing.
//   - A send has no reference, and nor has money brought over from MetaMask. Only
//     the wallet knows what became of it. It is asked with the same request again,
//     by its id, and until it has answered for that one the doubt stays (moves.ts).
//     The wallet can have forgotten it, or never have had it. Then nobody here can
//     tell, the page says so, and the member may take it off the list at once.
//   - An answer is about its own request and no other. "Nothing was sent" is said of
//     that one, never of the member's money: one before it may have gone.
//   - The wallet can add that earlier ones went (`went`): it has just told the member so. That settles those, each
//     by its own reference or id, and says nothing about the request it came with.
//   - Silence isn't an answer. A member who went back before approving, and one whose
//     answer was lost, look the same from here, so the page asks which it was.
//   - One at a time. A second request never takes the first one's place.

import type { Address, Hex } from "viem";
import type { Ask } from "../bitcorn-wallet/client/node-client.ts";
import type { Answer, Went } from "../bitcorn-wallet/src/conversation.ts";
import type { AskedHere } from "./askedHere";
import type { MovesHere } from "./moves";

export type { Ask };
export type PayAsk = Extract<Ask, { type: "pay" }>;
/** Money that isn't a payment through BitCorn: out to another place, or in from MetaMask. Asked with an id of its own. */
export type MoveAsk = Extract<Ask, { type: "send" | "collect" }>;
export const isMove = (ask: Ask): ask is MoveAsk => ask.type === "send" || ask.type === "collect";

export interface Trip {
  ask: Ask;
  state:
    /** The wallet is open, or opening. */
    | "waiting"
    /** The same, for a payment that may have been sent already: the wallet is asked what became of it. */
    | "asking"
    /** Approved, and on its way to the network. */
    | "sending"
    /** The node is checking the link's signature. */
    | "linking"
    | "sent" | "linked" | "opened"
    /** This request sent nothing. `closed`: the wallet was closed without an answer. For a payment it is only shown as long as it holds for all of it: `stillTrue`. */
    | "cancelled" | "closed" | "failed"
    /** It may have been sent. */
    | "unknown";
  txHash?: Hex;
  /** Asked, or on its way, for a payment that was already in doubt before. */
  mayHaveGone?: true;
  /** `unknown`, and the wallet has never said that it was approved: the member may have gone back before that. */
  unheard?: true;
  /** The wallet doesn't remember being asked for it before. */
  forgotten?: true;
  /** `failed`, before anything was asked for it, now or ever. */
  notAsked?: true;
  /** Why it failed: the wallet's own code, or our words. With `closed`, or `unknown` because of an earlier request, only `offline`: no internet, so the wallet was never opened. */
  code?: string;
  message?: string;
}

export interface TripDeps {
  ask(what: Ask): void;
  /** The linked wallet, when the node has one. */
  linked(): Address | null;
  challenge(address: Address): Promise<{ message: string }>;
  /** `replaces`: the wallet the member was asked about replacing, or null. The node refuses when another one is linked by now. */
  register(message: string, signature: Hex, replaces: Address | null): Promise<unknown>;
  onLinked(): void;
  linkError(err: unknown): string;
  /** Tell the node how a payment ended. `requests`: all those that sent nothing. */
  end(tradeRef: Hex, state: "not_sent" | "sent", txHash?: Hex, requests?: string[]): Promise<unknown>;
  /** What this browser asked for, in all its tabs. Without it nothing is ever called unsent. */
  here?: Pick<AskedHere, "of" | "knowsOf" | "isOver" | "wasClosed" | "allOver" | "clearTo" | "noneSent" | "isNewest" | "forgot" | "went">;
  /** The same for money moved out or brought in. Without it a window that was closed never ends one. */
  moves?: Pick<MovesHere, "over" | "closed" | "sent" | "went" | "forgot">;
  show(trip: Trip): void;
}

const LIVE = new Set<Trip["state"]>(["waiting", "asking", "sending", "linking"]);
export const isLive = (trip: Trip | null): boolean => trip !== null && LIVE.has(trip.state);

export function createTrips(d: TripDeps) {
  let trip: Trip | null = null;
  const show = (next: Trip) => { trip = next; d.show(next); };
  // The node hears of it if it can. If not, the payment stays "maybe" there. One that went is then settled by the node's own reading of the network.
  // One that didn't isn't in that: this browser remembers it, and tells the node once its list is whole for long enough (useBitcornWallet.ts). Any
  // other can only wait for that, or take it off the list.
  const end = (ask: Ask, state: "not_sent" | "sent", txHash?: Hex, requests?: string[]) => {
    if (ask.type === "pay") void d.end(ask.tradeRef, state, txHash, requests).catch(() => {});
  };

  /** From a tap. `firstTry`: nothing asked before can have sent this. False: the wallet is still busy with something else, and nothing was asked. */
  function start(what: Ask, firstTry = what.type !== "pay"): boolean {
    if (isLive(trip)) return false;
    show(firstTry ? { ask: what, state: "waiting" } : { ask: what, state: "asking", mayHaveGone: true });
    d.ask(what);
    return true;
  }

  const counted = (ask: Ask) => { if (ask.type === "pay") d.here?.knowsOf(ask.tradeRef, ask.nth ?? 0); };

  /** Earlier ones that the wallet has just told the member of. The node is told too: it can list one that this page's own browser doesn't know, asked for at the node's other address. */
  function heard(went: readonly Went[]): void {
    for (const { ref, txHash } of went) {
      if (!/^0x[0-9a-f]{64}$/.test(ref)) d.moves?.sent(ref, txHash);
      // One that the node believed and doubts since: its list is whole, and says more than what the wallet remembers.
      else if (txHash && !d.here?.of(ref)?.believed) {
        d.here?.went(ref, txHash);
        void d.end(ref as Hex, "sent", txHash).catch(() => {});
      }
    }
  }

  function onAnswer(a: Answer, ask: Ask): void {
    counted(ask);
    if (a.went) heard(a.went);
    switch (a.type) {
      case "unsent": return;
      case "went": return trip ? show(trip) : undefined; // the page draws its list and its doubts again
      // Nothing was asked, or the wallet has something else open. It says nothing about this payment.
      case "busy": return isLive(trip) && trip!.ask !== ask ? undefined : unclear(ask);
      case "wallet": return ask.type === "open" && ask.address ? show({ ask, state: "opened" }) : void link(ask, a.address);
      case "linked": return void linked(ask, a.message, a.signature);
      case "sending": return show({ ask, state: "sending", ...(trip && (trip.mayHaveGone || trip.state === "unknown") ? { mayHaveGone: true } : {}) });
      case "sent": return sent(ask, a.txHash);
      case "arrived": return sent(ask);
      case "unsure": return a.noMemory ? forgotten(ask) : unclear(ask);
      case "cancelled": return notSent({ ask, state: "cancelled" }, a);
      case "failed": return notSent({ ask, state: "failed", code: a.code }, a);
    }
  }

  function onSilence(ask: Ask, maybeSent: boolean): void {
    counted(ask);
    // The wallet had said "sending", here on this page: then it was approved.
    if (maybeSent) return unclear(ask, !(trip?.state === "sending" && trip.ask === ask));
    notSent({ ask, state: "closed" });
  }

  /** There is no internet, so this page wasn't left. As with a window closed before it was given anything: it speaks for this one request. */
  function onNotLeft(ask: Ask): void {
    counted(ask);
    notSent({ ask, state: "closed", code: "offline" });
  }

  /**
   * This request sent nothing. `upTo`: nor did any other up to that one. `all`: and the wallet knows that of each of them by itself. `noMemory`: the wallet doesn't know what came of
   * an earlier try, so its no is about this request alone. The node's list can settle a payment then; a move is in no list, so it stays in doubt.
   */
  function notSent(is: Trip, { upTo = 0, all = false, noMemory = false }: { upTo?: number; all?: boolean; noMemory?: boolean } = {}): void {
    const so: Trip = noMemory ? { ...is, forgotten: true } : is;
    const { ask } = so;
    if (isMove(ask)) {
      // The wallet's own no holds for this request. A window that was closed speaks for itself alone.
      if (noMemory) return forgotten(ask);
      const went = d.moves?.went(ask.id!);
      if (went) return show(gone(ask, went));
      if (so.state !== "closed") d.moves?.over(ask.id!);
      else if (!d.moves?.closed(ask.id!, ask.nth)) return unclear(ask, false, false, so.code);
      return show(so);
    }
    if (ask.type !== "pay") return show(so);
    if (noMemory) d.here?.forgot(ask.tradeRef);
    const nth = ask.nth ?? 0;
    if (so.state === "closed" || noMemory) d.here?.wasClosed(ask.tradeRef, nth);
    else d.here?.isOver(ask.tradeRef, Math.max(nth, upTo));
    if (!d.here?.allOver(ask.tradeRef)) return unclear(ask, false, noMemory, so.code);
    // This request sent nothing, and it is the newest. Of those before it that is known already.
    const answered = d.here.clearTo(ask.tradeRef) >= nth - 1 && d.here.isNewest(ask.tradeRef, nth);
    // Or the wallet answers for all of them, up to the newest there is.
    const walletKnows = all && !noMemory && d.here.isNewest(ask.tradeRef, upTo);
    if (nth > 0 && (answered || walletKnows)) end(ask, "not_sent", undefined, d.here.noneSent(ask.tradeRef));
    // If not, it isn't said yet (stillTrue). It is once the list has answered, also without this panel (useBitcornWallet.ts).
    show(so);
  }

  function sent(ask: Ask, txHash?: Hex): void {
    if (isMove(ask)) d.moves?.sent(ask.id!, txHash);
    else if (ask.type === "pay" && txHash) d.here?.went(ask.tradeRef, txHash);
    end(ask, "sent", txHash);
    show(gone(ask, { txHash }));
  }

  const gone = (ask: Ask, { txHash }: { txHash?: Hex }): Trip => ({ ask, state: "sent", ...(txHash ? { txHash } : {}) });

  /**
   * It may have gone, and what is said is never "not paid". `unheard`: then the page asks the member. A payment that went shows as such once the node lists it,
   * or another page here has heard so (stillTrue). A move is looked for in this browser's own list: a page that Back brings from memory didn't hear what the one after it was told.
   */
  function unclear(ask: Ask, unheard = false, forgotten = false, code?: string): void {
    const went = isMove(ask) && d.moves?.went(ask.id!);
    if (went) return show(gone(ask, went));
    if (ask.type !== "pay" && !isMove(ask)) return show({ ask, state: "closed" });
    show({ ask, state: "unknown", ...(unheard ? { unheard } : {}), ...(forgotten ? { forgotten } : {}), ...(code === "offline" ? { code } : {}) });
  }

  /** It may have gone by this very request, and the wallet can't tell any more. */
  function forgotten(ask: Ask): void {
    if (isMove(ask)) d.moves?.forgot(ask.id!);
    else if (ask.type === "pay") d.here?.forgot(ask.tradeRef);
    unclear(ask, false, true);
  }

  async function link(ask: Ask, address: Address): Promise<void> {
    show({ ask, state: "linking" });
    try {
      const { message } = await d.challenge(address);
      const old = d.linked();
      // The wallet asks its member before another linked wallet is replaced, with both in full.
      const what: Ask = { type: "link", address, message, ...(old && old.toLowerCase() !== address.toLowerCase() ? { linked: old } : {}) };
      show({ ask: what, state: "waiting" });
      d.ask(what);
    } catch (err) {
      show({ ask, state: "failed", message: d.linkError(err) });
    }
  }

  async function linked(ask: Ask, message: string, signature: Hex): Promise<void> {
    show({ ask, state: "linking" });
    try {
      await d.register(message, signature, (ask.type === "link" && ask.linked) || null);
      show({ ask, state: "linked" });
      d.onLinked();
    } catch (err) {
      // The page may not know yet which wallet is linked instead. "Try again" then asks about that one.
      if ((err as { code?: unknown } | null)?.code === "linked_changed") d.onLinked();
      show({ ask, state: "failed", message: d.linkError(err) });
    }
  }

  return { start, onAnswer, onSilence, onNotLeft, clear: () => { if (!isLive(trip)) trip = null; } };
}

/**
 * What may be said of a trip now. It was true of its own request when it was shown; another tab can have asked for the same payment since.
 * `noneSent`: askedHere.ts's one check, and the node doesn't say otherwise. `read`: the node's list has been read since this page was loaded. Until then nobody knows whether the
 * node says otherwise, and a doubt stays one: this browser's own count can be a minute old when it died. `newest`: no other request came after it. `settled`: its transaction, once
 * the node lists it, or as soon as the wallet has told another page of this browser that it went. `doubted`: the wallet said that it went, and the node's list, whole since, doesn't have it.
 */
export function stillTrue(trip: Trip, now: { noneSent: boolean; read: boolean; newest: boolean; settled?: Hex; doubted?: boolean }): Trip {
  const { ask, state } = trip;
  if (ask.type !== "pay" || trip.notAsked) return trip;
  if (state === "waiting") return now.newest && !now.settled ? trip : { ask, state: "asking", mayHaveGone: true };
  if (isLive(trip)) return trip;
  if (state === "sent") return now.doubted ? { ask, state: "unknown" } : trip;
  if (now.settled) return { ask, state: "sent", txHash: now.settled };
  if (state === "unknown") return now.noneSent && now.read ? { ask, state: "closed" } : trip;
  return now.noneSent ? trip : { ask, state: "unknown", ...(trip.forgotten ? { forgotten: true } : {}) };
}
