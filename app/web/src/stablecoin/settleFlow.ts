// The settlement send path, from "Send USDC" to a recorded settle hash, as a
// runner over injected calls.
//
// Pure of React and wagmi so the money rules test without a renderer or a
// wallet (same pattern as submitGuard.ts / walletChain.ts): useSettle.ts
// passes in the wallet writes, the public-client reads and the Pending-store
// write, and renders the progress this reports.
//
// THE RULES, in the order they run. Every one before `approve` runs before any
// wallet prompt, so a send that cannot succeed never asks the member to sign.
//
//   0. One run at a time. `run` claims the runner synchronously, before its
//      first await, so a double click or a second Enter while a run is in
//      flight returns `busy` and starts no second chain switch, approve or
//      settle. (The form's button also goes inert, but a click can land in the
//      same tick, before React re-renders.)
//   0c. Sanctions (spec §8.5): the recipient and the member's own wallet, checked
//      by this node's API against its copy of OFAC's list. The one rule that
//      fails CLOSED: only a "clear" answer goes on, so a list that is missing or
//      over 7 days old, or an API that does not answer, is refused.
//   0d. An earlier try for the same payment that may have gone, by MetaMask
//      (unclearTries.ts): while it can't be ruled out the wallet isn't asked, and
//      when it is in the member's list they are told so. And the same bill by
//      another wallet (twoWallets.ts), whether it may have gone or did. Read afresh here, and again just before the payment itself,
//      since an approval can take minutes.
//   0e. BitCorn's fee, read live: the rate that the page's figures were worked out with.
//      The amount sent is the total, and the contract takes its fee out of that, so with a higher
//      rate they would get less than the member typed. Another rate stops the run, and the page shows
//      the new figures first. One that can't be read stops it too: this is no hiccup to go on
//      over, because nobody would see what they get. Read again just before the payment itself, like 0d. What
//      is left is the time the wallet is open: the contract takes no "at most this fee".
//   1. Funds, read live on the settlement chain: USDC at least the amount (BitCorn's fee is in it). A
//      read that fails lets the send through (fail open): an RPC hiccup must
//      never block a funded member, and the wallet and the chain still refuse
//      an unfunded send.
//   1a. A wallet without ETH, or with less than a payment costs (`ethPays`), can
//      still pay, if it is one that takes its own fee in USDC (MetaMask). It charges that fee for each confirmation,
//      out of what is left after the payment. So such a send needs: the fee
//      shown on the page first; USDC for the amount plus
//      WALLET_FEE_RESERVE_UNITS (counted in rule 1, so that "the most they can get"
//      leaves room for it; here an unreadable balance refuses); and the
//      one request of rule 2b, whatever the allowance. It never takes the
//      two-step flow (3 to 5): a wallet that can't make the one request, or
//      refuses it, ends the run.
//   1b. The contract's limits: the most for one payment, and what is left of
//      its rolling 24-hour total. Fail open too; rules 2b and 4 still simulate.
//   2. The wallet's network (walletChain.ts ensureWalletOnChain): the first
//      wallet prompt, if the wallet is elsewhere.
//   2b. One request for both, when an approve is needed and the wallet can make
//      approve and settle all-or-nothing (settleBatch.ts). Both calls are
//      simulated first; a revert there is refused, as in rule 4. A wallet that
//      must upgrade the account first says so in the page, and the member
//      chooses. The two-step flow (3 to 5) runs only when the wallet cannot do
//      it or refused the request itself; once the request may have been sent,
//      no other write follows. The batch id is not a transaction: the payment
//      is recorded when the wallet reports the real hash.
//   3. Allowance; approve exactly the amount when short. The approve's receipt
//      must be a success: a reverted approve, or one the member cancelled from
//      the wallet (viem resolves with the cancelling tx's receipt), stops here.
//   4. The settle's gas estimate. A revert there means the settle would revert
//      on-chain (over a cap, paused, …), so it is not sent and not shown as
//      sent. One exception, kept from before: straight after an approve, an RPC
//      node that has not yet seen the approve also estimates a revert. That
//      race is recognised by re-reading the allowance after a short retry: still
//      short on that node means the node is behind, and the settle goes out at
//      the fixed gas floor as it always did. Short, but not what it was before the
//      approve: the member lowered it in the wallet, and it is refused. One lowered to
//      exactly what it was before looks like a node that is behind, and is sent: that
//      costs a cent at most, and refusing would stop good payments whenever a node lags.
//      Allowance in place and a revert still estimated means a real revert: refused. An estimate that fails for
//      any other reason (RPC down), or an allowance re-read that fails, also
//      uses the floor, as before (fail open, like the funds reads).
//   5. Settle. The hash is handed to `onSettleSent` (the Pending-store write)
//      before anything else, so a broadcast settlement is always recorded.
//   6. Once the wallet has been asked for the payment (2b or 5), only its own
//      refusal, or a check that stops before the wallet, proves that nothing
//      went (`isCertainlyNotSent`). Any other error ends as "may have been
//      sent". `onPaymentAsked` and `onPaymentEnd` keep the page's record of
//      tries (unclearTries.ts), however late the wallet answers.
//
// NOTHING WAITS FOREVER (walletPrompt.ts). Every await can be abandoned by
// `cancel()` (the form's "Stop waiting", and leaving the page), and each wallet
// prompt (switch, approve, settle) gives up after a time limit. Abandoning the settle prompt does not
// abandon the settle: the member may still confirm it in the wallet, so the
// wallet's late answer is still recorded through `onSettleSent`, and until the
// wallet answers, a new run is refused (rule 0b) rather than opening a second
// settle prompt beside the first.
//
//   0b. No new run while an abandoned settle prompt is still open, or a batch
//       the wallet accepted has no result yet. The state
//       is shared by every runner on the page (`sharedSettlePrompt`), so
//       closing and reopening the form does not forget it.

