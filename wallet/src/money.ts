// Paying and sending: the figures a member agrees to, and the steps between their tap and
// the network.
import { formatUnits, getAddress, isAddress, isAddressEqual, parseUnits, type Address, type Hex } from "viem";
import { DOLLAR, LIMITS } from "../server/limits.ts";
import type { Client, Prepared } from "./account.ts";
import { ROUTER, routerAbi, storeName, USDC, usdcAbi } from "./config.ts";
import type { Answer } from "./conversation.ts";
import { asFailure, Failure, unanswered, wasTurnedAway } from "./failure.ts";
import { sameName } from "./names.ts";
import { canReceive, type Action } from "./policy.ts";
import type { Sent, WireOperation } from "./protocol.ts";

export type MoneyAction = Extract<Action, { kind: "pay" | "send" }>;
export type CollectAction = Extract<Action, { kind: "collect" }>;
export interface Quote { fee: bigint; net: bigint }

/** Exact to the last digit: never rounded, so a small fee can't look free. */
export function formatUsdc(units: bigint): string {
  const [whole, part = ""] = formatUnits(units, 6).split(".");
  return `${whole.replace(/\B(?=(\d{3})+$)/g, ",")}.${part.padEnd(2, "0")}`;
}

const CENT = 10_000n;
/** In whole cents, as money is written: what somebody has or gets is never rounded up, and a fee never down. */
export const cents = (units: bigint, up = false): string => formatUsdc(((units + (up ? CENT - 1n : 0n)) / CENT) * CENT);
export const isWholeCents = (units: bigint): boolean => units % CENT === 0n;

/**
 * What the screen says, worked out from the action read back from the operation itself. In cents, the fee rounded up and what they get rounded down,
 * so that the three add up. When what leaves isn't whole cents itself, all three are exact: then no cent on screen is one that isn't so.
 */
export function figures(action: MoneyAction, quote: Quote) {
  const whole = isWholeCents(action.amount);
  return {
    leaves: formatUsdc(action.amount), receives: whole ? cents(quote.net) : formatUsdc(quote.net), fee: whole ? cents(quote.fee, true) : formatUsdc(quote.fee),
    rate: formatUnits((quote.fee * 1_000_000n) / action.amount, 4).replace(/(\.\d\d)\d+$/, "$1"),
    to: getAddress(action.recipient),
  };
}

export async function readQuote(client: Client, action: MoneyAction): Promise<Quote> {
  if (action.kind === "send") return { fee: 0n, net: action.amount };
  try {
    const [fee, net] = await client.readContract({ address: ROUTER, abi: routerAbi, functionName: "quoteFee", args: [action.amount] });
    if (fee + net !== action.amount) throw new Error("the fee and the rest don't add up");
    return { fee, net };
  } catch (err) {
    throw unanswered(asFailure(err)) ? asFailure(err) : new Failure("fee_unknown", { cause: err });
  }
}

export const readBalance = (client: Client, address: Address): Promise<bigint> =>
  client.readContract({ address: USDC, abi: usdcAbi, functionName: "balanceOf", args: [address] });

/** Did this signature bring its money in? USDC's own word on it, whoever's operation it was and whatever became of our looking for that. */
export const wasCollected = (client: Client, from: Address, nonce: Hex): Promise<boolean> =>
  client.readContract({ address: USDC, abi: usdcAbi, functionName: "authorizationState", args: [from, nonce] });

