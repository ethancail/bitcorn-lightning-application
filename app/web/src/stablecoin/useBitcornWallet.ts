// The BitCorn wallet, wired to this page: the one client for the wallet's window
// (bitcorn-wallet/client/node-client.ts), what was last asked of it, and the
// payments asked of it that the node hasn't seen on the chain yet.
//
// null on a node that doesn't offer it (GET /wallet has no bitcorn_wallet_url):
// the page is then MetaMask only, and nothing here runs.
//
// The client is made once for as long as the page is loaded, not once a render:
// it listens for the window's answer, which can come after the member has gone to
// another page of the app, and resume() may run only once.

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { usePublicClient } from "wagmi";
import type { Address, Hex } from "viem";
import { createWalletClient } from "../bitcorn-wallet/client/node-client.ts";
import { stablecoinApi, type AskedPayment, type ContractStateResponse, type TicketRequest, type WalletStatusResponse } from "./client";
import { bitcornLinkError } from "./linkErrors";
import type { PendingEntry } from "./pendingStore";
import { formatUsdc } from "./contract";
import { findPayment, type Searched } from "./tradeRef";
import { DEFAULT_CHAIN } from "./wagmi";
import { hasRegisteredWallet } from "./walletStatusView";
import { createTrips, isLive, type Ask, type PayAsk, type Trip } from "./walletTrips";

const REFRESH_MS = 15_000;
/**
 * Payments this browser asked for: only it can ask its wallet again without risking a second one. When it first did, and how
 * often since the last certain no, in all its tabs together.
 */
const HERE_KEY = "bitcorn:stablecoin:asked-here";
interface Here { ref: string; first: number; times: number }

type Reader = Parameters<typeof findPayment>[0];
/** What the client needs of the page as it is now. */
interface Now { linked: Address | null; router: Hex | null; reader: Reader | null; onLinked: () => void; /** The node knows more than it did. */ onEnded: () => void }

const askedHere = (): Here[] => {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(HERE_KEY) ?? "[]");
    return Array.isArray(kept) ? kept.filter((x): x is Here => typeof x?.ref === "string" && typeof x.first === "number" && typeof x.times === "number") : [];
  } catch {
    return [];
  }
};
const hereOf = (tradeRef: string): Here | undefined => askedHere().find((x) => x.ref === tradeRef);
const keepHere = (is: Here): void => localStorage.setItem(HERE_KEY, JSON.stringify([...askedHere().filter((x) => x.ref !== is.ref), is].slice(-500)));

