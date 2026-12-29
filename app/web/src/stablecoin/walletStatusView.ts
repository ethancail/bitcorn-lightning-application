// What the Stablecoin page's wallet surface should show, given a wallet status.
//
// Extracted from Stablecoin.tsx when wallet registration moved onto that page.
// Both predicates decide what a member sees on the FIRST screen of the rail —
// the branch between "register a wallet" and "here is your wallet" — so they are
// worth pinning independently of a renderer.
//
// Pure + dependency-light so it unit-tests without a DOM or a React renderer,
// the same pattern as pendingStore.ts / revertClassifier.ts / settlementAmounts.ts.
// ⚠ app/web/vitest.config.ts collects only `src/**/*.test.ts`, NOT `*.test.tsx`,
// so logic that lives inside a component is untestable in this project today.
// That is the reason these two moved out here rather than staying inline.

import type { WalletStatusResponse } from "./client";

/**
 * How long after registration a missing /balance response reads as "the sync
 * loop hasn't gotten to it yet" rather than as a generic empty state.
 *
 * The sync loop's tick interval is on the order of 30s, plus an RPC round-trip.
 * Being conservative here avoids showing "Syncing…" indefinitely for a wallet
 * that is genuinely uncached for some other reason. (Item 31c)
 */
export const FIRST_SYNC_WINDOW_S = 5 * 60;

/**
 * Does this member have a usable registered wallet?
 *
 * Checks BOTH `wallet_address` and `is_active`, which preserves exactly what the
 * inline branch in Stablecoin.tsx did before this moved out here.
 *
 * ⚠ The two cannot currently disagree, and that is a property of the API rather
 * than of the type. `handleWalletStatus` (app/api/src/stablecoin/handlers.ts:246)
 * reads `listActiveBaseWallets()`, whose query filters `WHERE is_active = 1`
 * (base/store.ts:31) — so a deregistered wallet is simply not found and the
 * response has every one of them null and `is_active: false`.
 * Deregistration IS a soft delete in the DB (handlers.ts:259 sets `is_active =
 * 0`), but that inactive row never reaches the client.
 *
 * The `is_active` half is therefore belt-and-braces, kept deliberately: the
 * response TYPE permits `{ wallet_address: "0x…", is_active: false }`, and any
 * future read that stops filtering on the server would deliver exactly that.
 * Dropping the check would then show a disconnected member their old address and
 * hide the registration flow they need. Returns a boolean rather than the address
 * so callers cannot accidentally branch on a truthy string.
 */
export function hasRegisteredWallet(status: WalletStatusResponse | null): boolean {
    return Boolean(status?.wallet_address) && Boolean(status?.is_active);
}

/**
 * Is this wallet new enough that an absent cached balance means "not synced
 * yet" rather than "unavailable"?
 *
 * Requires a registered wallet: an unregistered member is never "awaiting first
 * sync", they are awaiting registration.
 *
 * The age is the node's own (`registered_seconds_ago`), never this computer's
 * clock against the node's `registered_at`: one that ran fast ended the window
 * early. Below 0 the node's clock was set back and the age is unknown, so no
 * window: it could otherwise stay open over a sync that really stalled.
 */
export function isAwaitingFirstSync(status: WalletStatusResponse | null): boolean {
    if (!hasRegisteredWallet(status)) return false;
    const elapsed = status?.registered_seconds_ago;
    return elapsed != null && elapsed >= 0 && elapsed < FIRST_SYNC_WINDOW_S;
}