/** The reasons a payment can't work that we can name now, before anyone is asked to approve it. */
export async function assertPossible(client: Client, from: Address, action: MoneyAction): Promise<void> {
  if (!canReceive(action.recipient, from)) throw new Failure("cannot_receive");
  // The server holds to it whatever this page says. What a day still has room for only the server knows: it says so when it is asked for a price, before there is anything to approve.
  if (action.kind === "pay" && action.amount > BigInt(LIMITS.dollars.aPayment * DOLLAR)) throw new Failure("over_payment_cap");
  if ((await readBalance(client, from)) < action.amount) throw new Failure("too_little_usdc");
  if (action.kind !== "pay") return;
  const read = (functionName: "maxTxAmount" | "dailyVolumeCap" | "currentWindowVolume") =>
    // The test network's router is an older one without these. No answer means no limit to warn about: the network still decides.
    client.readContract({ address: ROUTER, abi: routerAbi, functionName }).catch(() => null);
  const [paused, most, daily, used] = await Promise.all([
    client.readContract({ address: ROUTER, abi: routerAbi, functionName: "paused" }), read("maxTxAmount"), read("dailyVolumeCap"), read("currentWindowVolume"),
  ]);
  if (paused) throw new Failure("router_paused");
  if (most !== null && action.amount > most) throw new Failure("over_payment_cap");
  if (daily !== null && used !== null && used + action.amount > daily) throw new Failure("over_daily_cap");
}

/**
 * From the member's tap to the network. The router has no "at most this fee" setting, so
 * the fee is read again right before signing, and once more after it: a signed payment
 * whose fee moved is thrown away here, unsent.
 */
export async function approve(
  shown: Quote, prepared: Prepared,
  steps: {
    quote(): Promise<Quote>;
    sign(p: Prepared): Promise<{ op: WireOperation; sent: Sent }>;
    /** Called only once nothing stands between the payment and the network. What it throws stops the payment, unsent. */
    sending(sent: Sent): Promise<void>;
    submit(op: WireOperation, sent: Sent): Promise<Hex>;
  },
): Promise<{ txHash: Hex; userOpHash: Hex }> {
  const unchanged = async () => {
    const now = await steps.quote();
    if (now.fee !== shown.fee || now.net !== shown.net) throw new Failure("fee_changed");
  };
  await unchanged();
  const { op, sent } = await steps.sign(prepared);
  await unchanged();
  await steps.sending(sent);
  return { txHash: await steps.submit(op, sent), userOpHash: sent.hash };
}

// ── What a member types ────────────────────────────────────────────────────
export function parseRecipient(typed: string): Address {
  const text = typedAddress(typed);
  if (!isAddress(text, { strict: false })) throw new Failure("not_an_address");
  // Capital letters in an address are a check against typing mistakes. One all in small letters, or all in capitals, has none. The app has the same rule (app/web/src/stablecoin/address.ts).
  if (!hasNoCapitals(text) && !isAllCapitals(text) && !isAddress(text)) throw new Failure("address_typo");
  return getAddress(text);
}
/** Written without its capitals an address is still good, but nothing in it can show a wrong letter. */
export const hasNoCapitals = (typed: string): boolean => /^0x[0-9a-f]{40}$/.test(typedAddress(typed));
/** All in capitals: the same. */
export const isAllCapitals = (typed: string): boolean => /^0x[0-9A-F]{40}$/.test(typedAddress(typed)) && !hasNoCapitals(typed);
/** As the app's forms take it (app/web/src/stablecoin/address.ts): without the gaps, and the comma or full stop before or after it, that came along when it was copied. "0X" is how some places write it. */
const typedAddress = (typed: string): string => typed.replace(/\s+/g, "").replace(/^[,.]+|[,.]+$/g, "").replace(/^0X/, "0x");
export function parseAmount(typed: string): bigint {
  const text = typed.trim().replace(/^\$/, "");
  // Commas only where thousands go: "1,5" is not 15.
  if (!/^(\d+|\d{1,3}(,\d{3})+)(\.\d{1,6})?$/.test(text)) throw new Failure("not_an_amount");
  const units = parseUnits(text.replaceAll(",", ""), 6);
  if (units === 0n) throw new Failure("not_an_amount");
  return units;
}

