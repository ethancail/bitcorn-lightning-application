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
import { findPayment } from "./tradeRef";
import { DEFAULT_CHAIN } from "./wagmi";
import { hasRegisteredWallet } from "./walletStatusView";
import { createTrips, type Ask, type PayAsk, type Trip } from "./walletTrips";

const REFRESH_MS = 15_000;
/** Payments this browser asked for, by reference: only it can ask its wallet again without risking a second one. */
const HERE_KEY = "bitcorn:stablecoin:asked-here";

type Reader = Parameters<typeof findPayment>[0];
/** What the client needs of the page as it is now. */
interface Now { linked: Address | null; router: Hex | null; reader: Reader | null; onLinked: () => void; /** The node knows more than it did. */ onEnded: () => void }

const askedHere = (): string[] => {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(HERE_KEY) ?? "[]");
    return Array.isArray(kept) ? kept.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

function connect(url: string) {
  const now: Now = { linked: null, router: null, reader: null, onLinked: () => {}, onEnded: () => {} };
  /** The member's words for a payment, until the node has them. They aren't part of what the wallet is asked. */
  const notes = new Map<string, string>();
  const since = new Map<string, number>();
  let trip: Trip | null = null;
  const listeners = new Set<() => void>();
  const show = (next: Trip | null) => { trip = next; for (const l of listeners) l(); };

  const find = async (ask: { address: Address; tradeRef: Hex }, askedAt = since.get(ask.tradeRef) ?? Date.now() - 30 * 60_000) => {
    if (!now.reader || !now.router) throw new Error("not ready yet");
    return findPayment(now.reader, { router: now.router, wallet: ask.address, tradeRef: ask.tradeRef, askedAt });
  };
  const ticketFor = (ask: Ask): TicketRequest | null => {
    if (ask.type === "link") return null; // BitCorn pays for nothing there
    if (ask.type === "open" && !ask.address) return { for: "new_wallet" };
    if (ask.type !== "pay") return { for: "linked_wallet" };
    return { for: "payment", payment: { trade_ref: ask.tradeRef, recipient_address: ask.recipient, amount_units: ask.amount, note: notes.get(ask.tradeRef) ?? null } };
  };

  const trips = createTrips({
    ask: (what) => client.ask(what),
    linked: () => now.linked,
    challenge: (address) => stablecoinApi.requestChallenge(address.toLowerCase()),
    register: (message, signature) => stablecoinApi.registerWallet(message, signature, "bitcorn"),
    onLinked: () => now.onLinked(),
    linkError: bitcornLinkError,
    end: (tradeRef, state, txHash) => stablecoinApi.endPayment(tradeRef, state, txHash).then(() => now.onEnded()),
    find,
    show,
  });
  const client = createWalletClient({
    walletOrigin: url,
    back: "/stablecoin",
    ticket: async (ask) => {
      const want = ticketFor(ask);
      return want ? (await stablecoinApi.getTicket(want)).ticket ?? undefined : undefined;
    },
    onAnswer: trips.onAnswer,
    onSilence: trips.onSilence,
  });
  return {
    now, find,
    getTrip: () => trip,
    subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
    clearTrip: () => { trips.clear(); show(null); },
    resume: () => client.resume(),
    start(ask: Ask, note = ""): boolean {
      if (ask.type === "pay") {
        if (note.trim()) notes.set(ask.tradeRef, note.trim());
        if (!since.has(ask.tradeRef)) since.set(ask.tradeRef, Date.now());
        localStorage.setItem(HERE_KEY, JSON.stringify([...new Set([...askedHere(), ask.tradeRef])].slice(-500)));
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
  /** Payments that may have been sent. */
  maybe: AskedPayment[];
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
    if (!it || !linked) return setAsked((was) => (was.length ? [] : was));
    try {
      setAsked((await stablecoinApi.getAskedPayments()).payments);
    } catch {
      // Keep what is shown: a payment that may have left never goes off the list by itself.
    }
  }, [it, linked, address]);
  if (it) Object.assign(it.now, { linked: address, router: (contractState?.settlement_router_address as Hex | undefined) ?? null, reader: reader ?? null, onLinked, onEnded: () => void refresh() } satisfies Now);
  // Every 15 s, and whenever the wallet has said something. Those nobody has settled are looked for on the chain too.
  useEffect(() => {
    if (!it) return;
    void refresh();
    const id = setInterval(() => void refresh(), REFRESH_MS);
    return () => clearInterval(id);
  }, [it, refresh, trip]);
  // One that is open in the wallet right now, or that it has just settled, is the trip panel's to tell of.
  const inHand = trip?.ask.type === "pay" && trip.state !== "looking" && trip.state !== "unknown" ? trip.ask.tradeRef : null;
  const maybe = asked.filter((p) => p.state === "maybe" && p.trade_ref !== inHand);
  const open = maybe.map((p) => p.trade_ref).join();
  useEffect(() => {
    if (!it || !address || !open) return;
    let stopped = false;
    const look = async () => {
      for (const p of maybe) {
        const txHash = await it.find({ address, tradeRef: p.trade_ref }, p.asked_at).catch(() => null);
        if (stopped) return;
        if (txHash) await stablecoinApi.endPayment(p.trade_ref, "sent", txHash).then(refresh, () => {});
      }
    };
    void look();
    const id = setInterval(() => void look(), 2 * REFRESH_MS);
    return () => { stopped = true; clearInterval(id); };
    // `open` stands for `maybe`, which is a new list on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [it, address, open, refresh]);

  // Once, when the page has loaded: what a trip to the wallet in this tab came back with.
  useEffect(() => {
    if (!connection || connection.is !== it || connection.resumed) return;
    connection.resumed = true;
    it.resume();
  }, [it]);

  if (!it || !url) return null;
  return {
    url, linked, trip, maybe,
    clearTrip: it.clearTrip,
    start: it.start,
    onTheirWay: asked.filter((p) => p.state === "sent" && p.tx_hash !== null).map((p) => ({
      tx_hash: p.tx_hash!, submitted_at: p.asked_at, recipient_address: p.recipient_address, amount_human: formatUsdc(BigInt(p.amount_units_raw)),
      amount_units_raw: p.amount_units_raw, rpc_url: null, status: "submitted", onNode: true,
    })),
    askedHere: (tradeRef) => askedHere().includes(tradeRef),
    dismiss: (tradeRef) => void stablecoinApi.endPayment(tradeRef, "dismissed").then(refresh, () => {}),
  };
}

/** The same payment again, with the same reference: the wallet then says what became of it. */
export const askAgain = (p: AskedPayment, wallet: Address): PayAsk =>
  ({ type: "pay", address: wallet, recipient: p.recipient_address, amount: p.amount_units_raw, tradeRef: p.trade_ref });