function connect(url: string) {
  const now: Now = { linked: null, router: null, reader: null, onLinked: () => {}, onEnded: () => {} };
  /** The member's words for a payment, until the node has them. They aren't part of what the wallet is asked. */
  const notes = new Map<string, string>();
  /** When each payment was first asked for, as the node has it. */
  const since = new Map<string, number>();
  const searched: Searched = new Map();
  let trip: Trip | null = null;
  const listeners = new Set<() => void>();
  const show = (next: Trip | null) => { trip = next; for (const l of listeners) l(); };

  const find = async (ask: { address: Address; tradeRef: Hex }) => {
    if (!now.reader || !now.router) throw new Error("not ready yet");
    const first = Math.min(since.get(ask.tradeRef) ?? Infinity, hereOf(ask.tradeRef)?.first ?? Infinity);
    const txHash = await findPayment(now.reader, { router: now.router, wallet: ask.address, tradeRef: ask.tradeRef, askedAt: first === Infinity ? Date.now() - 30 * 60_000 : first }, Date.now(), searched);
    // "Not there" is only said of the whole search. The next look goes on with it.
    if (!txHash && !searched.get(ask.tradeRef)?.whole) throw new Error("not searched to the end yet");
    return txHash;
  };
  const ticketFor = (ask: Exclude<Ask, { type: "link" }>, attempt: string): TicketRequest => {
    if (ask.type === "open" && !ask.address) return { for: "new_wallet" };
    if (ask.type !== "pay") return { for: "linked_wallet" };
    return { for: "payment", payment: { trade_ref: ask.tradeRef, recipient_address: ask.recipient, amount_units: ask.amount, note: notes.get(ask.tradeRef) }, attempt };
  };

  const trips = createTrips({
    ask: (what) => client.ask(what),
    linked: () => now.linked,
    challenge: (address) => stablecoinApi.requestChallenge(address.toLowerCase()),
    register: (message, signature, replaces) => stablecoinApi.registerWallet(message, signature, "bitcorn", replaces),
    onLinked: () => now.onLinked(),
    linkError: bitcornLinkError,
    end: (tradeRef, state, txHash, request) => {
      const was = hereOf(tradeRef);
      if (state === "not_sent" && was) keepHere({ ...was, times: 0 });
      return stablecoinApi.endPayment(tradeRef, state, txHash, request).then(() => now.onEnded());
    },
    asked: (tradeRef) => hereOf(tradeRef)?.times ?? 0,
    find,
    show,
  });
  const client = createWalletClient({
    walletOrigin: url,
    back: "/stablecoin",
    ticket: async (ask, id) => {
      const got = await stablecoinApi.getTicket(ticketFor(ask, id));
      if (got.ticket !== null) return got.ticket;
      return got.why === "not_a_member" ? undefined : { none: got.why === "other_wallet" ? "other_wallet" : "unchecked" };
    },
    onAnswer: trips.onAnswer,
    onSilence: trips.onSilence,
  });
  return {
    now, find, since,
    getTrip: () => trip,
    subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
    clearTrip: () => { trips.clear(); show(null); },
    resume: () => client.resume(),
    start(ask: Ask, note = ""): boolean {
      if (ask.type === "pay" && !isLive(trip)) {
        if (note.trim()) notes.set(ask.tradeRef, note.trim());
        const was = hereOf(ask.tradeRef);
        keepHere({ ref: ask.tradeRef, first: was?.first ?? Date.now(), times: (was?.times ?? 0) + 1 });
      }
      return trips.start(ask);
    },
  };
}
let connection: { url: string; is: ReturnType<typeof connect>; resumed: boolean } | null = null;

export interface BitcornWallet {
  url: string;
  /** Whether the linked wallet is one: then the page pays with it, and not with MetaMask. */
  linked: boolean;
  trip: Trip | null;
  clearTrip: () => void;
  /** Ask the wallet, straight from a tap. False: it is still busy with something else. */
  start: (ask: Ask, note?: string) => boolean;
  /** Payments that may have been sent, from any wallet this node has had linked. */
  maybe: AskedPayment[];
  /** The same, with one the wallet is open on right now: for whoever is about to pay the same person again. */
  inDoubt: AskedPayment[];
  /** Payments that went and that the node hasn't indexed yet, whichever browser they are from. */
  onTheirWay: PendingEntry[];
  /** Whether this browser asked for it: only then can its wallet say what became of it. */
  askedHere: (tradeRef: string) => boolean;
  dismiss: (tradeRef: string) => void;
}

