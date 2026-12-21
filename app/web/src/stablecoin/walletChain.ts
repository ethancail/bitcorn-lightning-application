// Which network the member's wallet is really on, and what to do when it is
// not the settlement chain. Shared by WalletRegistrationPanel (the wallet link)
// and SettlementForm (the money path).
//
// WHY NOT useChainId(): that is wagmi's CONFIG chain. It follows the wallet only
// onto chains listed in wagmi.ts (Base, Base Sepolia); on any other network,
// Ethereum included, it keeps its last stored value (@wagmi/core createConfig.ts,
// "If chain is not configured, then don't switch over to it"). Deciding the
// switch from it skipped the switch for a MetaMask wallet sitting on Ethereum
// whenever this browser had stored Base before (member-onboarding recon, Q2).
// The wallet's own answer is the connector's getChainId() (eth_chainId); the
// connection's chainId (useAccount().chainId) is the fallback.
//
// The rule both callers follow: try the switch, then read the wallet's chain
// again, and stop only when the wallet is KNOWN to be on another chain. A
// wallet whose chain cannot be read is let through, as before, so a connector
// that shows no switch UI (the Coinbase Smart Wallet case) still works; wagmi's
// own chain check and each transaction's explicit chainId stay the safety net.

import type { Config } from "wagmi";
import { getAccount } from "wagmi/actions";

const CHAIN_NAMES: Record<number, string> = {
  1: "Ethereum",
  8453: "Base",
  84532: "Base Sepolia",
};

/** A network's name for a member, from its chain id. */
export function chainName(chainId: number): string {
  return CHAIN_NAMES[chainId] ?? `an unsupported network (id ${chainId})`;
}

export type WrongChainPurpose = "link" | "settle";

/** The plain message for a wallet on the wrong network. */
export function wrongChainMessage(
  walletChainId: number | undefined,
  targetChainId: number,
  purpose: WrongChainPurpose,
): string {
  const target = chainName(targetChainId);
  const where =
    walletChainId === undefined
      ? `Your wallet is not on ${target}.`
      : `Your wallet is on ${chainName(walletChainId)}.`;
  const why = purpose === "link" ? "to link it" : "to send this settlement";
  return `${where} Switch it to ${target} ${why}.`;
}

/** The label for the button that tries the switch again. On success the flow
 *  carries on (to the signature, or to the settlement's wallet prompts), so the
 *  words say it continues. */
export function switchButtonLabel(targetChainId: number): string {
  return `Switch to ${chainName(targetChainId)} and continue`;
}

/** The label while the wallet's switch prompt is open. */
export function switchPromptLabel(targetChainId: number, walletName: string): string {
  return `Approve the switch to ${chainName(targetChainId)} in ${walletName}…`;
}

/**
 * The wallet's current chain, asked of the wallet itself. Undefined when no
 * wallet is connected or neither source answers.
 */
export async function readWalletChainId(config: Config): Promise<number | undefined> {
  const { connector, chainId } = getAccount(config);
  if (connector) {
    try {
      return await connector.getChainId();
    } catch {
      // Fall through to the connection's last known chain.
    }
  }
  return chainId;
}

export type EnsureChainResult =
  /** The wallet reports the target chain. */
  | { kind: "on_chain" }
  /** The wallet reports another chain after the switch was tried: stop.
   *  `switchError` is the attempt's error, if it threw, so the page can say
   *  why (a refusal, or a request already waiting in the wallet). */
  | { kind: "wrong_chain"; walletChainId: number; switchError?: unknown }
  /** The wallet's chain could not be read after the attempt. `switchError` is
   *  the attempt's error, if it threw. */
  | { kind: "unknown"; switchError?: unknown };

/** How often, and for how long, the wallet's chain is read again after a
 *  switch it accepted but that has not shown yet. 250 ms keeps the extra
 *  delay small once the wallet catches up; 3 s is well past the moment a
 *  wallet that really switched reports it, and short enough that a wallet
 *  that did not switch reaches the wrong-network message without a long,
 *  silent wait. */
const SWITCH_SETTLE_POLL_MS = 250;
const SWITCH_SETTLE_MS = 3_000;

/**
 * Put the wallet on `targetChainId` if it is not there, then report where it
 * is. Never throws: a refused or failed switch comes back as `wrong_chain`
 * when the wallet's chain is known, or as `unknown` with the error.
 */
export async function ensureWalletOnChain({
  targetChainId,
  readChainId,
  switchChain,
  onSwitching,
}: {
  targetChainId: number;
  readChainId: () => Promise<number | undefined>;
  switchChain: (chainId: number) => Promise<unknown>;
  /** Called just before the switch request goes to the wallet, and only then,
   *  so the page's "approve the switch" label never shows for a wallet that
   *  is already on the target chain. */
  onSwitching?: () => void;
}): Promise<EnsureChainResult> {
  const before = await readChainId();
  if (before === targetChainId) return { kind: "on_chain" };

  let switchError: unknown;
  onSwitching?.();
  try {
    await switchChain(targetChainId);
  } catch (err) {
    switchError = err;
  }

  // Read again: the decision is where the wallet IS after the attempt, not
  // whether the attempt threw.
  let after = await readChainId();
  // A switch the wallet accepted can still read as the old chain for a moment:
  // MetaMask answered eth_chainId 0x1 just after approving 0x2105 (Jake,
  // 2026-12-21). So when the request did not throw, read again for a short
  // while before calling it the wrong network. A refused switch leaves the
  // chain where it was, so it gets no wait. Only a reading of the target
  // chain lets the caller go on; the wait changes when it stops, not what
  // it accepts.
  for (
    let waited = 0;
    switchError === undefined &&
    after !== undefined &&
    after !== targetChainId &&
    waited < SWITCH_SETTLE_MS;
    waited += SWITCH_SETTLE_POLL_MS
  ) {
    await new Promise((resolve) => setTimeout(resolve, SWITCH_SETTLE_POLL_MS));
    after = await readChainId();
  }
  if (after === targetChainId) return { kind: "on_chain" };
  if (after !== undefined) {
    return switchError === undefined
      ? { kind: "wrong_chain", walletChainId: after }
      : { kind: "wrong_chain", walletChainId: after, switchError };
  }
  return switchError === undefined ? { kind: "unknown" } : { kind: "unknown", switchError };
}

const MISMATCH_ERROR_NAMES = new Set([
  // wagmi: the wallet's chain differs from the connection's or the call's chainId
  // (@wagmi/core getConnectorClient, used by writeContract and signMessage).
  "ConnectorChainMismatchError",
  // viem: the wallet's chain differs from the transaction's chain.
  "ChainMismatchError",
]);

/**
 * Whether an error, or any error in its `cause` chain, is wagmi's or viem's
 * wrong-network error. viem wraps its own inside the contract-call error, so
 * the top-level name alone misses it.
 */
export function isChainMismatchError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 10 && current != null; depth++) {
    const name = (current as { name?: unknown }).name;
    if (typeof name === "string" && MISMATCH_ERROR_NAMES.has(name)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
