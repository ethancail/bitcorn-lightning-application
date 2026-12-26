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
//     request, and of no other.
//   - A payment wasn't sent only when every request ever made for it has ended so,
//     in any tab, and the chain, searched since the first of them, doesn't have it.
//     The one look that is left out: the wallet's own no to the only request there
//     ever was. askedHere.ts keeps count, and is asked again each time it is said
//     (`stillTrue`), because another tab can ask for the same payment at any time.
//   - "unsure", or silence when something may have left, is looked up on the chain
//     by the payment's reference before anything is said. Not found is "we can't
//     tell yet", never "not paid". The node keeps it as maybe sent.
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
//   - Silence isn't an answer. A member who went back before approving, and one whose
//     answer was lost, look the same from here, so the page asks which it was.
//   - One at a time. A second request never takes the first one's place.

import type { Address, Hex } from "viem";
import type { Ask } from "../bitcorn-wallet/client/node-client.ts";
import type { Answer } from "../bitcorn-wallet/src/conversation.ts";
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
    /** Looking for the payment on the chain. */
    | "looking"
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
  /** Why it failed: the wallet's own code, or our words. */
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
  here?: Pick<AskedHere, "isOver" | "wasClosed" | "allOver" | "noneSent" | "forgot">;
  /** The same for money moved out or brought in. Without it a window that was closed never ends one. */
  moves?: Pick<MovesHere, "over" | "closed" | "sent" | "went" | "forgot">;
  /** The payment on the chain; null when it isn't there; undefined when there is more to search: ask again. It throws when the chain can't be read. */
  find(ask: PayAsk): Promise<Hex | null | undefined>;
  show(trip: Trip): void;
  sleep?(ms: number): Promise<void>;
}

const LOOKS = 5;
const BETWEEN_LOOKS_MS = 4_000;
const LIVE = new Set<Trip["state"]>(["waiting", "asking", "sending", "linking"]);
export const isLive = (trip: Trip | null): boolean => trip !== null && LIVE.has(trip.state);