import type { Hex } from "viem";
import { isChainMismatchError, type EnsureChainResult } from "./walletChain";
import { isBatchRefusal, type BatchResult, type BatchSupport } from "./settleBatch";
import type { ScreenResponse } from "./client";
import type { ElsewhereHold } from "./twoWallets";
import type { Hold, TryEnd, Went } from "./unclearTries";
import { AMOUNT_TYPED, mostTheyCanGet } from "./amountTyped";
import { formatUsdcGrouped, inCents } from "./contract";
import { LIST_UNAVAILABLE, OWN_WALLET_LISTED, RECIPIENT_LISTED } from "./sanctionsCopy";
import {
  WALLET_TIMEOUT_MS,
  abandonedPromptMessage,
  isWalletWaitAbandoned,
  plainWalletError,
  waitForWallet,
  walletErrorKind,
} from "./walletPrompt";

/** settle() is bounded (two transferFroms + an event, ~80–100k gas). */
export const SETTLE_GAS_FLOOR = 250_000n;
/**
 * The gas a wallet's ETH has to be enough for. A wallet asks for the whole limit at the most it may cost, and not for what is used in the end: about
 * 60,000 for the approval and SETTLE_GAS_FLOOR for the payment. Twice that, because a wallet's own highest price is up to twice the network's price now,
 * and Base adds a little for writing to Ethereum. So with a little more ETH than MetaMask needs, the page may still show its fee in USDC, and never the
 * other way round: ETH that counts here is enough there. At the price of 2026-12-22 it is about 0.000009 ETH, a cent or two.
 */
export const GAS_TO_PAY_FOR = 2n * (60_000n + SETTLE_GAS_FLOOR);
/** Whether this much ETH pays for a payment at this price. null: something couldn't be read. None at all never does. */
export function ethPays(eth: bigint | null, gasPrice: bigint | null): boolean | null {
  if (eth === 0n) return false;
  return eth === null || gasPrice === null ? null : eth >= GAS_TO_PAY_FOR * gasPrice;
}
/** The USDC a wallet with no ETH must hold beyond the amount, for the wallet's own
 *  fee: about 0.10 USDC when measured (2026-12-22), with room for it to move. */
export const WALLET_FEE_RESERVE_UNITS = 250_000n;
/** Estimate attempts straight after an approve, and the wait between them. */
export const POST_APPROVE_ESTIMATE_ATTEMPTS = 3;
export const POST_APPROVE_ESTIMATE_DELAY_MS = 2_000;

/** How long the wallet has to say whether it can do both in one request. No
 *  prompt is open; a wallet that does not answer gets the two-step flow. */
export const BATCH_SUPPORT_TIMEOUT_MS = 5_000;

export type UpgradeChoice = "one_request" | "two_steps";

export type SettleProgress =
  /** Reading balances and the wallet's network. */
  | { kind: "checking" }
  /** The wallet's network-switch prompt is open. */
  | { kind: "switching" }
  /** The page explains the account upgrade and waits for the member's choice. */
  | { kind: "upgrade_notice"; twoStepsOffered: boolean }
  /** The one request for both. `sent`: confirmed in the wallet, no result yet. */
  | { kind: "paying"; sent: boolean }
  | { kind: "approving"; txHash?: Hex }
  | { kind: "settling"; txHash?: Hex };

