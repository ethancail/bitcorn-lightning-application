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
//   1. Funds, read live on the settlement chain: USDC at least the amount, and
//      some ETH for gas. A read that fails lets the send through (fail open):
//      an RPC hiccup must never block a funded member, and the wallet and the
//      chain still refuse an unfunded send.
//   2. The wallet's network (walletChain.ts ensureWalletOnChain): the first
//      wallet prompt, if the wallet is elsewhere.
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
//
// NOTHING WAITS FOREVER (walletPrompt.ts). Every await can be abandoned by
// `cancel()` (the form's Cancel), and each wallet prompt (switch, approve,
// settle) gives up after a time limit. Abandoning the settle prompt does not
// abandon the settle: the member may still confirm it in the wallet, so the
// wallet's late answer is still recorded through `onSettleSent`, and until the
// wallet answers, a new run is refused (rule 0b) rather than opening a second
// settle prompt beside the first.
//
//   0b. No new run while an abandoned settle prompt is still open. The state
//       is shared by every runner on the page (`sharedSettlePrompt`), so
//       closing and reopening the form does not forget it.

import type { Hex } from "viem";
import type { EnsureChainResult } from "./walletChain";
import type { ScreenResponse } from "./client";
import { formatUsdcExact } from "./contract";
import { LIST_UNAVAILABLE, OWN_WALLET_LISTED, RECIPIENT_LISTED } from "./sanctionsCopy";
import {
  WALLET_TIMEOUT_MS,
  abandonedPromptMessage,
  isWalletWaitAbandoned,
  waitForWallet,
} from "./walletPrompt";

/** settle() is bounded (two transferFroms + an event, ~80–100k gas). */
export const SETTLE_GAS_FLOOR = 250_000n;
/** Estimate attempts straight after an approve, and the wait between them. */
export const POST_APPROVE_ESTIMATE_ATTEMPTS = 3;
export const POST_APPROVE_ESTIMATE_DELAY_MS = 2_000;

export type SettleProgress =
  /** Reading balances and the wallet's network. */
  | { kind: "checking" }
  /** The wallet's network-switch prompt is open. */
  | { kind: "switching" }
  | { kind: "approving"; txHash?: Hex }
  | { kind: "settling"; txHash?: Hex };

/** How an awaited receipt ended. `cancelled`: the wallet replaced the tx with a cancel. */
export type ReceiptOutcome = { status: "success" | "reverted" | "cancelled" };

export interface SettleCalls {
  /** The node's sanctions check of the recipient and the member's own wallet. */
  screen: () => Promise<ScreenResponse>;
  readUsdcBalance: () => Promise<bigint>;
  readEthBalance: () => Promise<bigint>;
  /** Put the wallet on the settlement chain; call `onSwitching` just before
   *  the wallet's switch prompt opens (walletChain.ts ensureWalletOnChain). */
  ensureChain: (onSwitching: () => void) => Promise<EnsureChainResult>;
  readAllowance: () => Promise<bigint>;
  approve: (amountUnits: bigint) => Promise<Hex>;
  waitForReceipt: (hash: Hex) => Promise<ReceiptOutcome>;
  estimateSettleGas: () => Promise<bigint>;
  settle: (gas: bigint) => Promise<Hex>;
  /** Record the broadcast settle (the Pending store). Called once, first. */
  onSettleSent: (hash: Hex) => void;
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
  /** Stopped on purpose; `message` says why and what was (not) sent. */
  | { kind: "refused"; message: string }
  /** The page stopped waiting (Cancel, or a wallet prompt's time limit);
   *  `message` says what that means for the member's money. */
  | { kind: "abandoned"; message: string }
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
        message:
          `Your last settlement is still waiting in ${req.walletName}. Confirm or reject it ` +
          `there first. If you confirm it, it will show in your history below.`,
      };
    }
    inFlight = true;
    controller = new AbortController();
    try {
      return await runOnce(req, calls, controller.signal, settlePrompt);
    } catch (err) {
      if (err instanceof StageAbandoned) {
        return { kind: "abandoned", message: abandonedMessage(err.reason, err.during, req.walletName) };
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

type WaitStage = "check" | "switch" | "approve" | "approve_receipt" | "estimate" | "settle";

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
    return reason === "cancelled"
      ? `Stopped waiting for ${walletName}. If you confirm the settlement there, it will still be ` +
          `sent and will show in your history below. Don't send it again.`
      : `${walletName} didn't answer. If you confirm the settlement there, it will still be sent ` +
          `and will show in your history below. Don't send it again.`;
  }
  if (during === "approve_receipt") {
    return "Stopped waiting for the approval to confirm. No USDC was sent.";
  }
  if (during === "switch" || during === "approve") {
    return `${abandonedPromptMessage(reason, walletName)} No USDC was sent.`;
  }
  return "Stopped. No USDC was sent.";
}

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
  async function wait<T>(p: Promise<T>, during: WaitStage, isPrompt: boolean): Promise<T> {
    try {
      return await waitForWallet(p, { signal, timeoutMs: isPrompt ? promptTimeoutMs : undefined });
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

  // 1. Funds, before any wallet prompt.
  const usdc = await wait(readOrNull(calls.readUsdcBalance), "check", false);
  if (usdc !== null && usdc < amountUnits) {
    return {
      kind: "refused",
      message:
        `Your wallet holds ${formatUsdcExact(usdc)} USDC on ${chainLabel}, less than the ` +
        `${formatUsdcExact(amountUnits)} USDC you're sending. Nothing was sent.`,
    };
  }
  const eth = await wait(readOrNull(calls.readEthBalance), "check", false);
  if (eth !== null && eth === 0n) {
    return {
      kind: "refused",
      message:
        `Your wallet has no ETH on ${chainLabel} to pay the network fee. Add a little ETH on ` +
        `${chainLabel}, then try again. Nothing was sent.`,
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

  // 3. Allowance and approve.
  let approvedNow = false;
  calls.onProgress({ kind: "checking" });
  const allowance = await wait(calls.readAllowance(), "check", false);
  if (allowance < amountUnits) {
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
          "This settlement would fail on-chain, so it was not sent. The amount may be over " +
          "the per-settlement or daily limit, or settlements may be paused." +
          (approvedNow ? " Your approval stays in place for the next try." : ""),
      };
    }
  }

  // 5. Settle, and record it before anything else can go wrong.
  // The wallet's answer is recorded however it arrives: in time, or after the
  // page stopped waiting. Until it arrives, the prompt counts as open.
  calls.onProgress({ kind: "settling" });
  const settleRequest = calls.settle(gas);
  settlePrompt.open = true;
  void settleRequest.then(
    (hash) => {
      settlePrompt.open = false;
      calls.onSettleSent(hash);
    },
    () => {
      settlePrompt.open = false;
    },
  );
  const settleHash = await wait(settleRequest, "settle", true);
  calls.onProgress({ kind: "settling", txHash: settleHash });
  return { kind: "submitted", txHash: settleHash };
}
