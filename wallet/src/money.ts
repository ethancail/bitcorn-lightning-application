// Paying and sending: the figures a member agrees to, and the steps between their tap and
// the network.
import { formatUnits, getAddress, isAddress, parseUnits, type Address, type Hex } from "viem";
import type { Client, Prepared } from "./account.ts";
import { ROUTER, routerAbi, USDC, usdcAbi } from "./config.ts";
import { asFailure, Failure, wasTurnedAway } from "./failure.ts";
import { canReceive, type Action } from "./policy.ts";
import type { Sent, WireOperation } from "./protocol.ts";

export type MoneyAction = Extract<Action, { kind: "pay" | "send" }>;
export interface Quote { fee: bigint; net: bigint }

/** Exact to the last digit: never rounded, so a small fee can't look free. */
export function formatUsdc(units: bigint): string {
  const [whole, part = ""] = formatUnits(units, 6).split(".");
  return `${whole.replace(/\B(?=(\d{3})+$)/g, ",")}.${part.padEnd(2, "0")}`;
}

/** What the screen says, worked out from the action read back from the operation itself. */
export function figures(action: MoneyAction, quote: Quote) {
  return {
    leaves: formatUsdc(action.amount), receives: formatUsdc(quote.net), fee: formatUsdc(quote.fee),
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
    throw new Failure("fee_unknown", { cause: err });
  }
}

export const readBalance = (client: Client, address: Address): Promise<bigint> =>
  client.readContract({ address: USDC, abi: usdcAbi, functionName: "balanceOf", args: [address] });

/** The reasons a payment can't work that we can name now, before anyone is asked to approve it. */
export async function assertPossible(client: Client, from: Address, action: MoneyAction): Promise<void> {
  if (!canReceive(action.recipient, from)) throw new Failure("cannot_receive");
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
  const text = typed.trim();
  if (!isAddress(text, { strict: false })) throw new Failure("not_an_address");
  // Capital letters in an address are a check against typing mistakes.
  if (typed.trim() !== typed.trim().toLowerCase() && !isAddress(text)) throw new Failure("address_typo");
  return getAddress(text);
}
export function parseAmount(typed: string): bigint {
  const text = typed.trim().replace(/^\$/, "");
  // Commas only where thousands go: "1,5" is not 15.
  if (!/^(\d+|\d{1,3}(,\d{3})+)(\.\d{1,6})?$/.test(text)) throw new Failure("not_an_amount");
  const units = parseUnits(text.replaceAll(",", ""), 6);
  if (units === 0n) throw new Failure("not_an_amount");
  return units;
}

// ── Payments already sent ──────────────────────────────────────────────────
// A node page that never heard back may ask again. The same payment reference is never sent twice from here.
// Every tab of this browser shares the list, so it is only ever changed by one of them at a time.
const SENT_KEY = "bitcorn-wallet-sent";
/** `txHash`: the network confirmed it, in this transaction. Until then nobody has said how it ended. */
export interface SentRecord extends Sent { ref: string; txHash: Hex | null }
const sentRecords = (store: Storage): SentRecord[] => {
  try { return JSON.parse(store.getItem(SENT_KEY) ?? "[]") as SentRecord[]; } catch { return []; }
};
const change = (store: Storage, how: (all: SentRecord[]) => SentRecord[]): Promise<void> =>
  navigator.locks.request(SENT_KEY, () => { store.setItem(SENT_KEY, JSON.stringify(how(sentRecords(store)).slice(-2000))); });

/** The same reference is the same payment, in whatever case it is written. */
export const findSent = (store: Storage, ref: string): SentRecord | undefined => sentRecords(store).find((r) => r.ref === ref.toLowerCase());
/** Take the reference, right before sending. False: another tab already has it, and nothing is changed. */
export async function claimRef(store: Storage, ref: string, sent: Sent): Promise<boolean> {
  let mine = false;
  await change(store, (all) => {
    mine = !all.some((r) => r.ref === ref.toLowerCase());
    return mine ? [...all, { ...sent, ref: ref.toLowerCase(), txHash: null }] : all;
  });
  return mine;
}
/** How it ended. No `txHash`: it moved nothing and can't any more, so the reference is free again. Only this very operation's record is touched. */
export const noteEnd = (store: Storage, hash: Hex, txHash: Hex | null): Promise<void> =>
  change(store, (all) => (txHash ? all.map((r) => (r.hash === hash ? { ...r, txHash } : r)) : all.filter((r) => r.hash !== hash)));

/** After "sending", only an answer that settles it means no money moved. Anything else is "we don't know". */
export function afterSending(err: unknown): Failure {
  const f = asFailure(err);
  return f.code === "reverted" || f.code === "never_ran" || wasTurnedAway(f) ? f : new Failure("unsure", { cause: err });
}
