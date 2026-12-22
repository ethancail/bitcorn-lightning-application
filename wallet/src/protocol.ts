// What the window and its server say to each other about sponsored operations.
import type { Address, Hex } from "viem";

/** An operation as EntryPoint 0.6 takes it, every number in hex. */
export interface WireOperation {
  sender: Address; nonce: Hex; initCode: Hex; callData: Hex;
  callGasLimit: Hex; verificationGasLimit: Hex; preVerificationGas: Hex; maxFeePerGas: Hex; maxPriorityFeePerGas: Hex;
  paymasterAndData: Hex; signature: Hex;
}
/** What the window sends to have an operation sponsored. `signature` is a stand-in of the right length. */
export type Unsponsored = Pick<WireOperation, "sender" | "initCode" | "callData" | "signature">;

/** Why the server said no. The window has plain words for each one (words.ts). */
export type ServerCode =
  | "own_page_only" | "bad_request" | "not_allowed"
  | "recipient_listed" | "own_wallet_listed" | "list_unavailable"
  | "limit_wallet" | "limit_new_wallets" | "limit_source" | "limit_total" | "network_busy"
  | "sponsor_off" | "sponsor_refused" | "sponsor_down" | "would_fail"
  /** The network's answer never came: it may have been sent. */
  | "send_unsure";

export type Status = { state: "waiting" } | { state: "done"; success: boolean; txHash: Hex };
