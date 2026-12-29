// guards: trust, money, protocol
// Coverage for the settlement form's pre-flight chain, especially the
// subscription entitlement guard.
//
// THE TRAP, same shape as the Worker scope change: a fixture at tier `current`
// passes whether or not the entitlement guard exists. Every discriminating case
// below names a NON-CURRENT tier explicitly, and the guard is driven by a real
// SubscriptionStatus rather than a pre-computed boolean — so each test exercises
// tier → railAccess.isRailGated → refusal end to end, not one abstraction away
// from the tier.
//
// WHAT THESE TESTS DO NOT COVER: that SettlementForm actually calls this
// validator. There is no @testing-library/react in this package, so the
// component cannot be rendered in a test. The coupling rests on tsc plus the
// fact that handleSubmit has exactly one call site above the first wallet
// interaction. Verified by reading, not by test.

import { describe, expect, it } from "vitest";
import { ROUTER_ADDRESS_BY_CHAIN } from "./contract";
import { validateSettlementSubmit, type SubmitGuardInput } from "./submitGuard";
import type {
  SubscriptionStatus,
  SubscriptionTier,
  SubscriptionNotApplicableReason,
} from "../api/client";

function status(tier: SubscriptionTier, over: Record<string, unknown> = {}): SubscriptionStatus {
  return {
    applicable: true,
    member_pubkey: "02".padEnd(66, "a"),
    current_tier: tier,
    paid_through: 1_700_000_000_000,
    price_sats: 50_000,
    period_days: 30,
    deposit_address: "bc1qexampleexampleexample",
    last_payment_at: 1_699_000_000_000,
    last_payment_txid: "a".repeat(64),
    grace: {
      fresh_until: 1_700_000_000_000,
      worker_until: 1_700_000_000_000,
      routing_until: 1_700_000_000_000,
      close_at: 1_700_000_000_000,
    },
    ...over,
  } as SubscriptionStatus;
}

const ROUTER = ROUTER_ADDRESS_BY_CHAIN[8453];
const USDC = ("0x" + "2".repeat(40)) as `0x${string}`;
const RECIPIENT = "0x" + "3".repeat(40);

/** A fully valid submit, entitled. Individual tests spoil one field at a time. */
function validInput(over: Partial<SubmitGuardInput> = {}): SubmitGuardInput {
  return {
    subscriptionStatus: status("current"),
    walletAddress: "0x" + "4".repeat(40),
    registeredWalletAddress: "0x" + "4".repeat(40),
    usdcAddress: USDC,
    routerAddress: ROUTER,
    isPaused: false,
    recipient: RECIPIENT,
    amount: "45000.00",
    hasPublicClient: true,
    chainId: 8453,
    // Loop has not run: the "try again in a moment" wording is only correct in
    // this state. The operator-attention wording is asserted separately below.
    railLoopHasRun: false,
    ...over,
  };
}

const GATED_TIERS: SubscriptionTier[] = [
  "prepay",
  "worker_lapsed",
  "routing_lapsed",
  "close_due",
];

// The contract a member approves for their USDC. Catches a send to one that only
// the Worker named.
describe("validateSettlementSubmit — BitCorn's own contract", () => {
  const OTHER = "0x" + "1".repeat(40);
  it.each([8453, 84532])("on chain %s it sends to the release's contract only", (chainId) => {
    expect(validateSettlementSubmit(validInput({ chainId, routerAddress: OTHER })).ok).toBe(false);
    const ours = ROUTER_ADDRESS_BY_CHAIN[chainId].toLowerCase();
    expect(validateSettlementSubmit(validInput({ chainId, routerAddress: ours }))).toMatchObject({ ok: true, routerAddress: ours });
  });

  it("a chain without a contract of ours is as it was", () => {
    expect(validateSettlementSubmit(validInput({ chainId: 31337, routerAddress: OTHER })).ok).toBe(true);
  });
});

