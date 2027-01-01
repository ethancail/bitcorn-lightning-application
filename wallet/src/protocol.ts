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
/** The same, with the ticket the node page gave: which member BitCorn pays for. `page`: a number that the window made up when it was loaded, to tell it from another one with the same ticket. */
export type Asking = Unsponsored & { ticket?: string; page?: string };

/** Why the server said no. The window has plain words for each one (words.ts). */
export type ServerCode =
  | "own_page_only" | "bad_request" | "not_allowed"
  | "recipient_listed" | "own_wallet_listed" | "list_unavailable"
  | "limit_wallet" | "limit_new_wallets" | "limit_source" | "limit_member" | "limit_total" | "network_busy"
  /** More dollars than one payment may be, than this member may pay in a day, or than all of them may together. */
  | "over_payment_cap" | "over_member_day" | "over_daily_cap"
  /** BitCorn pays for members: no ticket came with it, or one that has ended, is used up, or is for another wallet. */
  | "members_only" | "ticket_ended"
  /** A ticket came with it, but the wallet to get back into isn't known as that member's. */
  | "wallet_unknown"
  | "sponsor_off" | "sponsor_refused" | "sponsor_down" | "would_fail"
  /** The network's answer never came: it may have been sent. */
  | "send_unsure";

/** An operation BitCorn agreed to pay for, and what is needed to find out later what became of it. */
export interface Offer {
  op: WireOperation;
  /** The newest block when it was agreed: it can't have run before this one. Moves on as blocks are searched. */
  block: Hex;
  /** When the sponsor's yes runs out, by the network's clock, in seconds. 0: not known. */
  until: number;
  /** Was the ticket used by another page before this one? A ticket is for one request, so that request was open there, and this browser may not know of it. Left out: nobody can tell. */
  before?: boolean;
}
/** Everything it takes to ask the network, at any later time, what became of one operation. */
export interface Sent extends Pick<Offer, "block" | "until"> { hash: Hex; sender: Address; nonce: Hex }

/** What the network's own record says. `never`: it hasn't run, and it can't any more. `waiting`: not found yet; `block` is where to go on searching. */
export type Status = { state: "waiting"; block: Hex } | { state: "never" } | { state: "done"; success: boolean; txHash: Hex };
