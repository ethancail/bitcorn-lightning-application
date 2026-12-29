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
import { stablecoinApi, type AskedPayment, type ContractStateResponse, type SettlementRow, type TicketRequest, type WalletStatusResponse, type WentPayment } from "./client";
import { bitcornLinkError } from "./linkErrors";
import { untilCounted } from "./payments";
import type { PendingEntry } from "./pendingStore";
import { formatUsdc } from "./contract";
import { lookInList, newTradeRef, type Search } from "./tradeRef";
import type { OthersRead } from "./twoWallets";
import { DEFAULT_CHAIN } from "./wagmi";
import { hasRegisteredWallet } from "./walletStatusView";
import { createTrips, isLive, isMove, stillTrue, type Ask, type MoveAsk, type PayAsk, type Trip } from "./walletTrips";

const REFRESH_MS = 15_000;
const here = askedHere(() => localStorage);
const moves = movesHere(() => localStorage);
/** Money moved out or brought in is known by its request, so that has its name before the wallet is asked. */
const newId = (): string => newTradeRef().slice(2, 26);

const network = createPublicClient({ chain: DEFAULT_CHAIN, transport: http(undefined, { retryCount: 0 }) });
/** How long a member who has tapped waits to hear that there is no internet. */
const REACH_MS = 8000;
const canReadNetwork = (): Promise<boolean> =>
  Promise.race([network.getBlockNumber({ cacheTime: 0 }).then(() => true, () => false), new Promise<boolean>((no) => setTimeout(no, REACH_MS, false))]);
/** The last block whose time was asked for: the node's list gets longer every half hour, and is asked how long it is far more often. */
let made = { block: 0, at: 0 };
async function timeOf(block: number): Promise<number> {
  if (made.block !== block) made = { block, at: Number((await network.getBlock({ blockNumber: BigInt(block) })).timestamp) * 1000 };
  return made.at;
}
/** What the client needs of the page as it is now. */
interface Now {
  linked: Address | null; router: Hex | null; onLinked: () => void;
  /** Ask the node again which payments nobody has settled: it knows more than it did, or another tab has asked for one. */
  refresh: () => Promise<void>;
  /** The node lists it as one that went, or may have. null: its list hasn't been read yet. */
  listed: (tradeRef: string) => boolean | null;
}

function connect(url: string) {
  const now: Now = { linked: null, router: null, onLinked: () => {}, refresh: async () => {}, listed: () => null };
  /** The member's words for a payment, until the node has them. They aren't part of what the wallet is asked. */
  const notes = new Map<string, string>();
  /** Payments that the node's list of settled ones has had, since this page was loaded. */
  const counted = new Set<string>();
  /** What the node's list says of those that aren't in it, as of the last look. */
  let search = new Map<string, Search>();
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

  /**
   * Whether the node's list would have the payments in doubt by now. One that it would have, and whose every request is over, sent nothing.
   * Nothing is concluded when the node or the network doesn't answer.
   */
  const look = async () => {
    const found = await lookInList({
      completeTo: async () => {
        const { complete_to, staleness_label } = await stablecoinApi.getSyncCursor(AbortSignal.timeout(12_000));
        return complete_to ?? (complete_to === null && staleness_label === "fresh" ? "reading" : null);
      },
      timeOf,
      notListed: async () => (await stablecoinApi.getAskedPayments()).payments,
    }, DEFAULT_CHAIN.id, (p) => {
      const it = here.of(p.trade_ref);
      return { last: Math.max(p.asked_at, it?.last ?? 0), router: it ? it.router : now.router };
    });
    const isNew = found.size !== search.size || [...found].some(([ref, is]) => search.get(ref) !== is);
    search = found;
    // All of them before anything is waited for: one can be asked for again meanwhile.
    const none: [string, string[]][] = [];
    for (const [ref, is] of found) {
      if (is !== "over") continue;
      here.notListed(ref);
      none.push([ref, here.noneSent(ref)]);
    }
    if (isNew) show(state.trip);
    await Promise.all(none.filter(([, requests]) => requests.length > 0).map(([ref, requests]) => end(ref as Hex, "not_sent", undefined, requests).catch(() => {})));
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
    end,
    here,
    moves,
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
    reachable: canReadNetwork,
    onAnswer: trips.onAnswer,
    onSilence: trips.onSilence,
    onNotLeft: trips.onNotLeft,
  });
  return {
    now, counted, look,
    searchOf: (tradeRef: string): Search => search.get(tradeRef) ?? "looking",
    isTelling: (tradeRef: string) => telling.has(tradeRef),
    noteOf: (tradeRef: string) => notes.get(tradeRef) ?? null,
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
          ({ nth, firstTry } = here.askNext(ask.tradeRef, now.router, ask.nth, now.listed(ask.tradeRef)));
          here.picked(ask.tradeRef, ask.name ?? null);
        }
      } catch {
        // For one asked for before nothing new is known.
        const before = isMove(ask) ? ask.id !== undefined : here.of(ask.tradeRef) !== undefined || now.listed(ask.tradeRef) === true;
        show(before ? { ask, state: "unknown" } : { ask, state: "failed", message: NO_ROOM, notAsked: true });
        return true;
      }
      return trips.start({ ...what, nth }, firstTry);
    },
  };
}
let connection: { url: string; is: ReturnType<typeof connect>; resumed: boolean } | null = null;

