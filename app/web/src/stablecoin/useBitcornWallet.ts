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

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { usePublicClient } from "wagmi";
import type { Address, Hex } from "viem";
import { createWalletClient } from "../bitcorn-wallet/client/node-client.ts";
import { askedHere } from "./askedHere";
import { movesHere, type Move } from "./moves";
import { stablecoinApi, type AskedPayment, type ContractStateResponse, type SettlementRow, type TicketRequest, type WalletStatusResponse } from "./client";
import { bitcornLinkError } from "./linkErrors";
import type { PendingEntry } from "./pendingStore";
import { formatUsdc } from "./contract";
import { findPayment, newTradeRef, type Searched } from "./tradeRef";
import { DEFAULT_CHAIN } from "./wagmi";
import { hasRegisteredWallet } from "./walletStatusView";
import { createTrips, isLive, isMove, stillTrue, type Ask, type MoveAsk, type PayAsk, type Trip } from "./walletTrips";

const REFRESH_MS = 15_000;
const here = askedHere(() => localStorage);
const moves = movesHere(() => localStorage);
/** Money moved out or brought in is known by its request, so that has its name before the wallet is asked. */
const newId = (): string => newTradeRef().slice(2, 26);

type Reader = Parameters<typeof findPayment>[0];
/** What the client needs of the page as it is now. */
interface Now {
  linked: Address | null; router: Hex | null; reader: Reader | null; onLinked: () => void;
  /** Ask the node again which payments nobody has settled: it knows more than it did, or another tab has asked for one. */
  refresh: () => Promise<void>;
  /** The node lists it as one that went, or may have. */
  listed: (tradeRef: string) => boolean;
}

function connect(url: string) {
  const now: Now = { linked: null, router: null, reader: null, onLinked: () => {}, refresh: async () => {}, listed: () => false };
  /** The member's words for a payment, until the node has them. They aren't part of what the wallet is asked. */
  const notes = new Map<string, string>();
  /** When each payment was first asked for, as the node has it. */
  const since = new Map<string, number>();
  const searched: Searched = new Map();
  /** Payments whose end the node is being told of right now: until it has answered, its list is behind. */
  const telling = new Map<string, number>();
  /** New whenever something changed, here or in another tab, so that the page looks at all of it again. */
  let state: { trip: Trip | null } = { trip: null };
  const listeners = new Set<() => void>();
  const changed = () => { for (const l of listeners) l(); };
  const show = (trip: Trip | null) => { state = { trip }; changed(); };
  const lookAgain = () => {
    show(state.trip);
    void now.refresh();
  };
  addEventListener("storage", (e) => { if (e.key === here.KEY || e.key === moves.KEY) lookAgain(); });
  // A page the browser had put aside, for its Back button, heard of nothing meanwhile.
  addEventListener("pageshow", (e) => { if (e.persisted) lookAgain(); });

  const find = async (ask: { address: Address; tradeRef: Hex }) => {
    if (!now.reader || !now.router) throw new Error("not ready yet");
    const first = Math.min(since.get(ask.tradeRef) ?? Infinity, here.of(ask.tradeRef)?.first ?? Infinity);
    here.searchFrom(ask.tradeRef, searched);
    const txHash = await findPayment(now.reader, { router: now.router, wallet: ask.address, tradeRef: ask.tradeRef, askedAt: first === Infinity ? Date.now() - 30 * 60_000 : first }, searched);
    here.searchedTo(ask.tradeRef, searched);
    // "Not there" is only said of the whole search. The next look goes on with it.
    return txHash ?? (searched.get(ask.tradeRef)?.whole ? null : undefined);
  };
  /** Tell the node how a payment ended, and read its list again. */
  const tell = async (tradeRef: Hex, how: () => Promise<unknown>) => {
    telling.set(tradeRef, (telling.get(tradeRef) ?? 0) + 1);
    try {
      await how();
      await now.refresh();
    } finally {
      const left = telling.get(tradeRef)! - 1;
      if (left) telling.set(tradeRef, left); else telling.delete(tradeRef);
      show(state.trip);
    }
  };
  /** The node takes a no only from the last request it knows of, and only this browser knows that all of its own are over. */
  const end = (tradeRef: Hex, how: "not_sent" | "sent", txHash?: Hex, requests: string[] = []) =>
    tell(tradeRef, () => (how === "sent" ? stablecoinApi.endPayment(tradeRef, how, txHash) : Promise.all(requests.map((id) => stablecoinApi.endPayment(tradeRef, how, undefined, id)))));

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
    end,
    here,
    moves,
    find,
    show,
  });
  const client = createWalletClient({
    walletOrigin: url,
    back: "/stablecoin",
    ticket: async (ask, id) => {
      if (ask.type === "pay") here.named(ask.tradeRef, id);
      // Asked again of a wallet that was linked before: it can still say what became of it.
      if (isMove(ask) && now.linked && ask.address.toLowerCase() !== now.linked.toLowerCase()) return { none: "other_wallet" };
      const got = await stablecoinApi.getTicket(ticketFor(ask, id));
      if (got.ticket !== null) return got.ticket;
      return got.why === "not_a_member" ? undefined : { none: got.why === "other_wallet" ? "other_wallet" : "unchecked" };
    },
    onAnswer: trips.onAnswer,
    onSilence: trips.onSilence,
  });
  return {
    now, find, since, end, found: trips.found,
    isTelling: (tradeRef: string) => telling.has(tradeRef),
    getState: () => state,
    subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
    clearTrip: () => { trips.clear(); show(null); },
    resume: () => client.resume(),
    dismissMove: (id: string) => { moves.dismiss(id); show(state.trip); },
    seen: (id: string, block: number, units?: bigint) => { moves.seen(id, block, units); show(state.trip); },
    start(ask: Ask, note = ""): boolean {
      if (isMove(ask) && !isLive(state.trip)) {
        const what = { ...ask, id: ask.id ?? newId() };
        const nth = moves.asked(what);
        return trips.start({ ...what, nth }, nth === 1);
      }
      if (ask.type !== "pay" || isLive(state.trip)) return trips.start(ask);
      if (note.trim()) notes.set(ask.tradeRef, note.trim());
      const { nth, firstTry } = here.askNext(ask.tradeRef, ask.nth, now.listed(ask.tradeRef));
      here.picked(ask.tradeRef, ask.name ?? null);
      return trips.start({ ...ask, nth }, firstTry);
    },
  };
}
let connection: { url: string; is: ReturnType<typeof connect>; resumed: boolean } | null = null;