// ── What already left from here ────────────────────────────────────────────
// Written down right before it goes, so it can be found again after a reload, a closed tab or a node page that is gone.
// Every tab of this browser shares the list, so it is only ever changed by one of them at a time. The record itself is on the disk too before it goes (disk.ts).
const SENT_KEY = storeName("bitcorn-wallet-sent");
/** How many settled ones are remembered, so that one asked for again is answered and not paid again. */
const REMEMBER = 2000;
/** It ran out, or the network turned it down: it left, moved nothing, and can't any more. */
export type Ended = "reverted" | "never_ran";
export const isEnded = (code: string): code is Ended => code === "reverted" || code === "never_ran";
/**
 * `txHash`: the network confirmed it, in this transaction. `ended`: it moved nothing. With neither, nobody has said how it ended.
 * `id`: the page's request it was for, or null when the member asked for it here. A send has no `ref`.
 */
export interface SentRecord extends Sent { id: string | null; ref: string | null; recipient: Address; amount: string; txHash: Hex | null; ended?: Ended; /** What the member's node called the recipient, when the member approved it. */ name?: string; /** Money that came in: `recipient` is then where it came from, and this the signature's own number, by which USDC knows whether it was used. */ auth?: Hex; /** USDC said it arrived, and the member has been told. */ arrived?: true; /** When it left, by this browser's clock. */ at?: number; /** Its end wasn't known when this wallet was opened next: nobody had told the member. Until they have dealt with it, the same again is not offered without a word (`doubled`), however long ago it was. */ doubt?: true }
/** A payment or a send as a page asks for it. The `id` is new for every request, so the same one again is a page loaded again. */
export interface Asked { id: string; address: Address; recipient: Address; amount: string; tradeRef?: Hex; /** For a payment: the how-manieth request for it this is. */ nth?: number; /** What the node calls the recipient. */ name?: string }
/** Bringing money in: the page says neither from where nor how much, so it is told by the request alone. */
export interface AskedIn { id: string; address: Address; recipient?: undefined; amount?: undefined; tradeRef?: undefined; nth?: number; name?: undefined }

const sentRecords = (store: Storage): SentRecord[] => {
  try { return JSON.parse(store.getItem(SENT_KEY) ?? "[]") as SentRecord[]; } catch { return []; }
};
const change = (store: Storage, how: (all: SentRecord[]) => SentRecord[]): Promise<void> =>
  navigator.locks.request(SENT_KEY, () => {
    const all = how(sentRecords(store));
    // Room is made by forgetting old ones the network has settled. One it hasn't is never forgotten.
    store.setItem(SENT_KEY, JSON.stringify(all.filter((r, i) => isOpen(r) || i >= all.length - REMEMBER)));
  });
const isOpen = (r: SentRecord) => !r.txHash && !r.ended && !r.arrived;
/** The same reference, in whatever case it is written. One that moved nothing has given its reference back. */
const withRef = (all: SentRecord[], ref: string) => all.find((r) => r.ref === ref.toLowerCase() && !r.ended);
/** What already left for this: the same wallet, address, amount and reference, and either the very same request or, for a payment, any that didn't end in nothing. */
function match(all: SentRecord[], { id, address, recipient, amount, tradeRef }: Asked | AskedIn): SentRecord | undefined {
  if (recipient === undefined) return all.filter((r) => r.auth && r.id === id && isAddressEqual(r.sender, address)).at(-1);
  const same = all.filter((r) => !r.auth && isAddressEqual(r.sender, address) && isAddressEqual(r.recipient, recipient) && r.amount === amount
    && r.ref === (tradeRef?.toLowerCase() ?? null) && (r.id === id || (r.ref !== null && !r.ended)));
  return same.find((r) => !r.ended) ?? same.at(-1);
}

