// What was asked of the BitCorn wallet, and what may be said about it.
//
// Pure of React and the network, so the rules test without either
// (useBitcornWallet.ts supplies both). wallet/README.md, "The contract with the
// app", is the source of the rules:
//
//   - Only the wallet's own "cancelled" or "failed", or its word that nothing had
//     left when it was closed, means a payment didn't go. The node is told so.
//   - "unsure", or silence when something may have left, is looked up on the chain
//     by the payment's reference before anything is said. Not found is "we can't
//     tell yet", never "not paid". The node keeps it as maybe sent.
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
  /** Why it failed: the wallet's own code, or our words. */
  code?: string;
  message?: string;
}

export interface TripDeps {
  ask(what: Ask): void;
  /** The linked wallet, when the node has one. */
  linked(): Address | null;
  challenge(address: Address): Promise<{ message: string }>;
  register(message: string, signature: Hex): Promise<unknown>;
  onLinked(): void;
  linkError(err: unknown): string;
  /** Tell the node how a payment ended. */
  end(tradeRef: Hex, state: "not_sent" | "sent", txHash?: Hex): Promise<unknown>;
  /** The payment on the chain, or null when it isn't there yet. */
  find(ask: PayAsk): Promise<Hex | null>;
  show(trip: Trip): void;
  sleep?(ms: number): Promise<void>;
}

const LOOKS = 5;
const BETWEEN_LOOKS_MS = 4_000;
const LIVE = new Set<Trip["state"]>(["waiting", "sending", "linking"]);
export const isLive = (trip: Trip | null): boolean => trip !== null && LIVE.has(trip.state);

export function createTrips(d: TripDeps) {
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let trip: Trip | null = null;
  const show = (next: Trip) => { trip = next; d.show(next); };
  // The node hears of it if it can. If not, the payment stays "maybe" there, and the chain settles it.
  const end = (ask: Ask, state: "not_sent" | "sent", txHash?: Hex) => {
    if (ask.type === "pay") void d.end(ask.tradeRef, state, txHash).catch(() => {});
  };

  /** From a tap. False: the wallet is still busy with something else, and nothing was asked. */
  function start(what: Ask): boolean {
    if (isLive(trip)) return false;
    show({ ask: what, state: "waiting" });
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
      case "sending": return show({ ask, state: "sending" });
      case "sent": return sent(ask, a.txHash);
      case "unsure": return void unclear(ask);
      case "cancelled": end(ask, "not_sent"); return show({ ask, state: "cancelled" });
      case "failed": end(ask, "not_sent"); return show({ ask, state: "failed", code: a.code });
    }
  }

  function onSilence(ask: Ask, maybeSent: boolean): void {
    if (maybeSent) return void unclear(ask);
    end(ask, "not_sent");
    show({ ask, state: "closed" });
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
      await d.register(message, signature);
      show({ ask, state: "linked" });
      d.onLinked();
    } catch (err) {
      show({ ask, state: "failed", message: d.linkError(err) });
    }
  }

  return { start, onAnswer, onSilence, clear: () => { if (!isLive(trip)) trip = null; } };
}
