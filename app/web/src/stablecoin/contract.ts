// SettlementRouter + USDC contract bindings shared by the rail's components.
//
// The SettlementRouter address is read at runtime from
// /api/stablecoin/contract-state (the sync loop's cache, filled by the Worker),
// and a send goes ahead only when it is the one below (submitGuard.ts). The USDC
// address is chain-static (Circle's published deployments) so we hardcode by chain.
//
// USDC reference: spec §0 T6 — Circle's native deployments on each BASE
// chain. Sepolia: testnet USDC, mainnet: native USDC (not bridged).
//
// ABIs are kept minimal — only the functions actually called from the
// frontend. Going via viem's parseAbi keeps these tree-shakable and type-safe.

import { parseAbi } from "viem";

export const USDC_DECIMALS = 6;

/**
 * USDC contract addresses keyed by chain ID. Verify against Circle's
 * current published list (spec §0 T6) if a new deployment surfaces.
 */
export const USDC_ADDRESS_BY_CHAIN: Record<number, `0x${string}`> = {
  // Base Sepolia (84532) — Circle's testnet USDC
  84532: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  // Base Mainnet (8453) — Coinbase-issued native USDC (NOT the bridged variant)
  8453: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
};

/**
 * BitCorn's own SettlementRouter, by chain ID: the contract a member approves for
 * their USDC, so it comes with the release and not from the Worker. From the deploy
 * records in bitcorn-stablecoin-rail/broadcast (mainnet run-1786139686617.json,
 * Sepolia run-1779471399243.json). A chain without an entry isn't checked. A new
 * contract needs a release that names it BEFORE the Worker does: older releases
 * refuse to send from then on.
 */
export const ROUTER_ADDRESS_BY_CHAIN: Record<number, `0x${string}`> = {
  84532: "0xF1Bc89974f8520b7f98e7cF0C689a7077aF04c78",
  8453: "0x72Bc8c93C9b9b606bc0307cf6Ad3a5bf58a1daaf",
};

/**
 * Minimal IERC20 ABI — only the read+write functions the rail calls
 * directly. balanceOf is informational (the backend has a cached balance
 * via /balance); approve + allowance support the two-step approve→settle
 * flow.
 */
export const ERC20_ABI = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);

/**
 * Minimal SettlementRouter ABI — `settle(...)` for writes, the three limit
 * reads for the send's check before any wallet prompt (settleFlow.ts rule 1b),
 * `feeBps()` for the same (rule 0e: the cache can be minutes old),
 * and `paused()` for the post-revert reason classifier (revertClassifier.ts). Steady-state
 * reads (feeBps, paused, feeRecipient) all go through the API container's
 * cache via /api/stablecoin/contract-state; the only reason to read
 * `paused()` directly is to attribute a *just-observed* revert at the
 * moment the receipt-poll detects it, where freshness matters and the
 * cache could lag by up to one sync tick.
 */
export const SETTLEMENT_ROUTER_ABI = parseAbi([
  "function settle(address recipient, uint256 amount, bytes32 tradeRef) external",
  "function maxTxAmount() view returns (uint256)",
  "function dailyVolumeCap() view returns (uint256)",
  "function currentWindowVolume() view returns (uint256)",
  "function feeBps() view returns (uint16)",
  "function paused() view returns (bool)",
]);

/**
 * Convert a human "100.00" style USDC amount to 6-decimal units. Returns
 * null if the input doesn't parse cleanly (caller surfaces the error).
 */
export function parseUsdcAmount(human: string): bigint | null {
  const trimmed = human.trim();
  if (!/^\d+(\.\d{1,6})?$/.test(trimmed)) return null;
  const [whole, frac = ""] = trimmed.split(".");
  const padded = (frac + "000000").slice(0, USDC_DECIMALS);
  try {
    return BigInt(whole) * 10n ** BigInt(USDC_DECIMALS) + BigInt(padded || "0");
  } catch {
    return null;
  }
}

export function formatUsdc(units: bigint): string {
  const divisor = 10n ** BigInt(USDC_DECIMALS);
  const whole = units / divisor;
  const frac = units % divisor;
  const fracStr = frac.toString().padStart(USDC_DECIMALS, "0").slice(0, 2);
  return `${whole.toString()}.${fracStr}`;
}

/**
 * Exact USDC rendering for figures a member agrees to before sending: at least
 * 2 decimals, up to all 6, never rounded or truncated. formatUsdc's 2-decimal
 * truncation shows a 0.0025 USDC fee as "0.00", which reads as free.
 */
export function formatUsdcExact(units: bigint): string {
  const divisor = 10n ** BigInt(USDC_DECIMALS);
  const whole = units / divisor;
  const frac = (units % divisor).toString().padStart(USDC_DECIMALS, "0").replace(/0+$/, "");
  return `${whole.toString()}.${frac.padEnd(2, "0")}`;
}

/** "1850.00" → "1,850.00": commas in the whole part of a formatted amount. */
export function groupThousands(formatted: string): string {
  const [whole, ...rest] = formatted.split(".");
  return [whole.replace(/\B(?=(\d{3})+$)/g, ","), ...rest].join(".");
}

/** formatUsdcExact with commas: 1850375000n → "1,850.375". */
export function formatUsdcGrouped(units: bigint): string {
  return groupThousands(formatUsdcExact(units));
}

/** To the cent: 1850375000n → "1,850.37". Never more than there is, or than they get. */
export const inCents = (units: bigint): string => groupThousands(formatUsdc(units));
/** The same for a fee: rounded up, so that it never looks smaller than it is. */
export const feeInCents = (units: bigint): string => inCents(units + 9_999n);
/** As dollars and cents: 1850375000n → "$1,850.37". A USDC is a dollar; where money goes to or comes from another place the page says USDC too. */
export const dollars = (units: bigint): string => `$${inCents(units)}`;
export const feeInDollars = (units: bigint): string => `$${feeInCents(units)}`;
/** To the last digit, for a payment's details: 1850375000n → "$1,850.375". */
export const dollarsExact = (units: bigint): string => `$${formatUsdcGrouped(units)}`;
export const isWholeCents = (units: bigint): boolean => units % 10_000n === 0n;

/**
 * What a member typed as an amount, without its thousands commas. Only commas
 * in the right places go: "1,85" stays as typed, so parseUsdcAmount refuses it
 * instead of reading it as 185.
 */
export function withoutThousandsCommas(typed: string): string {
  const trimmed = typed.trim();
  return /^\d{1,3}(,\d{3})+(\.\d*)?$/.test(trimmed) ? trimmed.replace(/,/g, "") : trimmed;
}

/** A fee rate in basis points as a percent, to the basis point: 25 → "0.25", 30 → "0.3". */
export function formatFeeRatePct(feeBps: number): string {
  return (feeBps / 100).toFixed(2).replace(/\.?0+$/, "") || "0";
}

export function basescanTxUrl(chainId: number, txHash: string): string {
  const base = chainId === 8453
    ? "https://basescan.org"
    : "https://sepolia.basescan.org";
  return `${base}/tx/${txHash}`;
}

export function basescanBlockUrl(chainId: number, blockNumber: number | bigint): string {
  const base = chainId === 8453
    ? "https://basescan.org"
    : "https://sepolia.basescan.org";
  return `${base}/block/${blockNumber}`;
}

export function basescanAddressUrl(chainId: number, address: string): string {
  const base = chainId === 8453
    ? "https://basescan.org"
    : "https://sepolia.basescan.org";
  return `${base}/address/${address}`;
}
