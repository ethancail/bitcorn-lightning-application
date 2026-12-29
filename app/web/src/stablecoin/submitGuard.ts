// The settlement form's pre-flight guard chain, as a pure function.
//
// Pure + dependency-light so it unit-tests without a DOM or a React renderer —
// same pattern as feePreview.ts / settlementAmounts.ts / railAccess.ts (and
// app/web/vitest.config.ts only collects `*.test.ts`, not `.tsx`).
//
// ─── WHY THE CHAIN LIVES HERE AND NOT INLINE IN THE COMPONENT ─────────────
//
// These checks were seven sequential `if` blocks inside handleSubmit. They are
// all pure decisions over primitive inputs, and they are the last thing standing
// between a user and a signed transaction — so they are worth testing directly.
// Extracting them verbatim (same order, same messages) also makes the ORDER
// itself assertable, which matters now that entitlement is in the chain and has
// to outrank the connect-a-wallet message.
//
// ─── ⚠ THIS IS A PRODUCT GATE, NOT A SECURITY BOUNDARY ────────────────────
//
// The entitlement check below is client-side, and that is the CORRECT level for
// it. Its bypassability is not a weakness to be fixed.
//
// SettlementRouter is a public, non-custodial contract. A lapsed member can call
// `settle()` directly from their own wallet, from Etherscan, from a script —
// with or without this check, with or without Bitcorn running at all. The app
// already tells them so in as many words (RailErrorBanner.tsx:45-48: "Your
// wallet can still interact with the SettlementRouter contract on Base
// directly"). Their USDC is theirs and Bitcorn was never in the path.
//
// What we are withholding is a PRODUCT SURFACE — the Bitcorn UI that composes
// the approve/settle flow, previews the fee, tracks the pending row, and renders
// the history. That is the thing a subscription pays for, and a client-side
// check withholds exactly it.
//
// So do NOT "harden" this into a server-side block. There is nothing on the
// server to block: sending goes wallet → BASE directly and never traverses the
// API or the Worker. A server-side gate here would achieve nothing while
// implying it achieves something — the worst combination, because the next
// reader would trust it. The Worker's full-scope gate on /base/* is a real
// boundary because those are OUR reads of OUR RPC budget. This is not that, and
// it should not pretend to be.

import type { SubscriptionStatus } from "../api/client";
import { isRailGated } from "./railAccess";
import { ROUTER_ADDRESS_BY_CHAIN, parseUsdcAmount } from "./contract";
import { hasTypo, isOwn, OWN_ADDRESS, shortAddress, TYPO, typedAddress } from "./address";

/**
 * On success the guard hands back every value it validated, already narrowed.
 * The caller therefore never re-parses and never re-narrows — which is what
 * keeps a silent `if (!x) return` out of the component, and keeps the derivation
 * of recipient/amount in exactly one place.
 */
export type SubmitGuardResult =
  | {
      ok: true;
      recipientAddress: `0x${string}`;
      amountUnits: bigint;
      usdcAddress: `0x${string}`;
      routerAddress: `0x${string}`;
      walletAddress: `0x${string}`;
    }
  | { ok: false; message: string };

const NOT_OUR_CONTRACT =
  "Your node was given a payment contract that this version of the app doesn't know, so payments are off. " +
  "Contact BitCorn before you try again. Nothing was sent.";

export function isAddressLike(s: string): s is `0x${string}` {
  return /^0x[0-9a-fA-F]{40}$/.test(s.trim());
}

export interface SubmitGuardInput {
  /**
   * Member's subscription status. Passed as the status rather than a
   * pre-computed boolean so the tier→entitlement decision goes through the one
   * tested path (railAccess.isRailGated) and no caller can mis-derive it.
   *
   * `null` / not-applicable FAILS OPEN, matching railAccess: the status hook
   * starts null and polls at 60s, and blocking a paying member's send for the
   * first minute after page load would be a far worse failure than briefly
   * showing a form to a lapsed one.
   */
  subscriptionStatus: SubscriptionStatus | null;
  walletAddress: string | undefined;
  /**
   * The wallet this member linked by SIWE (GET /api/stablecoin/wallet). The
   * connected account must be this one: /settlements lists only the linked
   * wallet's settlements, so a send from any other account never leaves
   * Pending, and the member may send again from the right one. `null` (no
   * linked wallet known) refuses: the form is only shown to a member with one.
   */
  registeredWalletAddress: string | null;
  usdcAddress: string | undefined;
  routerAddress: string | undefined;
  isPaused: boolean;
  recipient: string;
  amount: string;
  /** Whether wagmi handed us a usable public client for the settlement chain. */
  hasPublicClient: boolean;
  /** The chain whose contract this must be; also in the USDC-misconfiguration message. */
  chainId: number;
  /**
   * Has the node's BASE sync loop ever RUN? (cursor.last_attempt_at > 0)
   *
   * Sole purpose: tell "not yet" apart from "not going to." A missing router
   * address means one of two very different things, and the old single message
   * ("try again in a moment") asserted the transient one for both — so a member
   * whose node was misconfigured retried forever on our advice.
   *
   * Attempt timestamp, NOT success: liveness is not freshness. A loop that has
   * attempted and never succeeded is being REFUSED (Worker unconfigured, or
   * configured for another chain), which no amount of waiting fixes.
   *
   * Deliberately not plumbed further than this. The API's tick already
   * distinguishes `worker_not_configured` from `worker_chain_mismatch` in
   * skipped_reason + errors[], which is where an OPERATOR reads it. The member
   * cannot act on either, so surfacing which one would leak configuration state
   * to no purpose — same reasoning as siwe.ts's
   * smart_wallet_verification_unavailable.
   */
  railLoopHasRun: boolean;
}

