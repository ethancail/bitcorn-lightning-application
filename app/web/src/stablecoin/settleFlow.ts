// The settlement send path, from "Send USDC" to a recorded settle hash, as a
// runner over injected calls.
//
// Pure of React and wagmi so the money rules test without a renderer or a
// wallet (same pattern as submitGuard.ts / walletChain.ts): SettlementForm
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
//   0d. An earlier try for the same payment that may have gone
//      (unclearTries.ts): while it could still be missing from the member's list
//      the wallet isn't asked, and when it is in the list the member is told so.
//      Read afresh here, and again just before the payment itself, since an
//      approval can take minutes.
//   1. Funds, read live on the settlement chain: USDC at least the amount, and
//      some ETH for gas. A read that fails lets the send through (fail open):
//      an RPC hiccup must never block a funded member, and the wallet and the
//      chain still refuse an unfunded send.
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
//      the fixed gas floor as it always did. Allowance in place and a revert
//      still estimated means a real revert: refused. An estimate that fails for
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
// `cancel()` (the form's Cancel, and leaving the page), and each wallet prompt
// (switch, approve, settle) gives up after a time limit. Abandoning the settle prompt does not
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
import type { Hold, TryEnd } from "./unclearTries";
import { formatUsdcExact } from "./contract";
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
  | { kind: "upgrade_notice" }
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
  checkEarlier: (last: boolean) => Promise<{ kind: "went"; otherNote?: boolean } | Hold | null>;
  readUsdcBalance: () => Promise<bigint>;
  readEthBalance: () => Promise<bigint>;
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
  /** Just before the wallet is asked for the payment itself. */
  onPaymentAsked: () => void;
  /** The wallet's answer to that request, however late. */
  onPaymentEnd: (end: TryEnd) => void;
  onProgress: (progress: SettleProgress) => void;
  sleep?: (ms: number) => Promise<void>;
  /** The time limit on each wallet prompt; WALLET_TIMEOUT_MS by default. */
  promptTimeoutMs?: number;
}

export interface SettleRequest {
  amountUnits: bigint;
  /** The settlement chain's name, for the messages ("Base"). */
  chainLabel: string;
  /** The connected wallet's name, for the messages ("MetaMask"). */
  walletName: string;
}

export type SettleOutcome =
  | { kind: "submitted"; txHash: Hex }
  | { kind: "wrong_chain"; walletChainId: number; switchError?: unknown }
  /** Stopped on purpose; `message` says why and what was (not) sent. `buy` is
   *  what the wallet is short of, when buying it is the way forward. */
  | { kind: "refused"; message: string; buy?: "USDC" | "ETH" }
  /** The page stopped waiting (Cancel, or a wallet prompt's time limit);
   *  `message` says what that means for the member's money. `mayBeSent`: the
   *  payment may still go out, or already has. */
  | { kind: "abandoned"; message: string; mayBeSent: boolean }
  /** Not asked: an earlier try for the same payment may have gone. */
  | { kind: "held"; hold: Hold }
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
      ? `${plainWalletError(err, walletName)} If it is this settlement and you confirm it, it will ` +
        `be sent. ${LOOK_FIRST}`
      : `${walletName} reported a problem, and the settlement may or may not have been sent. ` +
        `Look in ${walletName}. ${LOOK_FIRST}`,
    // The wallet didn't take this request; an earlier one has its own entry.
    mayBeSent: !notTaken,
  };
}