// A page can be told "nothing was sent" while another window still shows the same payment, with its Approve button, or is still loading; and
// Safari can load this page again with a request that was already answered. So a "no" takes the payment or send back from every request that had
// taken it up, and, where the page counts its requests (`nth`), from every one made before those. Asked for anew after that, by a new request, it
// is a new try, and a "no" from one that was already over doesn't touch it.
const TURNS_KEY = storeName("bitcorn-wallet-turns"); // with the list above, always: one of them without the other would say that a payment that went hasn't
/** Of one payment or send. `times`: how often it was taken back. `newest`: the highest `nth` that took it up. `upTo`: every request up to that one is over, seen here or not. */
interface Back { what: string; times: number; newest: number; upTo: number }
/**
 * A request that took one up, and how often that had been taken back by then. `onDisk`: this browser had shown by then that it puts a record on the disk before anything
 * leaves (disk.ts), and nothing leaves by such a request without one. So what it sent is known, also after the browser died. Without it a record can have been lost, and nobody can tell.
 */
interface TakenUp { id: string; what: string; times: number; nth: number; onDisk?: true }
interface Turns { back: Back[]; at: TakenUp[] }
const turns = (store: Storage): Turns => { try { return { back: [], at: [], ...(JSON.parse(store.getItem(TURNS_KEY) ?? "{}") as Partial<Turns>) }; } catch { return { back: [], at: [] }; } };
/** A payment is told by its reference, whoever asks. A send has none: each request is one of its own. */
const nameOf = ({ id, tradeRef }: Pick<Asked, "id" | "tradeRef">) => tradeRef?.toLowerCase() ?? `send ${id}`;
const backOf = (t: Turns, what: string): Back => t.back.find((b) => b.what === what) ?? { what, times: 0, newest: 0, upTo: 0 };
const keep = (store: Storage, t: Turns, b: Back) =>
  store.setItem(TURNS_KEY, JSON.stringify({ back: [...t.back.filter((x) => x.what !== b.what), b].slice(-REMEMBER), at: t.at.slice(-REMEMBER) }));
const isOver = (b: Back, r: TakenUp) => r.times !== b.times || (r.nth > 0 && r.nth <= b.upTo);

/**
 * This request has the payment or send now. The same request again, on a page loaded again, is where it was and not a new try. False: it was taken back since.
 * `onDisk`: only noted for a new one. What a page loaded before did with the same request, without a disk, can't be made good by this one.
 */
export async function takeUp(store: Storage, asked: Pick<Asked, "id" | "tradeRef" | "nth">, onDisk: boolean): Promise<boolean> {
  let good = false;
  await navigator.locks.request(SENT_KEY, () => {
    const t = turns(store);
    const b = backOf(t, nameOf(asked));
    let mine = t.at.find((r) => r.id === asked.id);
    if (!mine) keep(store, { ...t, at: [...t.at, mine = { id: asked.id, what: b.what, times: b.times, nth: asked.nth ?? 0, ...(onDisk ? { onDisk } : {}) }] }, { ...b, newest: Math.max(b.newest, mine.nth) });
    good = !isOver(b, mine);
  });
  return good;
}
/**
 * The page is about to be told that nothing was sent. What already left for this after all, if anything; if not, from here on nothing will: not from this
 * request, nor from any other up to `noUpTo`. One that was over already takes nothing back: a newer try goes on.
 */
export async function takeBack(store: Storage, asked: Asked | AskedIn): Promise<SentRecord | undefined> {
  let left: SentRecord | undefined;
  await navigator.locks.request(SENT_KEY, () => {
    left = match(sentRecords(store), asked);
    if (left && !left.ended) return;
    const t = turns(store);
    const b = backOf(t, nameOf(asked));
    const nth = asked.nth ?? 0;
    if (isOver(b, t.at.find((r) => r.id === asked.id) ?? { id: asked.id, what: b.what, times: b.times, nth })) return;
    keep(store, t, { ...b, times: b.times + 1, upTo: Math.max(b.upTo, b.newest, nth) });
  });
  return left;
}
/** Every request for this payment up to this one is over. */
export const noUpTo = (store: Storage, asked: Pick<Asked, "id" | "tradeRef">): number => backOf(turns(store), nameOf(asked)).upTo;
/**
 * Does this browser know what became of every request for this payment there ever was, from the first up to that one? It has a note of each, and each was taken up when a record
 * was sure to reach the disk (`onDisk`). So with none here (`takeBack`), none of them sent it. A note is missing when that window never loaded, or when it was lost or cleared.
 */
