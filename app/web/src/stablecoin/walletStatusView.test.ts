// guards: trust, logic
// catches: a wallet just linked called unreadable, because this computer's clock and the node's differ
import { describe, expect, it } from "vitest";
import { hasRegisteredWallet, isAwaitingFirstSync } from "./walletStatusView";
import type { WalletStatusResponse } from "./client";

// hasRegisteredWallet decides the FIRST thing a member sees on the rail: whether
// the Stablecoin page offers wallet registration or shows their wallet — and so
// whether a disconnected member is shown an old wallet as theirs.

const status = (over: Partial<WalletStatusResponse> = {}): WalletStatusResponse => ({
    wallet_address: "0x4842925CF6B6671e8e1A25892bdeA0807b4814fD",
    registered_at: 1_700_000_000_000,
    registered_seconds_ago: 3_600,
    is_active: true,
    ...over,
});

describe("hasRegisteredWallet", () => {
    it("is true only for an address that is also active", () => {
        expect(hasRegisteredWallet(status())).toBe(true);
    });

    it("is false for the unregistered response the API actually sends", () => {
        // Not a hypothetical shape: handleWalletStatus returns exactly this when
        // listActiveBaseWallets() finds no active row for the member.
        expect(hasRegisteredWallet({ wallet_address: null, registered_at: null, registered_seconds_ago: null, is_active: false }))
            .toBe(false);
    });

    it("is false while the status is still loading", () => {
        expect(hasRegisteredWallet(null)).toBe(false);
    });

    it("is false for an address flagged inactive — the belt-and-braces case", () => {
        // ⚠ The API cannot currently produce this: its query filters
        // `is_active = 1`, so a deregistered wallet comes back as nulls, not as
        // an inactive address. The response TYPE permits it, and any future read
        // that stops filtering server-side would deliver it. This test is what
        // stops someone "simplifying" the predicate to a truthiness check on the
        // address, which would show a disconnected member their old wallet and
        // hide the registration flow they need.
        expect(hasRegisteredWallet(status({ is_active: false }))).toBe(false);
    });
});

it("a wallet is awaiting its first sync by what the node says, whatever this computer's clock says", () => {
    // The clock here is years past registered_at.
    expect(isAwaitingFirstSync(status({ registered_seconds_ago: 90 }))).toBe(true);
    expect(isAwaitingFirstSync(status({ registered_seconds_ago: 5 * 60 }))).toBe(false);
});
