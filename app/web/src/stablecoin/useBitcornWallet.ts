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
import { createPublicClient, http, type Address, type Hex } from "viem";
import { createWalletClient } from "../bitcorn-wallet/client/node-client.ts";
import { askedHere } from "./askedHere";
import { movesHere, type Move } from "./moves";
import { stablecoinApi, type AskedPayment, type ContractStateResponse, type SettlementRow, type TicketRequest, type WalletStatusResponse } from "./client";
import { bitcornLinkError } from "./linkErrors";
import { untilCounted } from "./payments";
import type { PendingEntry } from "./pendingStore";
import { formatUsdc } from "./contract";
import { IN_THE_BACKGROUND, MOST_AN_HOUR, sparing } from "./sparing";
import { findPayment, newTradeRef, type Searched } from "./tradeRef";
import { DEFAULT_CHAIN } from "./wagmi";
import { hasRegisteredWallet } from "./walletStatusView";
import { createTrips, isLive, isMove, stillTrue, type Ask, type MoveAsk, type PayAsk, type Trip } from "./walletTrips";

const REFRESH_MS = 15_000;
/** One look for one payment in this time, whatever there is to look for. */
const TURN_MS = 30_000;
/** One that wasn't there is looked for again after a tenth of its age, and at the latest after this. */
const RARELY_MS = 10 * 60_000;
const here = askedHere(() => localStorage);
const moves = movesHere(() => localStorage);
/** Money moved out or brought in is known by its request, so that has its name before the wallet is asked. */
const newId = (): string => newTradeRef().slice(2, 26);

/** For looking for payments, and nothing else. What the network's node refuses isn't asked again by itself. */
const reader = sparing(createPublicClient({ chain: DEFAULT_CHAIN, transport: http(undefined, { retryCount: 0 }) }) as unknown as Parameters<typeof sparing>[0]);
/** How the search for a payment stands. `can't`: the network's node gave no answer the last time. `over`: all the time it can have left in was looked at. */
export type Search = "looking" | "can't" | "over";
/** What the client needs of the page as it is now. */
interface Now {
  linked: Address | null; router: Hex | null; onLinked: () => void;
  /** Ask the node again which payments nobody has settled: it knows more than it did, or another tab has asked for one. */
  refresh: () => Promise<void>;
  /** The node lists it as one that went, or may have. */
  listed: (tradeRef: string) => boolean;
}

function connect(url: string) {
  const now: Now = { linked: null, router: null, onLinked: () => {}, refresh: async () => {}, listed: () => false };
  /** The member's words for a payment, until the node has them. They aren't part of what the wallet is asked. */
  const notes = new Map<string, string>();
  /** When each payment was first asked for, as the node has it. */
  const since = new Map<string, number>();
  /** Payments that the node's list of settled ones has had, since this page was loaded. */
  const counted = new Set<string>();
  const searched: Searched = new Map();
  /** When each payment was last looked for, and how that went. */
  const looks = new Map<string, { at: number; is: Search; more: boolean }>();
  const looking = new Map<string, Promise<Hex | null | undefined>>();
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

  const look = async ({ address, tradeRef }: { address: Address; tradeRef: Hex }, most: number) => {
    if (!now.router) throw new Error("not ready yet");
    const onNode = since.get(tradeRef);
    const asked = [...(here.of(tradeRef)?.asks ?? []), ...(onNode === undefined ? [] : [{ from: onNode, to: onNode }])];
    here.searchFrom(tradeRef, searched);
    const was = looks.get(tradeRef)?.is;
    let is: Search = "can't";
    let more = false;
    try {
      const txHash = await findPayment(reader(most), { router: now.router, wallet: address, tradeRef, asked: asked.length ? asked : [{ from: Date.now() - 30 * 60_000, to: Date.now() }] }, searched);
      const at = searched.get(tradeRef);
      is = at?.over ? "over" : "looking";
      more = !at?.whole;
      // "Not there" is only said of the whole search. The next look goes on with it.
      return txHash ?? (more ? undefined : null);
    } finally {
      here.searchedTo(tradeRef, searched);
      looks.set(tradeRef, { at: Date.now(), is, more });
      if (is !== was) show(state.trip);
    }
  };
  /** Two who want to know of the same one at once share one look. */
  const find = (ask: { address: Address; tradeRef: Hex }, most = MOST_AN_HOUR) => {
    const going = looking.get(ask.tradeRef) ?? look(ask, most).finally(() => looking.delete(ask.tradeRef));
    looking.set(ask.tradeRef, going);
    return going;
  };
  const lastAsked = (tradeRef: string): number => Math.max(since.get(tradeRef) ?? 0, here.of(tradeRef)?.asks[0]?.to ?? 0);
  /** All the time it can have left in was searched, and it wasn't there. It isn't looked for again unless it is asked for again. */
  const isOver = (tradeRef: string): boolean => {
    here.searchFrom(tradeRef, searched);
    const at = searched.get(tradeRef);
    return at?.over === true && lastAsked(tradeRef) <= at.parts[0].to;
  };
  /** A recent one often, an old one rarely; and one whose search has more to look at goes on with the next turn. */
  const isDue = (tradeRef: string): boolean => {
    const last = looks.get(tradeRef);
    if (isOver(tradeRef)) return false;
    return !last || last.more || Date.now() - last.at >= Math.min(RARELY_MS, Math.max(TURN_MS, (Date.now() - lastAsked(tradeRef)) / 10)) - 1000;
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
      const pay = ask.type === "pay" ? ask.tradeRef : null;
      if (pay) here.named(pay, id);
      // Asked again of a wallet that was linked before: it can still say what became of it.
      if (isMove(ask) && now.linked && ask.address.toLowerCase() !== now.linked.toLowerCase()) return { none: "other_wallet" };
      const got = await stablecoinApi.getTicket(ticketFor(ask, id));
      // The window was closed while the node was at it: nothing was sent, and the node has only now written it down as one that may have been.
      if (pay && here.saysNoneSent(pay)) void end(pay, "not_sent", undefined, [id]).catch(() => {});
      if (got.ticket !== null) return got.ticket;
      return got.why === "not_a_member" ? undefined : { none: got.why === "other_wallet" ? "other_wallet" : "unchecked" };
    },
    onAnswer: trips.onAnswer,
    onSilence: trips.onSilence,
  });
  return {
    now, find, isDue, isOver, lastAsked, since, counted, end, found: trips.found,
    searchOf: (tradeRef: string): Search => (isOver(tradeRef) ? "over" : looks.get(tradeRef)?.is === "can't" ? "can't" : "looking"),
    isTelling: (tradeRef: string) => telling.has(tradeRef),
    getState: () => state,
    subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
    clearTrip: () => { trips.clear(); show(null); },
    resume: () => client.resume(),
    dismissMove: (id: string) => { moves.dismiss(id); show(state.trip); },
    seen: (id: string, block: number, units?: bigint) => { moves.seen(id, block, units); show(state.trip); },
    start(ask: Ask, note = ""): boolean {
      if (isLive(state.trip) || (ask.type !== "pay" && !isMove(ask))) return trips.start(ask);
      let what: Ask;
      let nth: number;
      let firstTry: boolean;
      // Written down before the wallet is asked, or it isn't asked: what nobody has noted could be sent twice.
      try {
        if (isMove(ask)) {
          const id = ask.id ?? newId();
          what = { ...ask, id };
          nth = moves.asked({ ...ask, id });
          firstTry = nth === 1;
        } else {
          what = ask;
          if (note.trim()) notes.set(ask.tradeRef, note.trim());
          ({ nth, firstTry } = here.askNext(ask.tradeRef, ask.nth, now.listed(ask.tradeRef)));
          here.picked(ask.tradeRef, ask.name ?? null);
        }
      } catch {
        // For one asked for before nothing new is known.
        const before = isMove(ask) ? ask.id !== undefined : here.of(ask.tradeRef) !== undefined || now.listed(ask.tradeRef);
        show(before ? { ask, state: "unknown" } : { ask, state: "failed", message: NO_ROOM, notAsked: true });
        return true;
      }
      return trips.start({ ...what, nth }, firstTry);
    },
  };
}
let connection: { url: string; is: ReturnType<typeof connect>; resumed: boolean } | null = null;