/** How an awaited receipt ended. `cancelled`: the wallet replaced the tx with a cancel. */
export type ReceiptOutcome = { status: "success" | "reverted" | "cancelled" };

export interface SettleCalls {
  /** The node's sanctions check of the recipient and the member's own wallet. */
  screen: () => Promise<ScreenResponse>;
  /** An earlier try for this same payment, read afresh: it is in the member's
   *  list, or it may have gone and can't be ruled out yet. Null: neither.
   *  `last`: the wallet is asked for the payment right after this. */
  checkEarlier: (last: boolean) => Promise<Went | Hold | ElsewhereHold | null>;
  /** BitCorn's fee as the contract has it now, in basis points. */
  readFeeBps: () => Promise<number>;
  readUsdcBalance: () => Promise<bigint>;
  readEthBalance: () => Promise<bigint>;
  /** What the network asks for a unit of gas now, in wei. */
  readGasPrice: () => Promise<bigint>;
  /** The most the contract takes in one payment. */
  readPaymentLimit: () => Promise<bigint>;
  /** What is left of the contract's rolling 24-hour limit, for everyone. */
  readLeftToday: () => Promise<bigint>;
  /** Put the wallet on the settlement chain; call `onSwitching` just before
   *  the wallet's switch prompt opens (walletChain.ts ensureWalletOnChain). */
  ensureChain: (onSwitching: () => void) => Promise<EnsureChainResult>;
  readAllowance: () => Promise<bigint>;
  readBatchSupport: () => Promise<BatchSupport>;
  /** Whether approve and settle, simulated together, would revert. */
  batchWouldRevert: () => Promise<boolean>;
  /** The member's answer to the upgrade notice (progress `upgrade_notice`). */
  chooseUpgrade: () => Promise<UpgradeChoice>;
  /** Ask the wallet for both, all-or-nothing. Resolves with the batch id. */
  sendBatch: () => Promise<string>;
  /** The batch's result. Rejects when the wallet cannot say. */
  waitForBatch: (id: string) => Promise<BatchResult>;
  approve: (amountUnits: bigint) => Promise<Hex>;
  waitForReceipt: (hash: Hex) => Promise<ReceiptOutcome>;
  estimateSettleGas: () => Promise<bigint>;
  settle: (gas: bigint) => Promise<Hex>;
  /** Record the broadcast settle (the Pending store). Called once, first. */
  onSettleSent: (hash: Hex) => void;
  /** Just before the wallet is asked for the payment itself. `alone`: it can only send this itself (unclearTries.ts, sentNothing). */
  onPaymentAsked: (alone: boolean) => void;
  /** The wallet's answer to that request, however late. */
  onPaymentEnd: (end: TryEnd) => void;
  onProgress: (progress: SettleProgress) => void;
  sleep?: (ms: number) => Promise<void>;
  /** The time limit on each wallet prompt; WALLET_TIMEOUT_MS by default. */
  promptTimeoutMs?: number;
}

export interface SettleRequest {
  /** What leaves the wallet for the contract, BitCorn's fee in it. */
  amountUnits: bigint;
  /** The rate that amount and the page's figures were worked out with. */
  feeBps: number;
  /** The connected wallet's name, for the messages ("MetaMask"). */
  walletName: string;
  /** Whether that wallet can take its own fee in USDC (MetaMask). It can then give any payment to a relayer, so its transaction count proves nothing. */
  walletTakesFeeInUsdc: boolean;
  /** Whether the page showed that fee before this send. */
  walletFeeShown: boolean;
  /** The settlement chain's name, for the messages: "Base" by default. */
  chainLabel?: string;
}

/** `try_again`: only time puts it right, and the same check can be made anew. `see_fee`: BitCorn's fee is another one now. */
export type RefusalFix = "add_usdc" | "change_address" | "see_wallet_fee" | "see_fee" | "try_again";

export type SettleOutcome =
  | { kind: "submitted"; txHash: Hex }
  | { kind: "wrong_chain"; walletChainId: number; switchError?: unknown }
  /** Stopped on purpose, and no USDC was sent; `message` says why. `fix` is the
   *  way forward, when the page has one. `feeBps`: with `see_fee`, the rate now. */
  | { kind: "refused"; message: string; fix?: RefusalFix; feeBps?: number }
  /** The page stopped waiting (Cancel, or a wallet prompt's time limit);
   *  `message` says what that means for the member's money. `mayBeSent`: the
   *  payment may still go out, or already has. */
  | { kind: "abandoned"; message: string; mayBeSent: boolean }
  /** Not asked: an earlier try for the same payment may have gone. */
  | { kind: "held"; hold: Hold | ElsewhereHold }
  /** Another run is in flight: this one did nothing. */
  | { kind: "busy" };