const NO_ROWS: readonly SettlementRow[] = [];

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
  /** The same, with one the wallet is open on right now for the first time, which the panel tells of: for whoever is about to pay the same person again. */
  inDoubt: AskedPayment[];
  /** Money moved out and brought in, asked for in this browser. */
  moves: Move[];
  /** Those nobody has said the end of, but for one the wallet is open on right here for the first time. */
  movesInDoubt: Move[];
  dismissMove: (id: string) => void;
  /** What the network's record says of one that went. */
  sawMove: (id: string, block: number, units?: bigint) => void;
  /** What a payment asked for here was picked by, or null for an address alone. undefined: this browser doesn't know. */
  pickedAs: (tradeRef: string) => string | null | undefined;
  /** Payments that went and that the node hasn't indexed yet, whichever browser they are from. */
  onTheirWay: PendingEntry[];
  /** Whether this browser asked for it: only then can its wallet say what became of it. */
  askedHere: (tradeRef: string) => boolean;
  dismiss: (tradeRef: string) => void;
}

export function useBitcornWallet({ walletStatus, contractState, onLinked, rows = NO_ROWS }: {
  walletStatus: WalletStatusResponse | null;
  contractState: ContractStateResponse | null;
  onLinked: () => void;
  /** The payments the node has from the chain. The two lists are read at different times, and what is in this one is settled. */
  rows?: readonly SettlementRow[];
}): BitcornWallet | null {
  const url = walletStatus?.bitcorn_wallet_url ?? null;
  if (url && connection?.url !== url) connection = { url, is: connect(url), resumed: false };
  const it = url ? connection!.is : null;
  const reader = usePublicClient({ chainId: DEFAULT_CHAIN.id }) as unknown as Reader | undefined;
  const address = hasRegisteredWallet(walletStatus) ? (walletStatus!.wallet_address as Address) : null;
  const linked = address !== null && walletStatus?.wallet_kind === "bitcorn";

  const nothing = useCallback(() => () => {}, []);
  const shown = useSyncExternalStore(it?.subscribe ?? nothing, it?.getState ?? (() => null))?.trip ?? null;

  const [list, setAsked] = useState<AskedPayment[]>([]);
  const reads = useRef({ started: 0, shown: 0 });
  const refresh = useCallback(async () => {
    if (!it) return setAsked((was) => (was.length ? [] : was));
    const read = ++reads.current.started;
    try {
      const { payments } = await stablecoinApi.getAskedPayments();
      if (read < reads.current.shown) return; // a later one was quicker
      reads.current.shown = read;
      for (const p of payments) it.since.set(p.trade_ref, p.asked_at);
      setAsked(payments);
    } catch {
      // Keep what is shown: a payment that may have left never goes off the list by itself.
    }
    // Again when another wallet is linked: those on their way are the linked one's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [it, address]);
  const settledTx = new Map(rows.filter((r) => r.direction === "sent").map((r) => [r.trade_ref, r.tx_hash as Hex]));
  const asked = list.filter((p) => !settledTx.has(p.trade_ref));
  /** What the node lists, but for what it is just being told the end of. */
  const listed = (tradeRef: string) => asked.some((p) => p.trade_ref === tradeRef) && !it?.isTelling(tradeRef);
  if (it) Object.assign(it.now, { linked: address, router: (contractState?.settlement_router_address as Hex | undefined) ?? null, reader: reader ?? null, onLinked, refresh, listed } satisfies Now);
  // Every 15 s, and whenever the wallet has said something. Those nobody has settled are looked for on the chain too.
  useEffect(() => {
    if (!it) return;
    void refresh();
    const id = setInterval(() => void refresh(), REFRESH_MS);
    return () => clearInterval(id);
  }, [it, refresh, shown]);
  const inTrip = shown?.ask.type === "pay" ? shown.ask.tradeRef : null;
  const trip = shown && inTrip
    ? stillTrue(shown, { noneSent: here.saysNoneSent(inTrip) && !listed(inTrip), newest: here.isNewest(inTrip, (shown.ask as PayAsk).nth ?? 0), settled: settledTx.get(inTrip) })
    : shown;
  // Whatever this tab's panel says, one the node calls "maybe" stays in the list, with its warning. The one row left out is that of a payment the
  // wallet is open on right here for the first time: nothing of it has left, and the panel says so.
  const inDoubt = asked.filter((p) => p.state === "maybe" && !it?.isTelling(p.trade_ref));
  const firstTime = isLive(trip) && !trip!.mayHaveGone;
  const maybe = inDoubt.filter((p) => !(firstTime && p.trade_ref === inTrip));
  // Those called sent are looked for too: whoever said so can have been wrong about the transaction.
  const open = asked.filter((p) => p.state === "sent" || maybe.includes(p));
  const openRefs = open.map((p) => p.trade_ref + p.state).join();
  useEffect(() => {
    if (!it || !openRefs) return;
    let stopped = false;
    let looking = false;
    const right = new Set<string>();
    const look = async () => {
      if (looking) return;
      looking = true;
      for (const p of open) {
        if (right.has(p.trade_ref)) continue;
        // One asked for days ago takes many searches: all of them now when it was asked here, where that can settle it. This browser keeps how far
        // it came, so it is done once. For any other, one look at a time: the network's node is everybody's.
        let txHash: Hex | null | undefined | "unread";
        do txHash = await it.find({ address: p.wallet_address, tradeRef: p.trade_ref }).catch(() => "unread" as const); while (txHash === undefined && !stopped && here.of(p.trade_ref));
        if (stopped) return;
        if (txHash === null && p.state === "maybe") {
          // Not there. If every request for it is over, however long ago the wallet said so, that settles it.
          const requests = here.noneSent(p.trade_ref);
          if (requests.length) await it.end(p.trade_ref, "not_sent", undefined, requests).catch(() => {});
        } else if (txHash && txHash !== "unread") {
          right.add(p.trade_ref);
          it.found(p.trade_ref, txHash);
          if (txHash !== p.tx_hash) await it.end(p.trade_ref, "sent", txHash).catch(() => {});
        }
      }
      looking = false;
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
  const allMoves = moves.all();
  return {
    url, linked, trip, maybe, inDoubt,
    clearTrip: it.clearTrip,
    start: it.start,
    onTheirWay: asked.filter((p) => p.state === "sent" && p.tx_hash !== null).map((p) => ({
      tx_hash: p.tx_hash!, submitted_at: p.asked_at, recipient_address: p.recipient_address, amount_human: formatUsdc(BigInt(p.amount_units_raw)),
      amount_units_raw: p.amount_units_raw, rpc_url: null, status: "submitted", onNode: true,
    })),
    moves: allMoves, movesInDoubt: allMoves.filter((m) => m.state === "maybe" && !(firstTime && isMove(trip!.ask) && trip!.ask.id === m.id)),
    dismissMove: it.dismissMove, sawMove: it.seen, pickedAs: (tradeRef) => here.of(tradeRef)?.name,
    askedHere: (tradeRef) => here.of(tradeRef) !== undefined,
    dismiss: (tradeRef) => void stablecoinApi.endPayment(tradeRef, "dismissed").then(refresh, () => {}),
  };
}

/** The very same move again, by its id: its wallet then says what became of it, and never sends it a second time. */
export const moveAgain = (m: Move): MoveAsk =>
  (m.kind === "collect" ? { type: "collect", id: m.id, address: m.wallet as Address }
    : { type: "send", id: m.id, address: m.wallet as Address, recipient: m.to as Address, amount: m.units!, ...(m.name ? { name: m.name } : {}) });
/** One like it, but a new one: the last is over. */
export const anew = (ask: Ask): Ask => { if (!isMove(ask)) return ask; const { id: _, nth: __, ...rest } = ask; return rest; };

/** The same payment again, with the same reference, of the wallet it was asked of: that one then says what became of it. */
export const askAgain = (p: AskedPayment): PayAsk =>
  ({ type: "pay", address: p.wallet_address, recipient: p.recipient_address, amount: p.amount_units_raw, tradeRef: p.trade_ref });