export function useBitcornWallet({ walletStatus, contractState, onLinked }: {
  walletStatus: WalletStatusResponse | null;
  contractState: ContractStateResponse | null;
  onLinked: () => void;
}): BitcornWallet | null {
  const url = walletStatus?.bitcorn_wallet_url ?? null;
  if (url && connection?.url !== url) connection = { url, is: connect(url), resumed: false };
  const it = url ? connection!.is : null;
  const reader = usePublicClient({ chainId: DEFAULT_CHAIN.id }) as unknown as Reader | undefined;
  const address = hasRegisteredWallet(walletStatus) ? (walletStatus!.wallet_address as Address) : null;
  const linked = address !== null && walletStatus?.wallet_kind === "bitcorn";

  const nothing = useCallback(() => () => {}, []);
  const trip = useSyncExternalStore(it?.subscribe ?? nothing, it?.getTrip ?? (() => null));

  const [asked, setAsked] = useState<AskedPayment[]>([]);
  const refresh = useCallback(async () => {
    if (!it) return setAsked((was) => (was.length ? [] : was));
    try {
      const { payments } = await stablecoinApi.getAskedPayments();
      for (const p of payments) it.since.set(p.trade_ref, p.asked_at);
      setAsked(payments);
    } catch {
      // Keep what is shown: a payment that may have left never goes off the list by itself.
    }
    // Again when another wallet is linked: those on their way are the linked one's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [it, address]);
  if (it) Object.assign(it.now, { linked: address, router: (contractState?.settlement_router_address as Hex | undefined) ?? null, reader: reader ?? null, onLinked, onEnded: () => void refresh() } satisfies Now);
  // Every 15 s, and whenever the wallet has said something. Those nobody has settled are looked for on the chain too.
  useEffect(() => {
    if (!it) return;
    void refresh();
    const id = setInterval(() => void refresh(), REFRESH_MS);
    return () => clearInterval(id);
  }, [it, refresh, trip]);
  // One the wallet has just settled is the trip panel's to tell of, and so is one it is open on for the first time.
  // Asked again about one that may have gone, the row and its warning stay until there is an answer.
  const inTrip = trip?.ask.type === "pay" ? trip.ask.tradeRef : null;
  const settled = trip !== null && ["sent", "cancelled", "closed", "failed"].includes(trip.state);
  const inDoubt = asked.filter((p) => p.state === "maybe" && !(settled && p.trade_ref === inTrip));
  const firstTime = isLive(trip) && !trip!.mayHaveGone;
  const maybe = inDoubt.filter((p) => !(firstTime && p.trade_ref === inTrip));
  // Those called sent are looked for too: whoever said so can have been wrong about the transaction.
  const open = asked.filter((p) => p.state === "sent" || maybe.includes(p));
  const openRefs = open.map((p) => p.trade_ref + p.state).join();
  useEffect(() => {
    if (!it || !openRefs) return;
    let stopped = false;
    const right = new Set<string>();
    const look = async () => {
      for (const p of open) {
        if (right.has(p.trade_ref)) continue;
        const txHash = await it.find({ address: p.wallet_address, tradeRef: p.trade_ref }).catch(() => null);
        if (stopped) return;
        if (!txHash) continue;
        right.add(p.trade_ref);
        if (txHash !== p.tx_hash) await stablecoinApi.endPayment(p.trade_ref, "sent", txHash).then(refresh, () => {});
      }
    };
    void look();
    const id = setInterval(() => void look(), 2 * REFRESH_MS);
    return () => { stopped = true; clearInterval(id); };
    // `openRefs` stands for `open`, which is a new list on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [it, openRefs, refresh]);

  // Once, when the page has loaded: what a trip to the wallet in this tab came back with.
  useEffect(() => {
    if (!connection || connection.is !== it || connection.resumed) return;
    connection.resumed = true;
    it.resume();
  }, [it]);

  if (!it || !url) return null;
  return {
    url, linked, trip, maybe, inDoubt,
    clearTrip: it.clearTrip,
    start: it.start,
    onTheirWay: asked.filter((p) => p.state === "sent" && p.tx_hash !== null).map((p) => ({
      tx_hash: p.tx_hash!, submitted_at: p.asked_at, recipient_address: p.recipient_address, amount_human: formatUsdc(BigInt(p.amount_units_raw)),
      amount_units_raw: p.amount_units_raw, rpc_url: null, status: "submitted", onNode: true,
    })),
    askedHere: (tradeRef) => hereOf(tradeRef) !== undefined,
    dismiss: (tradeRef) => void stablecoinApi.endPayment(tradeRef, "dismissed").then(refresh, () => {}),
  };
}

/** The same payment again, with the same reference, of the wallet it was asked of: that one then says what became of it. */
export const askAgain = (p: AskedPayment): PayAsk =>
  ({ type: "pay", address: p.wallet_address, recipient: p.recipient_address, amount: p.amount_units_raw, tradeRef: p.trade_ref });