async function readOrNull(read: () => Promise<bigint>): Promise<bigint | null> {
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
          ? `You confirmed your last settlement in ${req.walletName}, and its result isn't in yet. ` +
            `${LOOK_FIRST} If it's still missing then, check ${req.walletName}, then reload this page.`
          : `Your last settlement is still waiting in ${req.walletName}. Confirm or reject it ` +
            `there first. If you confirm it, it can take a few minutes to show in your history below.`,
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

const LOOK_FIRST =
  "It can take a few minutes to show in your history below. Check there before you send again.";

function abandonedMessage(reason: "timeout" | "cancelled", during: WaitStage, walletName: string): string {
  if (during === "settle") {
    return reason === "cancelled"
      ? `Stopped waiting for ${walletName}. If you confirm the settlement there, it will still be ` +
          `sent. ${LOOK_FIRST}`
      : `${walletName} didn't answer. If you confirm the settlement there, it will still be sent. ` +
          LOOK_FIRST;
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
    `You confirmed the settlement in ${walletName}, but its result isn't in yet. ${LOOK_FIRST}`
  );
}

const WOULD_FAIL_MESSAGE =
  "This settlement would fail on-chain, so it was not sent. The amount may be over " +
  "the per-settlement or daily limit, or settlements may be paused.";

async function runOnce(
  req: SettleRequest,
  calls: SettleCalls,
  signal: AbortSignal,
  settlePrompt: SettlePromptState,
): Promise<SettleOutcome> {
  const { amountUnits, chainLabel } = req;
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
  if (screened?.result !== "clear") {
    const message =
      screened?.result !== "listed"
        ? LIST_UNAVAILABLE
        : screened.listed === "own_wallet"
        ? OWN_WALLET_LISTED
        : RECIPIENT_LISTED;
    return { kind: "refused", message };
  }

  /** Rule 0d. */
  async function stopForEarlier(last: boolean, note = ""): Promise<SettleOutcome | null> {
    const earlier = await wait(calls.checkEarlier(last), "check", false);
    if (earlier === null) return null;
    if (earlier.kind !== "went") return { kind: "held", hold: earlier };
    return {
      kind: "refused",
      message:
        (earlier.otherNote
          ? "Your earlier try for the same amount to the same address went through, so this one wasn't " +
            "sent. If this is another payment, press Send again."
          : "Your earlier try for this payment went through, so it wasn't sent again. If it isn't in your " +
            "history below yet, it will be in a few seconds.") + note,
    };
  }
  const stopped = await stopForEarlier(false);
  if (stopped) return stopped;
  calls.onProgress({ kind: "checking" });

  // 1. Funds, before any wallet prompt.
  const usdc = await wait(readOrNull(calls.readUsdcBalance), "check", false);
  if (usdc !== null && usdc < amountUnits) {
    return {
      kind: "refused",
      message:
        `Your wallet holds ${formatUsdcExact(usdc)} USDC on ${chainLabel}, less than the ` +
        `${formatUsdcExact(amountUnits)} USDC you're sending. Nothing was sent.`,
      buy: "USDC",
    };
  }
  const eth = await wait(readOrNull(calls.readEthBalance), "check", false);
  if (eth !== null && eth === 0n) {
    return {
      kind: "refused",
      message:
        `Your wallet has no ETH on ${chainLabel} to pay the network fee. Add a little ETH on ` +
        `${chainLabel}, then try again. Nothing was sent.`,
      buy: "ETH",
    };
  }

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

  /** Rule 2b. "two_steps" only when the wallet has certainly sent nothing. */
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
      calls.onProgress({ kind: "upgrade_notice" });
      if ((await wait(calls.chooseUpgrade(), "check", false)) === "two_steps") return "two_steps";
    }

    calls.onProgress({ kind: "checking" });
    const stopped = await stopForEarlier(true);
    if (stopped) return stopped;
    calls.onProgress({ kind: "paying", sent: false });
    calls.onPaymentAsked();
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
        calls.onPaymentEnd(r.status === "failed" ? "not_sent" : r.txHash ? "sent" : "unclear");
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
      if (isBatchRefusal(err)) return "two_steps";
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
    if (settled.status === "failed") {
      return { kind: "refused", message: "The settlement didn't go through. No USDC was sent." };
    }
    if (!settled.txHash) {
      return {
        kind: "abandoned",
        message: "Settlement sent. It can take a few minutes to show in your history below.",
        mayBeSent: true,
      };
    }
    return { kind: "submitted", txHash: settled.txHash };
  }

  // 3. Allowance and approve.
  let approvedNow = false;
  calls.onProgress({ kind: "checking" });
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
      return { kind: "refused", message: "The approval failed on-chain. No USDC was sent." };
    }
    approvedNow = true;
  }

  // 4. Gas estimate: a revert here is a settle that would revert on-chain.
  let gas = SETTLE_GAS_FLOOR;
  let revertEstimated = false;
  const attempts = approvedNow ? POST_APPROVE_ESTIMATE_ATTEMPTS : 1;
  for (let i = 0; i < attempts; i++) {
    try {
      const est = await wait(calls.estimateSettleGas(), "estimate", false);
      const buffered = (est * 125n) / 100n;
      if (buffered > gas) gas = buffered;
      revertEstimated = false;
      break;
    } catch (err) {
      if (err instanceof StageAbandoned) throw err;
      revertEstimated = isRevertError(err);
      if (!revertEstimated) break; // RPC trouble, not a revert: the floor covers it.
      if (i < attempts - 1) await wait(sleep(POST_APPROVE_ESTIMATE_DELAY_MS), "estimate", false);
    }
  }
  if (revertEstimated) {
    const nodeBehind =
      approvedNow &&
      ((await wait(readOrNull(calls.readAllowance), "estimate", false)) ?? 0n) < amountUnits;
    if (!nodeBehind) {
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
  const stoppedLate = await stopForEarlier(
    true,
    approvedNow ? " Your approval stays in place for the next payment." : "",
  );
  if (stoppedLate) return stoppedLate;
  calls.onProgress({ kind: "settling" });
  calls.onPaymentAsked();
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
