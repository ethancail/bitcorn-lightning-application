// "Approve and pay" as one wallet request (EIP-5792 wallet_sendCalls).
//
// Pure: what is asked, how the wallet's answers read, and which hash is the
// payment's. settleFlow.ts decides when to use it.
//
// THE FALLBACK RULE. Only an error that proves the wallet refused the request
// itself may lead to the two-step flow (isBatchRefusal). Any other error, a
// timeout included, may hide a payment that went out, so it must stop the run.

import { encodeFunctionData, type Address, type Hex } from "viem";
import { ERC20_ABI, SETTLEMENT_ROUTER_ABI } from "./contract";
import { walletErrorKind } from "./walletPrompt";

export interface SettleBatchInput {
  wallet: Address;
  usdc: Address;
  router: Address;
  recipient: Address;
  amountUnits: bigint;
  tradeRef: Hex;
}

/** The whole request: approve exactly the amount, then settle it, or neither. */
export function buildSettleBatch<chainId extends number>(chainId: chainId, i: SettleBatchInput) {
  return {
    chainId,
    account: i.wallet,
    /** wallet_sendCalls' `atomicRequired`. */
    forceAtomic: true,
    calls: [
      {
        to: i.usdc,
        data: encodeFunctionData({
          abi: ERC20_ABI,
          functionName: "approve",
          args: [i.router, i.amountUnits],
        }),
      },
      {
        to: i.router,
        data: encodeFunctionData({
          abi: SETTLEMENT_ROUTER_ABI,
          functionName: "settle",
          args: [i.recipient, i.amountUnits, i.tradeRef],
        }),
      },
    ],
  };
}

/** `ready`: the wallet will first ask the member to upgrade the account. */
export type BatchSupport = "supported" | "ready" | "unsupported";

/** Reads one chain's wallet_getCapabilities answer. Anything unclear is "unsupported". */
export function batchSupportOf(capabilities: unknown): BatchSupport {
  const status = (capabilities as { atomic?: { status?: unknown } } | null | undefined)?.atomic?.status;
  return status === "supported" || status === "ready" ? status : "unsupported";
}

/** Errors that say the request was refused as such, so nothing in it was sent. */
const REFUSAL_CODES = new Set([
  -32601, // method not found
  -32004, // method not supported
  4200, // EIP-1193: unsupported method
  5700, // EIP-5792: unsupported capability
  5710, // EIP-5792: unsupported chain
  5740, // EIP-5792: batch too large
  5750, // EIP-5792: the member declined the account upgrade
  5760, // EIP-5792: cannot be all-or-nothing
]);

export function isBatchRefusal(err: unknown): boolean {
  if (walletErrorKind(err) !== "other") return false;
  let current: unknown = err;
  for (let depth = 0; depth < 10 && current != null; depth++) {
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (typeof code === "number" && REFUSAL_CODES.has(code)) return true;
    current = cause;
  }
  return false;
}

export type BatchResult =
  /** Paid. `txHash` is the transaction that carries the settle, or null when
   *  the wallet did not say which. Never the batch id. */
  | { status: "success"; txHash: Hex | null }
  /** Neither call took effect, by a receipt that says so. */
  | { status: "failed" }
  /** It is over for the wallet, and that proves nothing: it may have gone. */
  | { status: "unclear" };

/**
 * Reads a finished wallet_getCallsStatus answer.
 *
 * NO STATUS BY ITSELF PROVES THAT NOTHING WAS PAID. By EIP-5792 400 is "never
 * included" and 500 "reverted whole", but MetaMask gives them for what became of
 * the first transaction only (its getCallsStatus.ts, read 2026-12-28): 500 also for
 * one that was dropped because the member sped it up, and the faster one paid; 400
 * for any that failed without a hash, one it had handed on when the browser was
 * closed included. For one that did revert it keeps no receipt either. So only a
 * receipt that says "reverted" is proof, and the member is asked about the rest.
 */
export function readBatchResult(
  answer: {
    statusCode: number;
    receipts?: ReadonlyArray<{ transactionHash: Hex; status?: string; logs: ReadonlyArray<{ address: string }> }>;
  },
  router: Address,
): BatchResult {
  const { statusCode, receipts = [] } = answer;
  if (statusCode >= 200 && statusCode < 300) {
    // Usually one receipt. When there are several, the settle's is the one the
    // router logged in; failing that the last, as the settle is the last call.
    const settle =
      receipts.find((r) => r.logs?.some((l) => l.address.toLowerCase() === router.toLowerCase())) ??
      receipts[receipts.length - 1];
    const hash = settle?.transactionHash;
    return { status: "success", txHash: hash && /^0x[0-9a-fA-F]{64}$/.test(hash) ? hash : null };
  }
  return { status: receipts.length > 0 && receipts.every((r) => r.status === "reverted") ? "failed" : "unclear" };
}
