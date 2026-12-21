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

import type { Hex } from "viem";
import type { EnsureChainResult } from "./walletChain";
import { formatUsdcExact } from "./contract";

/** settle() is bounded (two transferFroms + an event, ~80–100k gas). */
export const SETTLE_GAS_FLOOR = 250_000n;
/** Estimate attempts straight after an approve, and the wait between them. */
export const POST_APPROVE_ESTIMATE_ATTEMPTS = 3;
export const POST_APPROVE_ESTIMATE_DELAY_MS = 2_000;

export type SettleProgress =
  /** Reading balances and putting the wallet on the settlement chain. */
  | { kind: "checking" }
  | { kind: "approving"; txHash?: Hex }
  | { kind: "settling"; txHash?: Hex };

/** How an awaited receipt ended. `cancelled`: the wallet replaced the tx with a cancel. */
export type ReceiptOutcome = { status: "success" | "reverted" | "cancelled" };

export interface SettleCalls {
  readUsdcBalance: () => Promise<bigint>;
  readEthBalance: () => Promise<bigint>;
  ensureChain: () => Promise<EnsureChainResult>;
  readAllowance: () => Promise<bigint>;
  approve: (amountUnits: bigint) => Promise<Hex>;
  waitForReceipt: (hash: Hex) => Promise<ReceiptOutcome>;
  estimateSettleGas: () => Promise<bigint>;
  settle: (gas: bigint) => Promise<Hex>;
  /** Record the broadcast settle (the Pending store). Called once, first. */
  onSettleSent: (hash: Hex) => void;
  onProgress: (progress: SettleProgress) => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface SettleRequest {
  amountUnits: bigint;
  /** The settlement chain's name, for the messages ("Base"). */
  chainLabel: string;
}

export type SettleOutcome =
  | { kind: "submitted"; txHash: Hex }
  | { kind: "wrong_chain"; walletChainId: number }
  /** Stopped on purpose; `message` says why and what was (not) sent. */
  | { kind: "refused"; message: string }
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

export function createSettleRunner() {
  let inFlight = false;

  async function run(req: SettleRequest, calls: SettleCalls): Promise<SettleOutcome> {
    if (inFlight) return { kind: "busy" };
    inFlight = true;
    try {
      return await runOnce(req, calls);
    } finally {
      inFlight = false;
    }
  }

  return { run, isBusy: () => inFlight };
}

async function runOnce(req: SettleRequest, calls: SettleCalls): Promise<SettleOutcome> {
  const { amountUnits, chainLabel } = req;
  const sleep = calls.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  calls.onProgress({ kind: "checking" });

  // 1. Funds, before any wallet prompt.
  const usdc = await readOrNull(calls.readUsdcBalance);
  if (usdc !== null && usdc < amountUnits) {
    return {
      kind: "refused",
      message:
        `Your wallet holds ${formatUsdcExact(usdc)} USDC on ${chainLabel}, less than the ` +
        `${formatUsdcExact(amountUnits)} USDC you're sending. Nothing was sent.`,
    };
  }
  const eth = await readOrNull(calls.readEthBalance);
  if (eth !== null && eth === 0n) {
    return {
      kind: "refused",
      message:
        `Your wallet has no ETH on ${chainLabel} to pay the network fee. Add a little ETH on ` +
        `${chainLabel}, then try again. Nothing was sent.`,
    };
  }

  // 2. Network.
  const chain = await calls.ensureChain();
  if (chain.kind === "wrong_chain") return { kind: "wrong_chain", walletChainId: chain.walletChainId };
  if (chain.kind === "unknown" && chain.switchError !== undefined) throw chain.switchError;

  // 3. Allowance and approve.
  let approvedNow = false;
  const allowance = await calls.readAllowance();
  if (allowance < amountUnits) {
    calls.onProgress({ kind: "approving" });
    const approveHash = await calls.approve(amountUnits);
    calls.onProgress({ kind: "approving", txHash: approveHash });
    const receipt = await calls.waitForReceipt(approveHash);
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
      const est = await calls.estimateSettleGas();
      const buffered = (est * 125n) / 100n;
      if (buffered > gas) gas = buffered;
      revertEstimated = false;
      break;
    } catch (err) {
      revertEstimated = isRevertError(err);
      if (!revertEstimated) break; // RPC trouble, not a revert: the floor covers it.
      if (i < attempts - 1) await sleep(POST_APPROVE_ESTIMATE_DELAY_MS);
    }
  }
  if (revertEstimated) {
    const nodeBehind =
      approvedNow && ((await readOrNull(calls.readAllowance)) ?? 0n) < amountUnits;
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
  calls.onProgress({ kind: "settling" });
  const settleHash = await calls.settle(gas);
  calls.onSettleSent(settleHash);
  calls.onProgress({ kind: "settling", txHash: settleHash });
  return { kind: "submitted", txHash: settleHash };
}
