// What was asked of the BitCorn wallet, and what may be said about it.
//
// Pure of React and the network, so the rules test without either
// (useBitcornWallet.ts supplies both). wallet/README.md, "The contract with the
// app", is the source of the rules:
//
//   - Only two things mean that a payment didn't go. The wallet's own "cancelled"
//     or "failed": it holds for every window that payment was open in. Or a window
//     that said nothing had left and was then closed, when it is the only one that
//     payment was ever asked in: a closed window can't speak for another. In both,
//     the chain is looked at first when the payment was asked for before. The node is
//     told so, in the name of that one request.
//   - "unsure", or silence when something may have left, is looked up on the chain
//     by the payment's reference before anything is said. Not found is "we can't
//     tell yet", never "not paid". The node keeps it as maybe sent.
//   - Asked again about a payment that may have gone, nothing is said about what is
//     still in the wallet until it answers.
//   - A send has no reference. Only the wallet knows what became of it, so the
//     member is sent there.
//   - One at a time. A second request never takes the first one's place.

import type { Address, Hex } from "viem";
import type { Ask } from "../bitcorn-wallet/client/node-client.ts";
import type { Answer } from "../bitcorn-wallet/src/conversation.ts";

export type { Ask };
export type PayAsk = Extract<Ask, { type: "pay" }>;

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
    /** For certain, nothing was sent. `closed`: the wallet was closed without an answer. */
    | "cancelled" | "closed" | "failed"
    /** It may have been sent. */
    | "unknown";
  txHash?: Hex;
  /** Asked, or on its way, for a payment that was already in doubt before. */
  mayHaveGone?: true;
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
  /** Tell the node how a payment ended. `request`: whose "no" it is. */
  end(tradeRef: Hex, state: "not_sent" | "sent", txHash?: Hex, request?: string): Promise<unknown>;
  /** How often this browser has asked for this payment since the last certain no, this time included, in any tab. Anything but 1 may mean another window. */
  asked?(tradeRef: Hex): number;
  /** The payment on the chain, or null when it isn't there yet. */
  find(ask: PayAsk): Promise<Hex | null>;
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
  // The node hears of it if it can. If not, the payment stays "maybe" there, and the chain settles it.
  const end = (ask: Ask, state: "not_sent" | "sent", txHash?: Hex, request?: string) => {
    if (ask.type === "pay") void d.end(ask.tradeRef, state, txHash, request).catch(() => {});
  };
  const onlyOnce = (ask: PayAsk) => d.asked?.(ask.tradeRef) === 1;

  /** From a tap. False: the wallet is still busy with something else, and nothing was asked. */
  function start(what: Ask): boolean {
    if (isLive(trip)) return false;
    // Asked for before, and nobody has said a certain no since: it may have gone.
    show(what.type === "pay" && !onlyOnce(what) ? { ask: what, state: "asking", mayHaveGone: true } : { ask: what, state: "waiting" });
    d.ask(what);
    return true;
  }

  function onAnswer(a: Answer, ask: Ask, request = ""): void {
    switch (a.type) {
      case "unsent": return;
      // Nothing was asked, or the wallet has something else open. It says nothing about this payment.
      case "busy": return isLive(trip) && trip!.ask !== ask ? undefined : void unclear(ask);
      case "wallet": return ask.type === "open" && ask.address ? show({ ask, state: "opened" }) : void link(ask, a.address);
      case "linked": return void linked(ask, a.message, a.signature);
      case "sending": return show({ ask, state: "sending", ...(trip && (trip.mayHaveGone || trip.state === "looking" || trip.state === "unknown") ? { mayHaveGone: true } : {}) });
      case "sent": return sent(ask, a.txHash);
      case "unsure": return void unclear(ask);
      case "cancelled": return void notSent({ ask, state: "cancelled" }, request);
      case "failed": return void notSent({ ask, state: "failed", code: a.code }, request);
    }
  }

  function onSilence(ask: Ask, maybeSent: boolean, request = ""): void {
    if (maybeSent || (ask.type === "pay" && !onlyOnce(ask))) return void unclear(ask);
    void notSent({ ask, state: "closed" }, request);
  }

  /** Nothing was sent, it seems. Said only once the chain has been looked at, but for a wallet's own no to the first request there was. */
  async function notSent(so: Trip, request: string): Promise<void> {
    const { ask } = so;
    if (ask.type === "pay" && (so.state === "closed" || !onlyOnce(ask))) {
      const looking: Trip = { ask, state: "looking" };
      show(looking);
      const found = await d.find(ask).catch(() => undefined);
      if (trip !== looking) return;
      if (found) return sent(ask, found);
      // Asked for in another window by now, or before; and for that one there is only the wallet's own word, or the chain's.
      if (!onlyOnce(ask) && (so.state === "closed" || found === undefined)) return void unclear(ask);
    }
    end(ask, "not_sent", undefined, request);
    show(so);
  }

  function sent(ask: Ask, txHash: Hex): void {
    end(ask, "sent", txHash);
    show({ ask, state: "sent", txHash });
  }

  /** It may have gone. Look before saying anything; and what is then said is never "not paid". */
  async function unclear(ask: Ask): Promise<void> {
    if (ask.type !== "pay") return show({ ask, state: ask.type === "send" ? "unknown" : "closed" });
    const looking: Trip = { ask, state: "looking" };
    show(looking);
    for (let i = 0; i < LOOKS; i++) {
      const txHash = await d.find(ask).catch(() => null);
      if (trip !== looking) return; // the wallet has answered after all, or something else was asked
      if (txHash) return sent(ask, txHash);
      if (i < LOOKS - 1) await sleep(BETWEEN_LOOKS_MS);
      if (trip !== looking) return;
    }
    show({ ask, state: "unknown" });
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

  return { start, onAnswer, onSilence, clear: () => { if (!isLive(trip)) trip = null; } };
}