describe("validateSettlementSubmit — the entitlement guard", () => {
  it("permits an otherwise-valid submit at tier current", () => {
    // The control. If this ever fails, the tier tests below prove nothing.
    const result = validateSettlementSubmit(validInput());
    expect(result.ok).toBe(true);
  });

  it.each(GATED_TIERS)("BLOCKS submission at tier %s", (tier) => {
    // Everything else about this submit is valid — wallet connected, router
    // cached, amount and recipient fine. The ONLY reason it is refused is the
    // tier. That isolation is what makes this discriminating.
    const result = validateSettlementSubmit(
      validInput({ subscriptionStatus: status(tier) }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.message).toMatch(/active membership/i);
    expect(result.message).toMatch(/Settings/);
  });

  it.each(GATED_TIERS)("returns no derived values at tier %s", (tier) => {
    // A blocked result must not hand back a recipient or amount that a careless
    // caller could destructure and use anyway.
    const result = validateSettlementSubmit(
      validInput({ subscriptionStatus: status(tier) }),
    );
    expect(result).not.toHaveProperty("recipientAddress");
    expect(result).not.toHaveProperty("amountUnits");
    expect(result).not.toHaveProperty("routerAddress");
  });

  it("PERMITS a fresh-grace member who has never paid", () => {
    // Trial access is a deliberate property, not an accident of reusing
    // isRailGated. A never-paid node inside its 30-day grace_days_fresh window
    // (migration 042) computes to tier `current` and keeps the rail — including
    // the ability to SEND, which is the revenue-generating action (25 bps at
    // launch). This test fails loudly if someone later tightens the gate.
    const freshGrace = status("current", {
      last_payment_txid: null,
      last_payment_at: null,
    });
    const result = validateSettlementSubmit(
      validInput({ subscriptionStatus: freshGrace }),
    );
    expect(result.ok).toBe(true);
  });

  it("FAILS OPEN while the status is still null", () => {
    // useSubscriptionStatus starts null and polls at 60s. Blocking here would
    // refuse a paying member's send for up to a minute after every page load —
    // a far worse failure than briefly permitting a lapsed one, given this is a
    // product gate and not a funds boundary.
    const result = validateSettlementSubmit(
      validInput({ subscriptionStatus: null }),
    );
    expect(result.ok).toBe(true);
  });

  it.each<SubscriptionNotApplicableReason>([
    "external_peer",
    "unclassified",
    "not_yet_allocated",
    "missing",
    "no_channel",
  ])("FAILS OPEN for applicable:false / %s", (reason) => {
    const result = validateSettlementSubmit(
      validInput({
        subscriptionStatus: { applicable: false, reason } as SubscriptionStatus,
      }),
    );
    expect(result.ok).toBe(true);
  });
});

describe("validateSettlementSubmit — guard ORDER", () => {
  it.each(GATED_TIERS)(
    "at tier %s with NO wallet connected, the entitlement message wins",
    (tier) => {
      // Priority requirement: the subscription is both the more fundamental
      // blocker and the more actionable one. Telling a lapsed member to connect
      // a wallet would send them down a path ending in this same refusal.
      const result = validateSettlementSubmit(
        validInput({ subscriptionStatus: status(tier), walletAddress: undefined }),
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.message).toMatch(/active membership/i);
      expect(result.message).not.toMatch(/Connect a wallet/i);
    },
  );

  it("at tier prepay with EVERY other field also invalid, entitlement still wins", () => {
    // Entitlement is first in the chain, so it must outrank all seven original
    // guards simultaneously — not just the wallet one.
    const result = validateSettlementSubmit({
      subscriptionStatus: status("prepay"),
      walletAddress: undefined,
      registeredWalletAddress: null,
      usdcAddress: undefined,
      routerAddress: undefined,
      isPaused: true,
      recipient: "not-an-address",
      amount: "0",
      hasPublicClient: false,
      chainId: 8453,
      railLoopHasRun: false,
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.message).toMatch(/active membership/i);
  });

  // ─── A missing router means two different things ───────────────────────
  //
  // The single old message ("try again in a moment") asserted transience for
  // both, so a member whose node was misconfigured retried forever on our
  // advice. The sync loop having ATTEMPTED is what separates them: a loop that
  // has run and still produced no contract state is being refused (Worker
  // unconfigured, or configured for another chain), which waiting cannot fix.
  it("missing router BEFORE the sync loop has run: transient wording", () => {
    const result = validateSettlementSubmit(
      validInput({ routerAddress: undefined, railLoopHasRun: false }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.message).toMatch(/try again in a moment/i);
    expect(result.message).not.toMatch(/operator/i);
  });

  it("missing router AFTER the sync loop has run: operator wording, no retry advice", () => {
    const result = validateSettlementSubmit(
      validInput({ routerAddress: undefined, railLoopHasRun: true }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.message).toMatch(/node operator/i);
    // The whole point: it must stop telling them to wait.
    expect(result.message).not.toMatch(/try again/i);
    expect(result.message).not.toMatch(/in a moment/i);
  });

  it("an ENTITLED member still gets the original guards, in the original order", () => {
    // The entitlement check must not have displaced or short-circuited the
    // existing chain. Walks it top to bottom, spoiling one field at a time.
    const entitled = status("current");
    const cases: Array<[Partial<SubmitGuardInput>, RegExp]> = [
      [{ walletAddress: undefined }, /Connect a wallet first/],
      [{ usdcAddress: undefined }, /USDC address not configured for chain 8453/],
      [{ routerAddress: undefined }, /Contract state not loaded yet/],
      [{ isPaused: true }, /Settlements are paused/],
      [{ recipient: "nope" }, /Recipient must be a 0x address/],
      [{ amount: "0" }, /Amount must be a positive USDC value/],
      [{ amount: "abc" }, /Amount must be a positive USDC value/],
      [{ hasPublicClient: false }, /Wallet RPC not available/],
    ];
    for (const [spoil, expected] of cases) {
      const result = validateSettlementSubmit(
        validInput({ subscriptionStatus: entitled, ...spoil }),
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.message).toMatch(expected);
    }
  });
});

describe("validateSettlementSubmit — derived values on success", () => {
  it("lowercases the recipient and returns parsed base units", () => {
    const result = validateSettlementSubmit(
      validInput({ recipient: "0x" + "AB".repeat(20), amount: "45000.00" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.recipientAddress).toBe("0x" + "ab".repeat(20));
    expect(result.amountUnits).toBe(45_000_000_000n);
  });

  // Catches USDC sent for good to an address with one wrong letter.
  it("refuses an address whose capitals don't fit, and takes one that has none to check", () => {
    const good = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
    const result = validateSettlementSubmit(validInput({ recipient: good.replace("b906", "b916") }));
    expect(result.ok).toBe(false);
    expect(result).not.toHaveProperty("recipientAddress");
    for (const recipient of [good, good.toLowerCase(), "0x" + good.slice(2).toUpperCase(), "0X" + good.slice(2)]) {
      expect(validateSettlementSubmit(validInput({ recipient }))).toMatchObject({ ok: true, recipientAddress: good.toLowerCase() });
    }
  });

  // Catches a bill "paid" to the member themselves, who pasted their own address: the elevator gets nothing.
  it("refuses the linked wallet's own address, however its letters are written, and takes one that only looks like it", () => {
    const own = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
    const from = { walletAddress: own, registeredWalletAddress: own.toLowerCase() };
    for (const recipient of [own, own.toLowerCase(), "0x" + own.slice(2).toUpperCase(), ` 0X${own.slice(2)} `]) {
      expect(validateSettlementSubmit(validInput({ ...from, recipient }))).toEqual({ ok: false, message: expect.stringMatching(/your own address.*Nothing was sent/) });
    }
    expect(validateSettlementSubmit(validInput({ ...from, recipient: own.toLowerCase().replace("b906", "b907") }))).toMatchObject({ ok: true });
  });

  it("trims surrounding whitespace from the recipient", () => {
    const result = validateSettlementSubmit(
      validInput({ recipient: `  ${RECIPIENT}  ` }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.recipientAddress).toBe(RECIPIENT);
  });

  it("passes through the validated usdc and router addresses", () => {
    // Returned so the component neither re-narrows nor re-derives them — the
    // reason there is no second `if (!x) return` in handleSubmit.
    const result = validateSettlementSubmit(validInput());
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.usdcAddress).toBe(USDC);
    expect(result.routerAddress).toBe(ROUTER);
  });

  it("accepts a sub-cent amount at full 6dp precision", () => {
    const result = validateSettlementSubmit(validInput({ amount: "0.000001" }));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.amountUnits).toBe(1n);
  });
});

// The connected account must be the SIWE-linked wallet. A send from another
// account moves real USDC from it, and /settlements (which lists only the
// linked wallet's settlements) never shows it, so it sits in Pending forever
// and invites a second send from the linked account.
describe("validateSettlementSubmit — the connected account is the linked wallet", () => {
  const LINKED = "0x" + "ab".repeat(20);

  it("refuses a connected account that is not the linked wallet, naming the one to select", () => {
    const result = validateSettlementSubmit(
      validInput({ walletAddress: "0x" + "cd".repeat(20), registeredWalletAddress: LINKED }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.message).toContain("0xabab…abab");
    expect(result).not.toHaveProperty("amountUnits");
  });

  it("permits the linked wallet whatever the address's letter case", () => {
    const result = validateSettlementSubmit(
      validInput({ walletAddress: LINKED.toUpperCase().replace("0X", "0x"), registeredWalletAddress: LINKED }),
    );
    expect(result.ok).toBe(true);
  });
});