export function knowsAll(store: Storage, asked: Pick<Asked, "id" | "tradeRef">, upTo: number): boolean {
  const notes = turns(store).at.filter((r) => r.what === nameOf(asked) && r.nth > 0 && r.nth <= upTo);
  return upTo > 0 && notes.every((r) => r.onDisk) && new Set(notes.map((r) => r.nth)).size === upTo;
}
/** Another request took this same payment up, and nobody has taken it back from it: a window with it may still be open, and send it. */
export function openElsewhere(store: Storage, asked: Pick<Asked, "id" | "tradeRef">): boolean {
  const t = turns(store);
  const b = backOf(t, nameOf(asked));
  return t.at.some((r) => r.what === b.what && r.id !== asked.id && !isOver(b, r));
}

/**
 * This payment or send was asked for before, nobody has ended that, and this browser remembers it: with nothing written down as sent, it hasn't gone from here.
 * `false`: the page says that it asked before, and this browser doesn't know of the first time: that window never loaded, or its data was cleared since. That
 * stays so, however often it is asked for from then on. It is said too when a record of what an earlier request sent can have been lost: `read` is false when the disk
 * can't be read now (disk.ts). `null`: this is the first time, or a new try after a certain no. Look before the request takes it up (`takeUp`).
 */
export function askedBefore(store: Storage, asked: Pick<Asked, "id" | "tradeRef" | "nth">, read: boolean): boolean | null {
  const t = turns(store);
  const b = backOf(t, nameOf(asked));
  const mine = t.at.filter((r) => r.what === b.what);
  // The first one this browser knows of wasn't the first there was.
  if (Math.min(asked.nth ?? 1, ...mine.map((r) => r.nth || 1)) > 1) return false;
  if (mine.length && !(read && mine.every((r) => r.onDisk))) return false;
  return mine.some((r) => !isOver(b, r)) || null;
}

/**
 * The page has asked for this payment by a number below this one that this browser has no note of. `askedBefore` looks at the first one only. That one's window can have loaded after this
 * browser's data was cleared, and then what was sent in between is forgotten too (review G, 4). For the screen alone: the page counts for itself, and its no waits for the node's list
 * (`knowsAll`). A send asked for again is the same request and has one note, so of a send this can't be told.
 */
export function missesOne(store: Storage, asked: Pick<Asked, "id" | "tradeRef" | "nth">): boolean {
  const nth = asked.nth ?? 1;
  const known = turns(store).at.filter((r) => r.what === nameOf(asked) && r.nth > 0 && r.nth < nth).map((r) => r.nth);
  return asked.tradeRef !== undefined && new Set(known).size < nth - 1;
}

/**
 * This request took the payment or send up here (`takeUp`), and that is still noted. When it isn't, this browser's data was cleared while its window was open: whatever
 * another window sent meanwhile is forgotten with it, so from then on this one speaks for itself alone, like one that never knew (`askedBefore`: false).
 */
export const stillKnown = (store: Storage, { id }: Pick<Asked, "id">): boolean => turns(store).at.some((r) => r.id === id);

/** Every "no" that the page hears, whatever it is built from: it says so when an earlier try is unknown here, so that nobody takes it for an answer about that one. */
export const asFarAsKnown = (a: Answer, before: boolean | null): Answer =>
  (before === false && (a.type === "failed" || a.type === "cancelled") ? { ...a, noMemory: true } : a);

/** Whatever left by this request is on record here: it was taken up when a record was sure to reach the disk, and nothing may leave by it without one. */
export const isSureOf = (store: Storage, { id }: Pick<Asked, "id">): boolean => turns(store).at.some((r) => r.id === id && r.onDisk);
/** It turns out that this request was open before, and that this browser has forgotten it. So nobody here is sure of it, or of the payment, from now on. */
export const notSureOf = (store: Storage, { id }: Pick<Asked, "id">): Promise<void> => navigator.locks.request(SENT_KEY, () => {
  const t = turns(store);
  store.setItem(TURNS_KEY, JSON.stringify({ ...t, at: t.at.map(({ onDisk, ...r }) => (onDisk && r.id !== id ? { ...r, onDisk } : r)) }));
});