const NO_ROOM = "This browser has no room left to note down what you send, so your wallet wasn't asked. Use another browser, or call BitCorn.";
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
  /** Its wallet was asked about it, and doesn't remember it. */
  forgotten: (tradeRef: string) => boolean;
  /** How the search for it on the network stands. */
  searchOf: (tradeRef: string) => Search;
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
      setAsked((was) => untilCounted(was, payments, address, it.counted)); // `asked`, below, leaves out what the other list has by now
    } catch {
      // Keep what is shown: a payment that may have left never goes off the list by itself.
    }
    // Again when another wallet is linked: those on their way are the linked one's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [it, address]);
  const settledTx = new Map(rows.filter((r) => r.direction === "sent").map((r) => [r.trade_ref, r.tx_hash as Hex]));
  for (const ref of settledTx.keys()) it?.counted.add(ref);
  const asked = list.filter((p) => !settledTx.has(p.trade_ref));
  /** What the node lists, but for what it is just being told the end of. */
  const listed = (tradeRef: string) => asked.some((p) => p.trade_ref === tradeRef) && !it?.isTelling(tradeRef);
  if (it) Object.assign(it.now, { linked: address, router: (contractState?.settlement_router_address as Hex | undefined) ?? null, onLinked, refresh, listed } satisfies Now);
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
    let busy = false;
    const right = new Set<string>();
    /** One look a turn, for the one asked for last among those whose time has come: a recent payment is the one that can still be found. This browser keeps how far each search came. */
    const turn = async () => {
      if (busy) return;
      busy = true;
      try {
        const newestFirst = open.filter((p) => !right.has(p.trade_ref)).sort((a, b) => it.lastAsked(b.trade_ref) - it.lastAsked(a.trade_ref));
        // Searched for all of the time already. If every request for it is over, however long ago the wallet said so, that settles it.
        for (const p of newestFirst) if (it.isOver(p.trade_ref)) await notThere(p);
        const p = newestFirst.find((x) => it.isDue(x.trade_ref));
        const txHash = p && !stopped ? await it.find({ address: p.wallet_address, tradeRef: p.trade_ref }, IN_THE_BACKGROUND).catch(() => undefined) : undefined;
        if (!p || stopped || txHash === undefined) return;
        if (txHash === null) return await notThere(p);
        right.add(p.trade_ref);
        it.found(p.trade_ref, txHash);
        if (txHash !== p.tx_hash) await it.end(p.trade_ref, "sent", txHash).catch(() => {});
      } finally {
        busy = false;
      }
    };
    const notThere = async (p: AskedPayment) => {
      const requests = p.state === "maybe" ? here.noneSent(p.trade_ref) : [];
      if (requests.length) await it.end(p.trade_ref, "not_sent", undefined, requests).catch(() => {});
    };
    void turn();
    const id = setInterval(() => void turn(), TURN_MS);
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
    forgotten: (tradeRef) => here.of(tradeRef)?.forgotten === true,
    searchOf: it.searchOf,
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