const NO_ROOM = "This browser has no room left to note down what you send, so your wallet wasn't asked. Use another browser, or call BitCorn.";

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
  /** Payments that went, from a wallet of this member's that isn't linked now, whichever browser they are from. This wallet's money is without them. */
  went: WentPayment[];
  /** Whether `inDoubt` and `went` are what the node says, or only what it hasn't said yet. */
  others: OthersRead;
  /** Ask the node again. */
  readOthers: () => void;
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
  /** What the node's list says of it. */
  searchOf: (tradeRef: string) => Search;
  dismiss: (tradeRef: string) => void;
}

export function useBitcornWallet({ walletStatus, contractState, onLinked, rows }: {
  walletStatus: WalletStatusResponse | null;
  contractState: ContractStateResponse | null;
  onLinked: () => void;
  /** The payments the node has from the chain, or null until they have been read. The two lists are read at different times, and what is in this one is settled. */
  rows: readonly SettlementRow[] | null;
}): BitcornWallet | null {
  const url = walletStatus?.bitcorn_wallet_url ?? null;
  if (url && connection?.url !== url) connection = { url, is: connect(url), resumed: false };
  const it = url ? connection!.is : null;
  const address = hasRegisteredWallet(walletStatus) ? (walletStatus!.wallet_address as Address) : null;
  const linked = address !== null && walletStatus?.wallet_kind === "bitcorn";

  const nothing = useCallback(() => () => {}, []);
  const shown = useSyncExternalStore(it?.subscribe ?? nothing, it?.getState ?? (() => null))?.trip ?? null;

  /** null: not read yet. */
  const [list, setAsked] = useState<AskedPayment[] | null>(null);
  const [wentThen, setWent] = useState<WentPayment[]>([]);
  /** Of which linked wallet the list was read: another one's says nothing of what this one was linked in place of. */
  const [others, setOthers] = useState<OthersRead & { of: string | null }>({ of: null, read: false, fails: 0 });
  /**
   * A payment that the node calls doubtful, and that this browser's own wallet has said went: the node hasn't heard that yet, or was down. The panel says "you paid", so the list and the
   * form do too. Not once the node believed it and doesn't any more, or has a list that is whole for long enough without it: then all of them say "may have been sent".
   */
  const asHeard = (p: AskedPayment): AskedPayment => {
    const own = p.state === "maybe" ? here.of(p.trade_ref) : undefined;
    return own?.txHash && !own.believed && it?.searchOf(p.trade_ref) !== "over" ? { ...p, state: "sent", tx_hash: own.txHash as Hex } : p;
  };
  const reads = useRef({ started: 0, shown: 0 });
  const refresh = useCallback(async () => {
    if (!it) return setAsked(null);
    const read = ++reads.current.started;
    try {
      const { payments, went = [] } = await stablecoinApi.getAskedPayments();
      if (read < reads.current.shown) return; // a later one was quicker
      reads.current.shown = read;
      for (const p of payments) if (p.state === "sent") here.believed(p.trade_ref);
      setWent(went);
      setOthers({ of: address, read: true, fails: 0 });
      setAsked((was) => untilCounted((was ?? []).map(asHeard), payments, address, it.counted)); // `asked`, below, leaves out what the other list has by now
    } catch {
      // Keep what is shown: a payment that may have left never goes off the list by itself.
      setOthers((was) => (was.of === address ? { ...was, fails: was.fails + 1 } : { of: address, read: false, fails: 1 }));
    }
    // Again when another wallet is linked: those on their way are the linked one's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [it, address]);
  const settledTx = new Map((rows ?? []).filter((r) => r.direction === "sent").map((r) => [r.trade_ref, r.tx_hash as Hex]));
  for (const ref of settledTx.keys()) it?.counted.add(ref);
  const nodeSays = (list ?? []).filter((p) => !settledTx.has(p.trade_ref));
  // The panel says that it went, and the node has never been read since it was asked for, or was down by then: it is in the list all the same.
  const only = shown?.state === "sent" && shown.ask.type === "pay" && shown.txHash && !it?.counted.has(shown.ask.tradeRef) && !nodeSays.some((p) => p.trade_ref === (shown.ask as PayAsk).tradeRef)
    ? { ask: shown.ask, tx_hash: shown.txHash } : null;
  const asked: AskedPayment[] = [
    ...(only ? [{ trade_ref: only.ask.tradeRef, wallet_address: only.ask.address.toLowerCase() as Hex, recipient_address: only.ask.recipient.toLowerCase() as Hex, amount_units_raw: only.ask.amount, note: it!.noteOf(only.ask.tradeRef),
      asked_at: here.of(only.ask.tradeRef)?.last ?? Date.now(), state: "sent" as const, tx_hash: only.tx_hash }] : []),
    ...nodeSays.map(asHeard),
  ];
  const read = list !== null && rows !== null;
  /** What the node lists, but for what it is just being told the end of. */
  const listed = (tradeRef: string) => (nodeSays.some((p) => p.trade_ref === tradeRef) ? !it?.isTelling(tradeRef) : read ? false : null);
  if (it) Object.assign(it.now, { linked: address, router: (contractState?.settlement_router_address as Hex | undefined) ?? null, onLinked, refresh, listed } satisfies Now);
  // Every 15 s, and whenever the wallet has said something.
  useEffect(() => {
    if (!it) return;
    void refresh();
    const id = setInterval(() => void refresh(), REFRESH_MS);
    return () => clearInterval(id);
  }, [it, refresh, shown]);
  const inTrip = shown?.ask.type === "pay" ? shown.ask.tradeRef : null;
  // The wallet can have told a page loaded after this one that it went. That is this browser's own note, and it counts while the node hasn't come to doubt it (`asHeard`). The
  // node's "sent" alone doesn't: any device on the member's network can say that to it.
  const heard = inTrip !== null && asked.some((p) => p.trade_ref === inTrip && p.state === "sent") ? (here.of(inTrip)?.txHash as Hex | undefined) : undefined;
  // Read from the network, and from a wallet that isn't linked any more: that is in no list of rows, and it went.
  const fromAnother = wentThen.find((p) => p.indexed && p.trade_ref === inTrip)?.tx_hash ?? undefined;
  // The panel says that it went, and the list has it in doubt again: then both say so.
  const doubted = heard === undefined && asked.some((p) => p.trade_ref === inTrip && p.state === "maybe") && here.of(inTrip!)?.txHash !== undefined;
  const trip = shown && inTrip
    ? stillTrue(shown, { doubted, noneSent: here.saysNoneSent(inTrip) && !listed(inTrip), read, newest: here.isNewest(inTrip, (shown.ask as PayAsk).nth ?? 0), settled: settledTx.get(inTrip) ?? fromAnother ?? heard })
    : shown;
  // Whatever this tab's panel says, one the node calls "maybe" stays in the list, with its warning. The one row left out is that of a payment the
  // wallet is open on right here for the first time: nothing of it has left, and the panel says so.
  const inDoubt = asked.filter((p) => p.state === "maybe" && !it?.isTelling(p.trade_ref));
  const firstTime = isLive(trip) && !trip!.mayHaveGone;
  const maybe = inDoubt.filter((p) => !(firstTime && p.trade_ref === inTrip));
  // By the node's list alone. A row that leaves this page for as long as the node is told of its end, and comes back because the node refuses it, must not start another look at once.
  const maybeRefs = nodeSays.filter((p) => p.state === "maybe").map((p) => p.trade_ref).join();
  useEffect(() => {
    if (!it || !maybeRefs) return;
    let busy = false;
    const look = () => {
      if (busy) return;
      busy = true;
      void it.look().catch(() => {}).finally(() => { busy = false; });
    };
    look();
    const id = setInterval(look, REFRESH_MS);
    return () => clearInterval(id);
  }, [it, maybeRefs]);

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
    // The list can be from before another wallet was linked: what that one sent isn't on its way out of this one. It went, all the same.
    went: [
      ...wentThen.filter((p) => p.wallet_address !== address?.toLowerCase()),
      ...asked.filter((p) => p.state === "sent" && p.wallet_address !== address?.toLowerCase() && !wentThen.some((w) => w.trade_ref === p.trade_ref)).map((p): WentPayment => ({ ...p, seen_at: null, by: "bitcorn", indexed: false })),
    ],
    onTheirWay: asked.filter((p) => p.state === "sent" && p.tx_hash !== null && p.wallet_address === address?.toLowerCase()).map((p) => ({
      tx_hash: p.tx_hash!, submitted_at: p.asked_at, recipient_address: p.recipient_address, amount_human: formatUsdc(BigInt(p.amount_units_raw)),
      amount_units_raw: p.amount_units_raw, rpc_url: null, status: "submitted", onNode: true, trade_ref: p.trade_ref, note: p.note,
      ...(here.of(p.trade_ref)?.txHash ? {} : { told: true as const }),
    })),
    others: others.of === address ? others : { read: false, fails: 0 }, readOthers: () => void refresh(),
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