const REVERT_ERROR_NAMES = new Set(["ContractFunctionRevertedError", "ExecutionRevertedError"]);

/** Whether an error, or any error in its `cause` chain, is viem's "the call reverts". */
export function isRevertError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 10 && current != null; depth++) {
    const name = (current as { name?: unknown }).name;
    if (typeof name === "string" && REVERT_ERROR_NAMES.has(name)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

const CONNECTION_ERROR_NAMES = new Set(["ConnectorNotConnectedError", "ConnectorAccountNotFoundError"]);

/** Whether an error from asking the wallet for the payment proves that this request sent nothing. */
function isCertainlyNotSent(err: unknown): boolean {
  return (
    walletErrorKind(err) === "rejected" ||
    isBatchRefusal(err) ||
    // wagmi's own checks, before the wallet is asked.
    isChainMismatchError(err) ||
    CONNECTION_ERROR_NAMES.has((err as { name?: string } | null)?.name ?? "")
  );
}

/** What an error from asking the wallet for the payment says about that request. */
function endOf(err: unknown): TryEnd {
  if (isCertainlyNotSent(err)) return "not_sent";
  return walletErrorKind(err) === "pending" ? "not_taken" : "unclear";
}

function maybeSent(err: unknown, walletName: string): SettleOutcome {
  const notTaken = endOf(err) === "not_taken";
  return {
    kind: "abandoned",
    message: notTaken
      ? `${plainWalletError(err, walletName)} If it is this payment and you approve it, it will be ` +
        `sent. It can take a few minutes to show in your payments. Check there before you send again.`
      : `${walletName} reported a problem, and the payment may or may not have been sent. ` +
        `Check ${walletName} too.`,
    // The wallet didn't take this request; an earlier one has its own entry.
    mayBeSent: !notTaken,
  };
}

export type Refusal = Extract<SettleOutcome, { kind: "refused" }>;

/** Rule 0c: only "clear" goes on. */
function screenRefusal(screened: ScreenResponse | null): Refusal | null {
  if (screened?.result === "clear") return null;
  if (screened?.result !== "listed") return { kind: "refused", message: LIST_UNAVAILABLE, fix: "try_again" };
  return screened.listed === "own_wallet"
    ? { kind: "refused", message: OWN_WALLET_LISTED }
    : { kind: "refused", message: RECIPIENT_LISTED, fix: "change_address" };
}

/** Rule 0e. null: it couldn't be read. */
function feeRefusal(now: number | null, shown: number): Refusal | null {
  if (now === shown) return null;
  return now === null
    ? { kind: "refused", message: "We can't read BitCorn's fee right now. No USDC was sent. Try again in a minute.", fix: "try_again" }
    : { kind: "refused", message: "BitCorn's fee changed. No USDC was sent. Look at the new figures before you send.", fix: "see_fee", feeBps: now };
}

const withFee = (amountUnits: bigint): string => `With BitCorn's fee this comes to ${formatUsdcGrouped(amountUnits)} USDC`;

/** Rule 1. null: not read, so not refused. */
function fundsRefusal(usdc: bigint | null, amountUnits: bigint): Refusal | null {
  if (usdc === null || usdc >= amountUnits) return null;
  return {
    kind: "refused",
    message: `${withFee(amountUnits)}, and you have ${inCents(usdc)} USDC. Nothing was sent.`,
    fix: "add_usdc",
  };
}
/** The same for MetaMask, whose own fee may come out of the same money (`reserve`), with what would go. */
function fundsRefusalWithMost(usdc: bigint | null, { amountUnits, feeBps, walletName }: SettleRequest, reserve: bigint): Refusal | null {
  const short = fundsRefusal(usdc === null ? null : usdc - reserve, amountUnits);
  if (short === null || usdc === null) return null;
  const left = usdc > reserve ? usdc - reserve : 0n;
  const most = AMOUNT_TYPED === "what_they_get" ? mostTheyCanGet(left, feeBps) : left;
  return {
    ...short,
    message:
      `${withFee(amountUnits)}, and you have ${inCents(usdc)} USDC. ` +
      (reserve > 0n ? `${walletName} takes its own fee in USDC too, so keep ${formatUsdcGrouped(reserve)} spare for it. ` : "") +
      `Nothing was sent. ` +
      (most > 0n ? `The most ${AMOUNT_TYPED === "what_they_get" ? "they can get" : "you can send"} is ${formatUsdcGrouped(most)} USDC.` : `You need to add some first.`),
  };
}

/** Rule 1b, both halves. */
function paymentLimitRefusal(limit: bigint | null, amountUnits: bigint): Refusal | null {
  if (limit === null || amountUnits <= limit) return null;
  return {
    kind: "refused",
    message: `${withFee(amountUnits)}, and the most for one payment is ${formatUsdcGrouped(limit)} USDC. Nothing was sent.`,
  };
}
function leftTodayRefusal(left: bigint | null, amountUnits: bigint): Refusal | null {
  if (left === null || amountUnits <= left) return null;
  return {
    kind: "refused",
    message:
      `${withFee(amountUnits)}. All BitCorn payments share a limit for each 24 hours, and ` +
      `${inCents(left)} USDC of it is left right now. Send less, or try again ` +
      `later. Nothing was sent.`,
    fix: "try_again",
  };
}

/**
 * Rules 0c, 1 and 1b for the BitCorn wallet, before its window is opened: null
 * when nothing stands in the way. It has no rule 1a (BitCorn pays the network fee)
 * and none after 1b: its own window does the rest.
 */
export async function checkForBitcornWallet(
  amountUnits: bigint,
  calls: Pick<SettleCalls, "screen" | "readUsdcBalance" | "readPaymentLimit" | "readLeftToday">,
): Promise<Refusal | null> {
  const [screened, usdc, limit, left] = await Promise.all([
    calls.screen().catch(() => null),
    readOrNull(calls.readUsdcBalance),
    readOrNull(calls.readPaymentLimit),
    readOrNull(calls.readLeftToday),
  ]);
  return screenRefusal(screened) ?? fundsRefusal(usdc, amountUnits)
    ?? paymentLimitRefusal(limit, amountUnits) ?? leftTodayRefusal(left, amountUnits);
}

async function readOrNull<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}

/** Whether a settle prompt the page stopped waiting on is still open in the wallet. */
export interface SettlePromptState {
  open: boolean;
  /** The wallet accepted a batch whose result is not known: it may have paid. */
  sent?: boolean;
}

/** One per page: every runner sees the same open settle prompt. */
export const sharedSettlePrompt: SettlePromptState = { open: false };

export function createSettleRunner(settlePrompt: SettlePromptState = sharedSettlePrompt) {
  let inFlight = false;
  let controller: AbortController | null = null;

  async function run(req: SettleRequest, calls: SettleCalls): Promise<SettleOutcome> {
    if (inFlight) return { kind: "busy" };
    if (settlePrompt.open) {
      return {
        kind: "refused",
        message: settlePrompt.sent
          ? `You approved your last payment in ${req.walletName}, and its result isn't in yet. ` +
            `Look for it in your payments before you send again. If it's still missing after a few ` +
            `minutes, check ${req.walletName}, then reload this page.`
          : `${req.walletName} hasn't answered about your last payment yet. If it still asks you, approve or ` +
            `reject it there first. If you have approved it, it may have gone: look for it in your payments.`,
      };
    }
    inFlight = true;
    controller = new AbortController();
    try {
      return await runOnce(req, calls, controller.signal, settlePrompt);
    } catch (err) {
      if (err instanceof StageAbandoned) {
        return {
          kind: "abandoned",
          message: abandonedMessage(err.reason, err.during, req.walletName),
          mayBeSent: err.during === "settle" || err.during === "batch_result",
        };
      }
      throw err;
    } finally {
      inFlight = false;
      controller = null;
    }
  }

  /** Stop waiting on the run in flight (the form's Cancel). */
  function cancel(): void {
    controller?.abort();
  }

  return { run, cancel, isBusy: () => inFlight };
}

type WaitStage = "check" | "switch" | "approve" | "approve_receipt" | "estimate" | "settle" | "batch_result";

/** WalletWaitAbandoned, with the stage the run was waiting on. */
class StageAbandoned extends Error {
  constructor(
    readonly reason: "timeout" | "cancelled",
    readonly during: WaitStage,
  ) {
    super(reason);
    this.name = "WalletWaitAbandoned";
  }
}

function abandonedMessage(reason: "timeout" | "cancelled", during: WaitStage, walletName: string): string {
  if (during === "settle") {
    return (
      `${reason === "cancelled" ? "This page stopped waiting." : `${walletName} didn't answer, so this page stopped waiting.`} ` +
      `If you have approved the payment in ${walletName}, or still do, it goes.`
    );
  }
  if (during === "batch_result") return batchUnresolvedMessage(walletName);
  if (during === "approve_receipt") {
    return "Stopped waiting for the approval to confirm. No USDC was sent.";
  }
  if (during === "switch" || during === "approve") {
    return `${abandonedPromptMessage(reason, walletName)} No USDC was sent.`;
  }
  return "Stopped. No USDC was sent.";
}

function batchUnresolvedMessage(walletName: string): string {
  return (
    `You approved the payment in ${walletName}, but its result isn't in yet. It will show in ` +
    `your payments once it goes through.`
  );
}

const WOULD_FAIL_MESSAGE =
  "This payment would fail, so it was not sent. The amount may be over the limit for one payment " +
  "or for today.";

/** The way on for whoever can't have the fee taken in USDC: with ETH, the same account pays in one or two ordinary confirmations. */
const addEth = (chainLabel = "Base"): string => `Or add a little ETH on ${chainLabel} to this account, and try again.`;

const ALLOWED_LESS_MESSAGE =
  "You allowed less than this payment needs. Nothing was sent. Start again and leave the amount as it is.";

function cannotPayWithoutEthMessage(walletName: string, declined: boolean, chainLabel?: string): string {
  if (declined) {
    return (
      `${walletName} didn't take this as one confirmation, and it has to be one so the network fee ` +
      `can come out of your USDC. If ${walletName} asked to upgrade your account, this payment ` +
      `needs that. Nothing was sent. ${addEth(chainLabel)}`
    );
  }
  return (
    `This payment has to be one confirmation with the network fee taken in USDC, and ${walletName} ` +
    `can't do that for this account. An account kept on a hardware wallet can't either. ` +
    `Nothing was sent. ${addEth(chainLabel).replace("Or add", "Add")}`
  );
}

async function runOnce(
  req: SettleRequest,
  calls: SettleCalls,
  signal: AbortSignal,
  settlePrompt: SettlePromptState,
): Promise<SettleOutcome> {
  const { amountUnits, walletName } = req;
  const sleep = calls.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const promptTimeoutMs = calls.promptTimeoutMs ?? WALLET_TIMEOUT_MS;
  /** Await `p`, abandonable by Cancel; a wallet prompt also has a time limit. */
  async function wait<T>(
    p: Promise<T>,
    during: WaitStage,
    isPrompt: boolean,
    timeoutMs = isPrompt ? promptTimeoutMs : undefined,
  ): Promise<T> {
    try {
      return await waitForWallet(p, { signal, timeoutMs });
    } catch (err) {
      if (isWalletWaitAbandoned(err)) throw new StageAbandoned(err.reason, during);
      throw err;
    }
  }
  calls.onProgress({ kind: "checking" });

  // 0c. Sanctions, before anything else.
  const screened = await wait(calls.screen().catch(() => null), "check", false);
  const listed = screenRefusal(screened);
  if (listed) return listed;

  /** Rule 0d. */
  async function stopForEarlier(last: boolean, note = ""): Promise<SettleOutcome | null> {
    const earlier = await wait(calls.checkEarlier(last), "check", false);
    if (earlier === null) return null;
    if (earlier.kind !== "went") return { kind: "held", hold: earlier };
    return {
      kind: "refused",
      message:
        (earlier.otherUnits
          ? `Your earlier try to send ${formatUsdcGrouped(BigInt(earlier.otherUnits))} USDC to the same address went ` +
            `through, so this one wasn't sent. With BitCorn's fee, that can be this same bill. If this is another ` +
            `payment, send it again.`
          : earlier.otherNote
          ? "Your earlier try for the same amount to the same address went through, so this one wasn't " +
            "sent. If this is another payment, send it again."
          : "Your earlier try for this payment went through, so it wasn't sent again. If it isn't in your " +
            "payments yet, it will be in a few seconds.") + note,
    };
  }
  const stopped = await stopForEarlier(false);
  if (stopped) return stopped;
  calls.onProgress({ kind: "checking" });

  /** Rule 0e. */
  async function stopForFee(note = ""): Promise<SettleOutcome | null> {
    const changed = feeRefusal(await wait(readOrNull(calls.readFeeBps), "check", false), req.feeBps);
    return changed && { ...changed, message: changed.message + note };
  }
  const otherFee = await stopForFee();
  if (otherFee) return otherFee;

  // 1. Funds, before any wallet prompt. With no ETH, or too little of it (1a), the wallet's own fee comes out of the USDC too.
  const [usdc, eth, gasPrice] = await wait(
    Promise.all([readOrNull(calls.readUsdcBalance), readOrNull(calls.readEthBalance), readOrNull(calls.readGasPrice)]),
    "check",
    false,
  );
  const noEth = ethPays(eth, gasPrice) === false;
  const short = fundsRefusalWithMost(usdc, req, noEth && req.walletTakesFeeInUsdc ? WALLET_FEE_RESERVE_UNITS : 0n);
  if (short) return short;

  // 1a.
  if (noEth) {
    if (!req.walletTakesFeeInUsdc) {
      return {
        kind: "refused",
        message:
          `This wallet needs the network fee taken in USDC, and this page can only do that with ` +
          `MetaMask, not ${walletName}. Nothing was sent. ${addEth(req.chainLabel).replace("Or add", "Add")}`,
      };
    }
    if (usdc === null) {
      return {
        kind: "refused",
        message: "We couldn't read your USDC balance. Try again in a minute. Nothing was sent.",
      };
    }
    if (!req.walletFeeShown) {
      return {
        kind: "refused",
        message:
          `${walletName} will add its own fee to this payment, in USDC. Check the numbers again, ` +
          `then send. Nothing was sent.`,
        fix: "see_wallet_fee",
      };
    }
  }

  // 1b. The contract's own limits.
  const paymentLimit = await wait(readOrNull(calls.readPaymentLimit), "check", false);
  const overPayment = paymentLimitRefusal(paymentLimit, amountUnits);
  if (overPayment) return overPayment;
  const leftToday = await wait(readOrNull(calls.readLeftToday), "check", false);
  const overDay = leftTodayRefusal(leftToday, amountUnits);
  if (overDay) return overDay;

  // 2. Network.
  const chain = await wait(
    calls.ensureChain(() => calls.onProgress({ kind: "switching" })),
    "switch",
    true,
  );
  if (chain.kind === "wrong_chain") {
    return { kind: "wrong_chain", walletChainId: chain.walletChainId, switchError: chain.switchError };
  }
  if (chain.kind === "unknown" && chain.switchError !== undefined) throw chain.switchError;

  /** Rule 2b. "two_steps" only when the wallet has certainly sent nothing. A
   *  wallet with no ETH ends in a refusal instead (rule 1a, at the call). */
  let walletDeclined = false;
  async function payInOneRequest(): Promise<SettleOutcome | "two_steps"> {
    let support: BatchSupport;
    try {
      support = await wait(calls.readBatchSupport(), "check", false, BATCH_SUPPORT_TIMEOUT_MS);
    } catch (err) {
      if (err instanceof StageAbandoned && err.reason === "cancelled") throw err;
      support = "unsupported";
    }
    if (support === "unsupported") return "two_steps";

    // A simulation that cannot run lets the send through, like the other reads.
    const wouldRevert = await wait(calls.batchWouldRevert().catch(() => false), "estimate", false);
    if (wouldRevert) return { kind: "refused", message: WOULD_FAIL_MESSAGE };

    if (support === "ready") {
      calls.onProgress({ kind: "upgrade_notice", twoStepsOffered: !noEth });
      if ((await wait(calls.chooseUpgrade(), "check", false)) === "two_steps") return "two_steps";
    }

    calls.onProgress({ kind: "checking" });
    const stopped = (await stopForFee()) ?? (await stopForEarlier(true));
    if (stopped) return stopped;
    calls.onProgress({ kind: "paying", sent: false });
    calls.onPaymentAsked(false);
    const request = calls.sendBatch();
    settlePrompt.open = true;
    // As for the settle below, this runs to its end even if the page stops
    // waiting: a late confirmation is still recorded, and no new run starts
    // until the result is known.
    const result = request.then(
      async (id) => {
        settlePrompt.sent = true;
        const r = await calls.waitForBatch(id);
        settlePrompt.open = settlePrompt.sent = false;
        if (r.status === "success" && r.txHash) calls.onSettleSent(r.txHash);
        calls.onPaymentEnd(r.status === "failed" ? "not_sent" : r.status === "success" && r.txHash ? "sent" : "unclear");
        return r;
      },
      (err) => {
        settlePrompt.open = false;
        calls.onPaymentEnd(endOf(err));
        throw err;
      },
    );
    result.catch(() => {});
    try {
      await wait(request, "settle", true);
    } catch (err) {
      if (isBatchRefusal(err)) {
        walletDeclined = true;
        return "two_steps";
      }
      if (err instanceof StageAbandoned || isCertainlyNotSent(err)) throw err;
      return maybeSent(err, req.walletName);
    }
    calls.onProgress({ kind: "paying", sent: true });
    let settled: BatchResult;
    try {
      settled = await wait(result, "batch_result", false);
    } catch (err) {
      if (err instanceof StageAbandoned) throw err;
      return { kind: "abandoned", message: batchUnresolvedMessage(req.walletName), mayBeSent: true };
    }
    if (settled.status === "unclear") return maybeSent(null, req.walletName);
    if (settled.status === "failed") {
      return { kind: "refused", message: "The payment didn't go through. No USDC was sent." };
    }
    if (!settled.txHash) {
      return { kind: "abandoned", message: "Payment sent. It will show in your payments soon.", mayBeSent: true };
    }
    return { kind: "submitted", txHash: settled.txHash };
  }

  // 3. Allowance and approve.
  let approvedNow = false;
  calls.onProgress({ kind: "checking" });
  if (noEth) {
    const paid = await payInOneRequest();
    return paid === "two_steps"
      ? { kind: "refused", message: cannotPayWithoutEthMessage(walletName, walletDeclined, req.chainLabel) }
      : paid;
  }
  const allowance = await wait(calls.readAllowance(), "check", false);
  if (allowance < amountUnits) {
    const paid = await payInOneRequest();
    if (paid !== "two_steps") return paid;
    calls.onProgress({ kind: "approving" });
    const approveHash = await wait(calls.approve(amountUnits), "approve", true);
    calls.onProgress({ kind: "approving", txHash: approveHash });
    const receipt = await wait(calls.waitForReceipt(approveHash), "approve_receipt", false);
    if (receipt.status === "cancelled") {
      return {
        kind: "refused",
        message: "The approval was cancelled in your wallet. No USDC was sent.",
      };
    }
    if (receipt.status !== "success") {
      return { kind: "refused", message: "The approval didn't go through. No USDC was sent." };
    }
    approvedNow = true;
  }

  // 4. Gas estimate: a revert here is a settle that would revert on-chain.
  let gas = SETTLE_GAS_FLOOR;
  let revertEstimated = false;
  let estimated = false;
  const attempts = approvedNow ? POST_APPROVE_ESTIMATE_ATTEMPTS : 1;
  for (let i = 0; i < attempts; i++) {
    try {
      const est = await wait(calls.estimateSettleGas(), "estimate", false);
      const buffered = (est * 125n) / 100n;
      if (buffered > gas) gas = buffered;
      revertEstimated = false;
      estimated = true;
      break;
    } catch (err) {
      if (err instanceof StageAbandoned) throw err;
      revertEstimated = isRevertError(err);
      if (!revertEstimated) break; // RPC trouble, not a revert: the floor covers it.
      if (i < attempts - 1) await wait(sleep(POST_APPROVE_ESTIMATE_DELAY_MS), "estimate", false);
    }
  }
  if (!estimated) {
    const allowedNow = approvedNow ? await wait(readOrNull(calls.readAllowance), "estimate", false) : null;
    if (allowedNow !== null && allowedNow < amountUnits && allowedNow !== allowance) {
      return { kind: "refused", message: ALLOWED_LESS_MESSAGE };
    }
    const nodeBehind = approvedNow && (allowedNow ?? 0n) < amountUnits;
    if (revertEstimated && !nodeBehind) {
      return {
        kind: "refused",
        message:
          WOULD_FAIL_MESSAGE +
          (approvedNow ? " Your approval stays in place for the next try." : ""),
      };
    }
  }

  // 5. Settle, and record it before anything else can go wrong.
  // The wallet's answer is recorded however it arrives: in time, or after the
  // page stopped waiting. Until it arrives, the prompt counts as open.
  const kept = approvedNow ? " Your approval stays in place for the next payment." : "";
  const stoppedLate = (await stopForFee(kept)) ?? (await stopForEarlier(true, kept));
  if (stoppedLate) return stoppedLate;
  calls.onProgress({ kind: "settling" });
  calls.onPaymentAsked(!req.walletTakesFeeInUsdc);
  const settleRequest = calls.settle(gas);
  settlePrompt.open = true;
  void settleRequest.then(
    (hash) => {
      settlePrompt.open = false;
      calls.onSettleSent(hash);
      calls.onPaymentEnd("sent");
    },
    (err) => {
      settlePrompt.open = false;
      calls.onPaymentEnd(endOf(err));
    },
  );
  let settleHash: Hex;
  try {
    settleHash = await wait(settleRequest, "settle", true);
  } catch (err) {
    if (err instanceof StageAbandoned || isCertainlyNotSent(err)) throw err;
    return maybeSent(err, req.walletName);
  }
  calls.onProgress({ kind: "settling", txHash: settleHash });
  return { kind: "submitted", txHash: settleHash };
}