/**
 * Runs the ordered pre-flight chain. Returns the derived recipient + amount on
 * success so the caller does not re-parse them (one source of truth), or the
 * first failing check's user-facing message.
 *
 * ORDER IS LOAD-BEARING and matches the original inline chain, with entitlement
 * inserted at the top:
 *   0. entitlement   ← new
 *   1. wallet connected
 *   1a. the connected account is the linked wallet
 *   2. USDC address configured for the chain
 *   3. router address known (contract state cached)
 *   3a. it is BitCorn's own contract on this chain (contract.ts)
 *   4. contract not paused
 *   5. recipient parses as an address, its capitals fit, and it isn't the linked wallet's own (address.ts)
 *   6. amount parses and is positive
 *   7. public client available
 *
 * Entitlement outranks "connect a wallet" deliberately: for a lapsed member with
 * no wallet connected, the subscription is both the more fundamental blocker and
 * the more actionable one. Telling them to connect a wallet would send them down
 * a path that ends in this same refusal.
 *
 * Every caller must run this BEFORE touching the wallet. In useSettle.ts the
 * first wallet interaction is `switchChainAsync`, and this call sits above it —
 * so no rejected pre-flight can ever produce a wallet prompt.
 */
export function validateSettlementSubmit(input: SubmitGuardInput): SubmitGuardResult {
  if (isRailGated(input.subscriptionStatus)) {
    return {
      ok: false,
      message:
        "Stablecoin settlements need an active membership. " +
        "Renew your membership in Settings to send.",
    };
  }
  if (!input.walletAddress) {
    return { ok: false, message: "Connect a wallet first." };
  }
  if (!input.registeredWalletAddress) {
    return { ok: false, message: "Link a wallet on this page before sending." };
  }
  if (input.walletAddress.toLowerCase() !== input.registeredWalletAddress.toLowerCase()) {
    return {
      ok: false,
      message:
        `Your wallet is set to account ${shortAddress(input.walletAddress)}, not your linked ` +
        `wallet. Select account ${shortAddress(input.registeredWalletAddress)} in your wallet, ` +
        `then send again. Nothing was sent.`,
    };
  }
  if (!input.usdcAddress) {
    return {
      ok: false,
      message: `USDC address not configured for chain ${input.chainId}.`,
    };
  }
  if (!input.routerAddress) {
    // Two states, deliberately worded differently — see railLoopHasRun.
    return input.railLoopHasRun
      ? {
          ok: false,
          message:
            "Settlement is unavailable on this node: its stablecoin connection " +
            "is not set up correctly. This needs the node operator, not a retry.",
        }
      : {
          ok: false,
          message: "Contract state not loaded yet; try again in a moment.",
        };
  }
  const ours = ROUTER_ADDRESS_BY_CHAIN[input.chainId];
  if (ours && input.routerAddress.toLowerCase() !== ours.toLowerCase()) {
    return { ok: false, message: NOT_OUR_CONTRACT };
  }
  if (input.isPaused) {
    return { ok: false, message: "Settlements are paused. Try again later." };
  }
  const recipientTrimmed = typedAddress(input.recipient);
  if (!isAddressLike(recipientTrimmed)) {
    return { ok: false, message: "Recipient must be a 0x address." };
  }
  // Before the lowercasing below, which throws away the only sign of a wrong letter.
  if (hasTypo(recipientTrimmed)) return { ok: false, message: TYPO };
  if (isOwn(recipientTrimmed, input.registeredWalletAddress)) return { ok: false, message: OWN_ADDRESS };
  const amountUnits = parseUsdcAmount(input.amount);
  if (amountUnits === null || amountUnits === 0n) {
    return {
      ok: false,
      message: "Amount must be a positive USDC value (up to 6 decimals).",
    };
  }
  if (!input.hasPublicClient) {
    return { ok: false, message: "Wallet RPC not available; try refreshing." };
  }
  return {
    ok: true,
    recipientAddress: recipientTrimmed.toLowerCase() as `0x${string}`,
    amountUnits,
    usdcAddress: input.usdcAddress as `0x${string}`,
    routerAddress: input.routerAddress as `0x${string}`,
    walletAddress: input.walletAddress as `0x${string}`,
  };
}