/** Records that this browser lost when it died (disk.ts). Nothing that is here already is changed. Those that weren't here. */
export async function putBack(store: Storage, kept: SentRecord[]): Promise<SentRecord[]> {
  const lost = () => { const here = new Set(sentRecords(store).map((r) => r.hash)); return kept.filter((r) => !here.has(r.hash)); };
  const missing = lost();
  if (missing.length) await change(store, (all) => [...all, ...lost()]);
  return missing;
}
/** By the operation itself. */
export const recordOf = (store: Storage, hash: Hex): SentRecord | undefined => sentRecords(store).find((r) => r.hash === hash);
/** Left, and nobody has said how it ended. */
export const unsettled = (store: Storage): SentRecord[] => sentRecords(store).filter(isOpen);
/** This very payment or send. Never by the reference, or the request, alone. */
export const findSent = (store: Storage, asked: Asked | AskedIn): SentRecord | undefined => match(sentRecords(store), asked);
/** A new payment needs a reference of its own: not an empty one, and none that another payment from here has. */
export function assertNewRef(store: Storage, ref: Hex): void {
  if (BigInt(ref) === 0n) throw new Failure("no_reference");
  if (withRef(sentRecords(store), ref)) throw new Failure("reference_used");
}
/**
 * Write it down, right before sending. `id`: the page's request. False: another tab already sent one for it, or with its reference,
 * and nothing is changed. It throws when it was taken back since this request took it up. Every request takes it up first (`takeUp`), so when
 * nothing says that this one did, this browser's data was cleared since, and a "no" can have been said that nobody here knows of.
 * `shown`: the one like it that the member was told of when they approved this one, or null for none. False too when there is another by now, from
 * another window: they haven't been told of that one.
 */
export async function writeDown(store: Storage, action: MoneyAction | CollectAction, sent: Sent, id: string | null, name?: string, shown?: Hex | null): Promise<boolean> {
  const tradeRef = action.kind === "pay" ? action.tradeRef : undefined;
  const recipient = action.kind === "collect" ? action.from : action.recipient;
  const auth = action.kind === "collect" ? action.nonce : undefined;
  const amount = String(action.amount);
  let mine = false;
  let takenBack = false;
  await change(store, (all) => {
    const t = turns(store);
    const mineNow = t.at.find((r) => r.id === id);
    takenBack = id !== null && (!mineNow || isOver(backOf(t, mineNow.what), mineNow));
    if (takenBack) return all;
    const like: Like = { sender: sent.sender, recipient, amount, into: auth !== undefined };
    mine = !(tradeRef && withRef(all, tradeRef)) && !(id && match(all, auth ? { id, address: sent.sender } : { id, address: sent.sender, recipient, amount, tradeRef }))
      && (shown === undefined || (newestLike(all, like)?.hash ?? null) === shown);
    // One like it that was in doubt was on screen when the member approved this one: they have dealt with it.
    return mine ? [...all.map((r) => (isLike(r, like) ? settled(r) : r)),
      { ...sent, id, ref: tradeRef?.toLowerCase() ?? null, recipient, amount, txHash: null, at: Date.now(), ...(name ? { name } : {}), ...(auth ? { auth } : {}) }] : all;
  });
  if (takenBack) throw new Failure("withdrawn");
  return mine;
}
/** The same money again: the same wallet, address and amount, the same way. */
interface Like { sender: Address; recipient: Address; amount: string; /** Coming in: `recipient` is where it comes from. */ into: boolean }
const isLike = (r: SentRecord, l: Like) => Boolean(r.auth) === l.into && r.amount === l.amount && isAddressEqual(r.sender, l.sender) && isAddressEqual(r.recipient, l.recipient);
const settled = ({ doubt: _, ...r }: SentRecord): SentRecord => r;
/** These left, and when the wallet was opened next nobody had said how they ended. */
export const noteDoubt = (store: Storage, hashes: Hex[]): Promise<void> =>
  change(store, (all) => all.map((r) => (hashes.includes(r.hash) ? { ...r, doubt: true as const } : r)));