export function createTrips(d: TripDeps) {
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let trip: Trip | null = null;
  const show = (next: Trip) => { trip = next; d.show(next); };
  // The node hears of it if it can. If not, the payment stays "maybe" there. One that went is then found on the chain by whichever page looks next.
  // One that didn't isn't on it: this browser remembers that, and tells the node when it has searched again (useBitcornWallet.ts). Any other can
  // only wait for that, or take it off the list.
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

  function onAnswer(a: Answer, ask: Ask): void {
    switch (a.type) {
      case "unsent": return;
      // Nothing was asked, or the wallet has something else open. It says nothing about this payment.
      case "busy": return isLive(trip) && trip!.ask !== ask ? undefined : void unclear(ask);
      case "wallet": return ask.type === "open" && ask.address ? show({ ask, state: "opened" }) : void link(ask, a.address);
      case "linked": return void linked(ask, a.message, a.signature);
      case "sending": return show({ ask, state: "sending", ...(trip && (trip.mayHaveGone || trip.state === "looking" || trip.state === "unknown") ? { mayHaveGone: true } : {}) });
      case "sent": return sent(ask, a.txHash);
      case "arrived": return sent(ask);
      case "unsure": return void unclear(ask);
      case "cancelled": return void notSent({ ask, state: "cancelled" }, a.upTo, a.noMemory);
      case "failed": return void notSent({ ask, state: "failed", code: a.code }, a.upTo, a.noMemory);
    }
  }

  function onSilence(ask: Ask, maybeSent: boolean, _id?: string, given = true): void {
    // The wallet had said "sending", here on this page: then it was approved.
    if (maybeSent) return void unclear(ask, !(trip?.state === "sending" && trip.ask === ask));
    void notSent({ ask, state: "closed" }, 0, false, given);
  }

  /**
   * This request sent nothing. `upTo`: nor did any other up to that one. `noMemory`: the wallet doesn't know what came of an earlier try, so its no is about
   * this request alone. A payment is then looked for on the chain; a move can't be, so it stays in doubt. `given`: false when the wallet never got the request, so there is
   * nothing to look for unless one was made before it.
   */
  async function notSent(is: Trip, upTo = 0, noMemory = false, given = true): Promise<void> {
    const so: Trip = noMemory ? { ...is, forgotten: true } : is;
    const { ask } = so;
    if (isMove(ask)) {
      // The wallet's own no holds for this request. A window that was closed speaks for itself alone.
      if (noMemory) {
        d.moves?.forgot(ask.id!);
        return show({ ask, state: "unknown", forgotten: true });
      }
      const went = d.moves?.went(ask.id!);
      if (went) return show(gone(ask, went));
      if (so.state !== "closed") d.moves?.over(ask.id!);
      else if (!d.moves?.closed(ask.id!, ask.nth)) return void unclear(ask);
      return show(so);
    }
    if (ask.type !== "pay") return show(so);
    if (noMemory) d.here?.forgot(ask.tradeRef);
    const nth = ask.nth ?? 0;
    if (so.state === "closed" || noMemory) d.here?.wasClosed(ask.tradeRef, nth);
    else d.here?.isOver(ask.tradeRef, Math.max(nth, upTo));
    if (!d.here?.allOver(ask.tradeRef)) return void unclear(ask, false, noMemory);
    if ((so.state === "closed" && given) || nth !== 1) {
      const found = await look(ask);
      if (found === "answered") return;
      if (found) return sent(ask, found);
      // Not searched to the end. It isn't said yet (stillTrue), and the search goes on without this panel.
      if (found === undefined) return show(so);
    }
    // None: another tab has asked for it meanwhile.
    const requests = d.here.noneSent(ask.tradeRef);
    if (requests.length) end(ask, "not_sent", undefined, requests);
    show(so);
  }

  function sent(ask: Ask, txHash?: Hex): void {
    if (isMove(ask)) d.moves?.sent(ask.id!, txHash);
    end(ask, "sent", txHash);
    show(gone(ask, { txHash }));
  }

  const gone = (ask: Ask, { txHash }: { txHash?: Hex }): Trip => ({ ask, state: "sent", ...(txHash ? { txHash } : {}) });

  /**
   * It may have gone. Look before saying anything; and what is then said is never "not paid". `unheard`: then the page asks the member at once, and
   * looks meanwhile. A move is looked for in this browser's own list: a page that Back brings from memory didn't hear what the one after it was told.
   */
  async function unclear(ask: Ask, unheard = false, forgotten = false): Promise<void> {
    const went = isMove(ask) && d.moves?.went(ask.id!);
    if (went) return show(gone(ask, went));
    const unknown: Trip = { ask, state: "unknown", ...(unheard ? { unheard } : {}), ...(forgotten ? { forgotten } : {}) };
    if (ask.type !== "pay") return show(isMove(ask) ? unknown : { ask, state: "closed" });
    const found = await look(ask, true, unheard ? unknown : undefined);
    if (found === "answered") return;
    if (found) return sent(ask, found);
    if (!unheard) show(unknown);
  }

  /**
   * Look on the chain, a few times. null: it isn't there. undefined: nobody could say. "answered": the wallet has answered after all, or something
   * else was asked. `mayCome`: it may be on its way, so "not there" isn't the end of it. `looking`: what the page says meanwhile.
   */
  async function look(ask: PayAsk, mayCome = false, looking: Trip = { ask, state: "looking" }): Promise<Hex | null | undefined | "answered"> {
    show(looking);
    let found: Hex | null | undefined;
    for (let i = 0; i < LOOKS; i++) {
      found = await d.find(ask).catch(() => undefined);
      if (trip !== looking) return "answered";
      if (found || (found === null && !mayCome)) return found;
      if (i < LOOKS - 1) await sleep(BETWEEN_LOOKS_MS);
      if (trip !== looking) return "answered";
    }
    return found;
  }

  /** Found on the chain, by whoever looked. */
  function found(tradeRef: Hex, txHash: Hex): void {
    if (trip?.ask.type === "pay" && trip.ask.tradeRef === tradeRef && !isLive(trip) && trip.state !== "sent") show({ ask: trip.ask, state: "sent", txHash });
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

  return { start, onAnswer, onSilence, found, clear: () => { if (!isLive(trip)) trip = null; } };
}

/**
 * What may be said of a trip now. It was true of its own request when it was shown; another tab can have asked for the same payment since.
 * `noneSent`: askedHere.ts's one check, and the node doesn't say otherwise. `newest`: no other request came after it. `settled`: its transaction, once
 * the node has it from the chain.
 */
export function stillTrue(trip: Trip, now: { noneSent: boolean; newest: boolean; settled?: Hex }): Trip {
  const { ask, state } = trip;
  if (ask.type !== "pay" || trip.notAsked) return trip;
  if (state === "waiting") return now.newest && !now.settled ? trip : { ask, state: "asking", mayHaveGone: true };
  if (isLive(trip) || state === "sent") return trip;
  if (now.settled) return { ask, state: "sent", txHash: now.settled };
  if (state === "unknown") return now.noneSent ? { ask, state: "closed" } : trip;
  return state === "looking" || now.noneSent ? trip : { ask, state: "unknown", ...(trip.forgotten ? { forgotten: true } : {}) };
}