/** The member asked what became of this very one, and was told that it went. */
export const noteTold = (store: Storage, hash: Hex): Promise<void> => change(store, (all) => all.map((r) => (r.hash === hash ? settled(r) : r)));
/**
 * For so long the same money to the same address can still be a mistake: an answer that got lost, and a second try. Three days, because a second try
 * can wait for the next day at the desk, or for the Monday after a Friday. A bill that comes every week stays quiet, paid three days early or late too.
 */
export const RECENT_MS = 3 * 24 * 60 * 60 * 1000;
const newestLike = (all: SentRecord[], like: Like): SentRecord | undefined => all.filter((r) => !r.ended && isLike(r, like) && (r.doubt || (r.at ?? 0) > Date.now() - RECENT_MS)).at(-1);
/**
 * The newest one like this that the member is told of before they approve another: it went, or may have.
 *   - One of the last three days, whatever this browser knows of it. The node's page can have lost the answer, be open at another address or in
 *     another tab, or be closed, and then nobody but this window can tell them.
 *   - An older one that was in doubt, until they have dealt with it. Being shown it once, on the way to something else, isn't dealing with it.
 *     Approving another one with this on screen is, and so is asking after it.
 */
export const doubled = (store: Storage, like: Like): SentRecord | undefined => newestLike(sentRecords(store), like);

/**
 * What this browser itself remembers of a recipient, whatever the node says. `moved`: the newest payment or send that left under this name went to
 * another address. `known`: this one has had money from here before, under the name `as`, if it had one. `new`: neither. What moved nothing doesn't count.
 */
export type Recalled = { is: "moved"; before: Address } | { is: "known"; as: string | null } | { is: "new" };
export function recall(store: Storage, recipient: Address, name?: string): Recalled {
  const left = sentRecords(store).filter((r) => !r.ended && !r.auth);
  const last = name && left.filter((r) => r.name && sameName(r.name, name)).at(-1);
  if (last && !isAddressEqual(last.recipient, recipient)) return { is: "moved", before: getAddress(last.recipient) };
  const here = left.filter((r) => r.txHash && isAddressEqual(r.recipient, recipient));
  return here.length ? { is: "known", as: here.filter((r) => r.name).at(-1)?.name ?? null } : { is: "new" };
}

/** The newest from this wallet that the network confirmed. */
export const lastSent = (store: Storage, wallet: Address): SentRecord | undefined => sentRecords(store).filter((r) => r.txHash && !r.auth && isAddressEqual(r.sender, wallet)).at(-1);
/** How it ended: in this transaction, or in nothing. Null: it was turned away and never left, so it is forgotten. Only this very operation's record is touched. */
export const noteEnd = (store: Storage, hash: Hex, end: Hex | Ended | null): Promise<void> =>
  change(store, (all) => (end ? all.map((r) => (r.hash === hash ? { ...r, ...(isEnded(end) ? { ended: end } : { txHash: end }) } : r)) : all.filter((r) => r.hash !== hash)));

/** Money that came in by USDC's own word, though the record didn't say by which transaction. The member knows now, and isn't told each time. */
export const noteArrived = (store: Storage, hash: Hex): Promise<void> => change(store, (all) => all.map((r) => (r.hash === hash ? { ...r, arrived: true } : r)));

/** After "sending", only an answer that settles it means no money moved. Anything else is "we don't know". */
export function afterSending(err: unknown): Failure {
  const f = asFailure(err);
  return isEnded(f.code) || wasTurnedAway(f) ? f : new Failure("unsure", { cause: err });
}
