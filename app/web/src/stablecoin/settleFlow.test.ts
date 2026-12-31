// guards: money, trust, integrity, consent-text
// The settlement send path's money rules (settleFlow.ts): one run at a time, no
// wallet prompt for an unfunded send, no settle sent (or shown as sent) when it
// would revert, and a settle the page stopped waiting on is never lost or
// doubled. And the sanctions check: only a clear answer opens a wallet prompt.
// One refuse and one permit case per rule. "One request for both" catches a
// payment sent twice, once in the batch and once step by step. "A wallet with no
// ETH" catches a member charged MetaMask's USDC fee twice, or left without the
// USDC to pay it. "The contract's limits" catches a payment over a limit
// reaching a wallet prompt. "BitCorn's fee" catches a payment that brings them less
// than was typed because the rate has changed, or nobody could read it.
//
// What these do not cover: that SettlementForm passes its real wallet and RPC
// calls in. The form cannot be rendered with a wallet here; that coupling
// rests on tsc and reading, as submitGuard.test.ts notes for its guard.

import { describe, expect, it, vi } from "vitest";
import { BaseError, ContractFunctionRevertedError, parseAbi } from "viem";
import {
  GAS_TO_PAY_FOR,
  SETTLE_GAS_FLOOR,
  WALLET_FEE_RESERVE_UNITS,
  checkForBitcornWallet,
  createSettleRunner,
  type SettlePromptState,
  type SettleCalls,
  type SettleRequest,
} from "./settleFlow";
import { billFor } from "./amountTyped";
import { parseUsdcAmount } from "./contract";
import { aboutThisTry } from "./unclearTries";
import type { EnsureChainResult } from "./walletChain";

const REQ: SettleRequest = {
  amountUnits: 100_000_000n,
  feeBps: 25,
  walletName: "MetaMask",
  walletTakesFeeInUsdc: true,
  walletFeeShown: true,
};
const APPROVE_HASH = ("0x" + "a".repeat(64)) as `0x${string}`;
const SETTLE_HASH = ("0x" + "b".repeat(64)) as `0x${string}`;

const BATCH_ID = "0x" + "c".repeat(64);

/** viem's estimate error for a reverting call: the revert sits in the cause chain. */
function revertError() {
  return new BaseError("Contract function execution error", {
    cause: new ContractFunctionRevertedError({
      abi: parseAbi(["function settle(address,uint256,bytes32)"]),
      functionName: "settle",
      message: "execution reverted",
    }),
  });
}

/** A funded wallet on the right chain with the allowance already in place. */
function calls(over: Partial<SettleCalls> = {}): SettleCalls {
  return {
    screen: vi.fn().mockResolvedValue({ result: "clear", listed: null }),
    checkEarlier: vi.fn().mockResolvedValue(null),
    readFeeBps: vi.fn().mockResolvedValue(REQ.feeBps),
    readUsdcBalance: vi.fn().mockResolvedValue(500_000_000n),
    readEthBalance: vi.fn().mockResolvedValue(10n ** 15n),
    readGasPrice: vi.fn().mockResolvedValue(10n ** 7n),
    readPaymentLimit: vi.fn().mockResolvedValue(500_000_000_000n),
    readLeftToday: vi.fn().mockResolvedValue(2_000_000_000_000n),
    ensureChain: vi.fn().mockResolvedValue({ kind: "on_chain" }),
    readAllowance: vi.fn().mockResolvedValue(REQ.amountUnits),
    // A wallet that cannot do both in one request, unless a test says so.
    readBatchSupport: vi.fn().mockResolvedValue("unsupported"),
    batchWouldRevert: vi.fn().mockResolvedValue(false),
    chooseUpgrade: vi.fn().mockResolvedValue("one_request"),
    sendBatch: vi.fn().mockResolvedValue(BATCH_ID),
    waitForBatch: vi.fn().mockResolvedValue({ status: "success", txHash: SETTLE_HASH }),
    approve: vi.fn().mockResolvedValue(APPROVE_HASH),
    waitForReceipt: vi.fn().mockResolvedValue({ status: "success" }),
    estimateSettleGas: vi.fn().mockResolvedValue(90_000n),
    settle: vi.fn().mockResolvedValue(SETTLE_HASH),
    onSettleSent: vi.fn(),
    onPaymentAsked: vi.fn(),
    onPaymentEnd: vi.fn(),
    onProgress: vi.fn(),
    sleep: () => Promise.resolve(),
    ...over,
  };
}

/** No wallet prompt of any kind: no switch, no one request, no approve, no settle. */
function expectNoPrompt(c: SettleCalls) {
  expect(c.ensureChain).not.toHaveBeenCalled();
  expect(c.sendBatch).not.toHaveBeenCalled();
  expect(c.approve).not.toHaveBeenCalled();
  expect(c.settle).not.toHaveBeenCalled();
}

describe("one run at a time", () => {
  it("refuses: a second submit while the first is in flight starts no second switch, approve or settle", async () => {
    // Each network wait stays open until released, so both submits land while
    // the first is in flight, as a double click does.
    const releases: Array<() => void> = [];
    const c = calls({
      readAllowance: vi.fn().mockResolvedValue(0n),
      ensureChain: vi.fn(
        (): Promise<EnsureChainResult> =>
          new Promise((resolve) => releases.push(() => resolve({ kind: "on_chain" }))),
      ),
    });
    const runner = createSettleRunner();
    const first = runner.run(REQ, c);
    const second = runner.run(REQ, c); // the double click, same tick
    await vi.waitFor(() => expect(c.ensureChain).toHaveBeenCalled());
    releases.forEach((release) => release());
    expect(await second).toEqual({ kind: "busy" });
    expect(await first).toEqual({ kind: "submitted", txHash: SETTLE_HASH });
    expect(c.ensureChain).toHaveBeenCalledTimes(1);
    expect(c.approve).toHaveBeenCalledTimes(1);
    expect(c.settle).toHaveBeenCalledTimes(1);
  });

  it("permits: once a run has finished, the next submit runs, and the settle is recorded as sent", async () => {
    const runner = createSettleRunner();
    const c = calls();
    await runner.run(REQ, c);
    expect(await runner.run(REQ, c)).toEqual({ kind: "submitted", txHash: SETTLE_HASH });
    expect(c.settle).toHaveBeenCalledTimes(2);
    expect(c.onSettleSent).toHaveBeenCalledWith(SETTLE_HASH);
  });
});

// catches: a listed address, or one nobody could check, let through to the BitCorn wallet; and a listed one offered "Try again"
it("before the BitCorn wallet opens: only a clear answer goes on, and only an unanswered check is offered again", async () => {
  const after = (screen: () => Promise<any>) => checkForBitcornWallet(100n, { screen, readUsdcBalance: async () => 100n, readPaymentLimit: async () => 100n, readLeftToday: async () => 100n });
  expect(await after(async () => ({ result: "clear", listed: null }))).toBeNull();
  const refused = await Promise.all([
    after(async () => { throw new Error("no answer"); }), after(async () => ({ result: "unavailable", listed: null })),
    after(async () => ({ result: "listed", listed: "recipient" })), after(async () => ({ result: "listed", listed: "own_wallet" })),
  ]);
  expect(refused.map((r) => r && [r.kind, r.fix])).toEqual([["refused", "try_again"], ["refused", "try_again"], ["refused", "change_address"], ["refused", undefined]]);
});

// The permit case is every "submitted" above and below: their calls() is clear.
describe("sanctions, before any wallet prompt", () => {
  // Both payment paths. Catches a listed recipient reaching wallet_sendCalls, or
  // any read made before the check answers.
  it.each(["unsupported", "supported"] as const)(
    "refuses: a listed recipient, saying nothing was sent (one request for both: %s)",
    async (support) => {
      const c = calls({
        screen: vi.fn().mockResolvedValue({ result: "listed", listed: "recipient" }),
        readAllowance: vi.fn().mockResolvedValue(0n),
        readBatchSupport: vi.fn().mockResolvedValue(support),
      });
      const out = await createSettleRunner({ open: false }).run(REQ, c);
      expect(out.kind).toBe("refused");
      expect(out.kind === "refused" && out.message).toContain("Nothing was sent.");
      expectNoPrompt(c);
      for (const read of [c.readUsdcBalance, c.readEthBalance, c.readAllowance, c.readBatchSupport, c.batchWouldRevert]) {
        expect(read).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    ["the node has no current list", () => Promise.resolve({ result: "unavailable" as const, listed: null })],
    ["the check does not answer", () => Promise.reject(new Error("Failed to fetch"))],
  ])("refuses: %s (fails closed), saying nothing was sent", async (_name, screen) => {
    const c = calls({ screen });
    const out = await createSettleRunner().run(REQ, c);
    expect(out.kind).toBe("refused");
    expect(out.kind === "refused" && out.message).toContain("nothing was sent");
    expectNoPrompt(c);
  });
});

describe("funds, before any wallet prompt", () => {
  it("refuses: an amount above the wallet's USDC, with the balance shown", async () => {
    const c = calls({ readUsdcBalance: vi.fn().mockResolvedValue(12_500_000n) });
    const out = await createSettleRunner().run(REQ, c);
    expect(out.kind).toBe("refused");
    expect(out.kind === "refused" && out.message).toContain("12.50 USDC");
    expectNoPrompt(c);
  });

  it("permits: balance reads that fail let the send through (fail open)", async () => {
    const c = calls({
      readUsdcBalance: vi.fn().mockRejectedValue(new Error("rpc down")),
      readEthBalance: vi.fn().mockRejectedValue(new Error("rpc down")),
    });
    expect(await createSettleRunner().run(REQ, c)).toEqual({ kind: "submitted", txHash: SETTLE_HASH });
  });
});

describe("BitCorn's fee is the one the page showed", () => {
  it.each([
    ["it is another one now", () => Promise.resolve(30), { fix: "see_fee", feeBps: 30 }],
    ["it can't be read", () => Promise.reject(new Error("rpc down")), { fix: "try_again" }],
  ])("refuses, before any wallet prompt: %s", async (_name, readFeeBps, says) => {
    const c = calls({ readFeeBps });
    expect(await createSettleRunner().run(REQ, c)).toMatchObject({ kind: "refused", ...says, message: expect.stringContaining("No USDC was sent.") });
    expectNoPrompt(c);
  });

  // Each of the two ways has a wait of the member's own before the payment itself.
  it("refuses: it changed while the wallet was approving, or while the page explained the upgrade", async () => {
    let bps = 25;
    const later = <T,>(x: T) => vi.fn(async () => { bps = 30; return x; });
    const base = { readAllowance: vi.fn().mockResolvedValue(0n), readFeeBps: vi.fn(async () => bps) };
    const twoSteps = calls({ ...base, waitForReceipt: later({ status: "success" as const }) });
    expect(await createSettleRunner().run(REQ, twoSteps)).toMatchObject({ kind: "refused", fix: "see_fee", feeBps: 30 });
    expect(twoSteps.approve).toHaveBeenCalledTimes(1);
    bps = 25;
    const one = calls({ ...base, readBatchSupport: vi.fn().mockResolvedValue("ready"), chooseUpgrade: later("one_request" as const) });
    expect(await createSettleRunner({ open: false }).run(REQ, one)).toMatchObject({ kind: "refused", fix: "see_fee", feeBps: 30 });
    for (const c of [twoSteps, one]) expect([c.sendBatch, c.settle, c.onPaymentAsked].map((f) => vi.mocked(f).mock.calls.length)).toEqual([0, 0, 0]);
  });
});

// MetaMask then takes its fee in USDC, once for each confirmation.
describe("a wallet with no ETH", () => {
  const NEEDED = REQ.amountUnits + WALLET_FEE_RESERVE_UNITS;
  const noEth = (over: Partial<SettleCalls> = {}) =>
    calls({
      readEthBalance: vi.fn().mockResolvedValue(0n),
      readUsdcBalance: vi.fn().mockResolvedValue(NEEDED),
      readBatchSupport: vi.fn().mockResolvedValue("supported"),
      ...over,
    });
  const run = (c: SettleCalls, req: Partial<SettleRequest> = {}) =>
    createSettleRunner({ open: false }).run({ ...REQ, ...req }, c);

  it("permits: exactly the amount plus the reserve, as one request, even with the allowance in place", async () => {
    const c = noEth();
    expect(await run(c)).toEqual({ kind: "submitted", txHash: SETTLE_HASH });
    expect(c.sendBatch).toHaveBeenCalledTimes(1);
    expect(c.approve).not.toHaveBeenCalled();
    expect(c.settle).not.toHaveBeenCalled();
  });

  it.each([
    ["one unit short of the reserve", { readUsdcBalance: vi.fn().mockResolvedValue(NEEDED - 1n) }, {}],
    ["a USDC balance that can't be read", { readUsdcBalance: vi.fn().mockRejectedValue(new Error("rpc down")) }, {}],
    ["a wallet that can't take its fee in USDC", {}, { walletTakesFeeInUsdc: false }],
    ["a wallet fee the page has not shown", {}, { walletFeeShown: false }],
  ])("refuses, before any wallet prompt: %s", async (_name, over, req) => {
    const c = noEth(over);
    const out = await run(c, req);
    expect(out.kind === "refused" && out.message).toContain("Nothing was sent.");
    expectNoPrompt(c);
  });

  // Catches: "the most they can get" without one of the two fees, so that it is refused in its turn; also when what there is doesn't even cover the payment.
  it.each([100_100_000n, 40_000_000n])("not enough: the most they can get leaves room for both fees, and then goes through (%s)", async (has) => {
    const short = noEth({ readUsdcBalance: vi.fn().mockResolvedValue(has) });
    const out = await run(short);
    const most = parseUsdcAmount(/The most they can get is ([\d.]+) USDC/.exec((out as { message: string }).message)![1])!;
    const pays = billFor(most, REQ.feeBps, "what_they_get").pays;
    expect(await run(short, { amountUnits: pays })).toMatchObject({ kind: "submitted" });
    expect(await run(short, { amountUnits: billFor(most + 10_000n, REQ.feeBps, "what_they_get").pays })).toMatchObject({ kind: "refused", fix: "add_usdc" });
  });

  // Catches: a crumb of ETH taken for enough, so that MetaMask's fee in USDC comes as a surprise, or is charged twice.
  it("less ETH than a payment costs counts as none; just enough counts, and is asked nothing of", async () => {
    const enough = GAS_TO_PAY_FOR * 10n ** 7n;
    const less = noEth({ readEthBalance: vi.fn().mockResolvedValue(enough - 1n) });
    expect(await run(less, { walletFeeShown: false })).toMatchObject({ kind: "refused", fix: "see_wallet_fee" });
    expect(await run(less)).toMatchObject({ kind: "submitted" });
    expect([less.sendBatch, less.approve, less.settle].map((f) => vi.mocked(f).mock.calls.length)).toEqual([1, 0, 0]);
    const just = calls({ readEthBalance: vi.fn().mockResolvedValue(enough), readUsdcBalance: vi.fn().mockResolvedValue(REQ.amountUnits) });
    expect(await run(just, { walletFeeShown: false })).toMatchObject({ kind: "submitted" });
  });

  // The permit cases for the two-step path, with some ETH, are in "one request for both".
  it.each<[string, Partial<SettleCalls>]>([
    ["the wallet can't do one request", { readBatchSupport: vi.fn().mockResolvedValue("unsupported") }],
    ["the wallet refuses the one request", { sendBatch: vi.fn().mockRejectedValue(Object.assign(new Error("no"), { code: 5760 })) }],
    ["the upgrade notice answers two steps", {
      readBatchSupport: vi.fn().mockResolvedValue("ready"),
      chooseUpgrade: vi.fn().mockResolvedValue("two_steps"),
    }],
  ])("refuses the two-step path: %s", async (_name, over) => {
    const c = noEth(over);
    const out = await run(c);
    expect(out.kind === "refused" && out.message).toContain("Nothing was sent.");
    expect(c.approve).not.toHaveBeenCalled();
    expect(c.settle).not.toHaveBeenCalled();
  });
});

describe("the contract's limits, before any wallet prompt", () => {
  it.each(["readPaymentLimit", "readLeftToday"] as const)("refuses: one unit over %s", async (limit) => {
    const c = calls({ [limit]: vi.fn().mockResolvedValue(REQ.amountUnits - 1n) });
    const out = await createSettleRunner().run(REQ, c);
    expect(out.kind === "refused" && out.message).toContain("Nothing was sent.");
    expectNoPrompt(c);
  });

  it.each([
    ["an amount equal to both limits", () => Promise.resolve(REQ.amountUnits)],
    ["limits that can't be read (the simulation still guards)", () => Promise.reject(new Error("rpc down"))],
  ])("permits: %s", async (_name, read) => {
    const c = calls({ readPaymentLimit: read, readLeftToday: read });
    expect((await createSettleRunner().run(REQ, c)).kind).toBe("submitted");
  });
});

describe("no settle that would revert", () => {
  it("refuses: allowance already in place and the estimate reverts, so nothing is sent or recorded", async () => {
    const c = calls({ estimateSettleGas: vi.fn().mockRejectedValue(revertError()) });
    const out = await createSettleRunner().run(REQ, c);
    expect(out.kind).toBe("refused");
    expect(c.settle).not.toHaveBeenCalled();
    expect(c.onSettleSent).not.toHaveBeenCalled();
  });

  it("refuses: an approve cancelled from the wallet is not followed by a settle", async () => {
    const c = calls({
      readAllowance: vi.fn().mockResolvedValue(0n),
      waitForReceipt: vi.fn().mockResolvedValue({ status: "cancelled" }),
    });
    const out = await createSettleRunner().run(REQ, c);
    expect(out.kind).toBe("refused");
    expect(c.settle).not.toHaveBeenCalled();
  });

  it("permits: straight after an approve, a node that has not seen it yet still gets the settle, at the gas floor", async () => {
    // The race kept from before: the estimate reverts on every retry and the
    // allowance re-read on that node is still short.
    const c = calls({
      readAllowance: vi.fn().mockResolvedValue(0n),
      estimateSettleGas: vi.fn().mockRejectedValue(revertError()),
    });
    expect(await createSettleRunner().run(REQ, c)).toEqual({ kind: "submitted", txHash: SETTLE_HASH });
    expect(c.settle).toHaveBeenCalledWith(SETTLE_GAS_FLOOR);
  });

  // Catches: an allowance the member lowered in MetaMask taken for a server that is behind, and a payment that must fail sent.
  it.each([
    ["the trial run fails", revertError()],
    ["the trial run can't be made", new Error("rpc down")],
  ])("refuses: the allowance is another one than before the approval, and too low; %s", async (_name, trial) => {
    const c = calls({
      readAllowance: vi.fn().mockResolvedValueOnce(0n).mockResolvedValue(REQ.amountUnits - 1n),
      estimateSettleGas: vi.fn().mockRejectedValue(trial),
    });
    expect(await createSettleRunner().run(REQ, c)).toEqual({ kind: "refused", message: expect.stringMatching(/allowed less.*Nothing was sent\./) });
    expect([c.settle, c.onPaymentAsked].map((f) => vi.mocked(f).mock.calls.length)).toEqual([0, 0]);
  });
});

describe("a settle the page stopped waiting on", () => {
  /** A settle prompt that stays open until the test answers it. */
  function parkedSettle() {
    let answer!: { confirm: (h: `0x${string}`) => void; reject: () => void };
    const settle = vi.fn(
      (): Promise<`0x${string}`> =>
        new Promise((resolve, reject) => {
          answer = { confirm: resolve, reject: () => reject(new Error("User rejected the request.")) };
        }),
    );
    return { settle, answer: () => answer };
  }

  it("permits: the member confirms in the wallet after Cancel, and the settle is still recorded", async () => {
    const prompt: SettlePromptState = { open: false };
    const runner = createSettleRunner(prompt);
    const parked = parkedSettle();
    const c = calls({ settle: parked.settle });
    const run = runner.run(REQ, c);
    await vi.waitFor(() => expect(parked.settle).toHaveBeenCalled());
    runner.cancel();
    expect((await run).kind).toBe("abandoned");
    expect(c.onSettleSent).not.toHaveBeenCalled();
    parked.answer().confirm(SETTLE_HASH); // the late answer
    await vi.waitFor(() => expect(c.onSettleSent).toHaveBeenCalledWith(SETTLE_HASH));
  });

  it("refuses: no second settle prompt while the abandoned one is still open in the wallet", async () => {
    const prompt: SettlePromptState = { open: false };
    const parked = parkedSettle();
    const first = createSettleRunner(prompt);
    const c = calls({ settle: parked.settle });
    const run = first.run(REQ, c);
    await vi.waitFor(() => expect(parked.settle).toHaveBeenCalled());
    first.cancel();
    await run;
    // A new form (a new runner) on the same page, same prompt state.
    const again = calls();
    const out = await createSettleRunner(prompt).run(REQ, again);
    expect(out.kind).toBe("refused");
    expect(again.ensureChain).not.toHaveBeenCalled();
    expect(again.settle).not.toHaveBeenCalled();
    // Once the wallet answers (here: the member rejects it), sending works again.
    parked.answer().reject();
    await vi.waitFor(() => expect(prompt.open).toBe(false));
    expect((await createSettleRunner(prompt).run(REQ, again)).kind).toBe("submitted");
  });
});

describe("nothing waits forever", () => {
  it("a network-switch prompt the wallet never answers ends the run at the time limit, with no approve or settle", async () => {
    const c = calls({
      readAllowance: vi.fn().mockResolvedValue(0n),
      ensureChain: vi.fn((): Promise<EnsureChainResult> => new Promise(() => {})),
      promptTimeoutMs: 10,
    });
    const out = await createSettleRunner({ open: false }).run(REQ, c);
    expect(out.kind).toBe("abandoned");
    expect(c.approve).not.toHaveBeenCalled();
    expect(c.settle).not.toHaveBeenCalled();
  });
});

describe("one request for both", () => {
  const batching = (over: Partial<SettleCalls> = {}) =>
    calls({
      readAllowance: vi.fn().mockResolvedValue(0n),
      readBatchSupport: vi.fn().mockResolvedValue("supported"),
      ...over,
    });
  const walletError = (code: number) => Object.assign(new Error("wallet error"), { code });

  it("permits: one request and no other write, recorded under the settle's hash, not the batch id", async () => {
    const c = batching();
    expect(await createSettleRunner({ open: false }).run(REQ, c)).toEqual({ kind: "submitted", txHash: SETTLE_HASH });
    expect(c.sendBatch).toHaveBeenCalledTimes(1);
    expect(c.approve).not.toHaveBeenCalled();
    expect(c.settle).not.toHaveBeenCalled();
    expect(vi.mocked(c.onSettleSent).mock.calls).toEqual([[SETTLE_HASH]]);
  });

  it("permits: a wallet that refuses the request itself gets the two steps, once each", async () => {
    const c = batching({ sendBatch: vi.fn().mockRejectedValue(walletError(5760)) });
    expect(await createSettleRunner({ open: false }).run(REQ, c)).toEqual({ kind: "submitted", txHash: SETTLE_HASH });
    expect(c.sendBatch).toHaveBeenCalledTimes(1);
    expect(c.approve).toHaveBeenCalledTimes(1);
    expect(c.settle).toHaveBeenCalledTimes(1);
  });

  it("refuses: an error that may hide a sent payment is not followed by the two steps", async () => {
    const c = batching({ sendBatch: vi.fn().mockRejectedValue(walletError(-32603)) });
    expect((await createSettleRunner({ open: false }).run(REQ, c)).kind).toBe("abandoned");
    expect(c.approve).not.toHaveBeenCalled();
    expect(c.settle).not.toHaveBeenCalled();
  });

  it("refuses: once confirmed in the wallet, Cancel does not allow a second payment, and the result is still recorded", async () => {
    let finish!: (r: { status: "success"; txHash: `0x${string}` }) => void;
    const prompt: SettlePromptState = { open: false };
    const c = batching({ waitForBatch: vi.fn(() => new Promise<never>((resolve) => { finish = resolve as never; })) });
    const runner = createSettleRunner(prompt);
    const run = runner.run(REQ, c);
    await vi.waitFor(() => expect(c.onProgress).toHaveBeenCalledWith({ kind: "paying", sent: true }));
    runner.cancel();
    expect((await run).kind).toBe("abandoned");

    const again = batching();
    expect((await createSettleRunner(prompt).run(REQ, again)).kind).toBe("refused");
    expect(again.sendBatch).not.toHaveBeenCalled();

    finish({ status: "success", txHash: SETTLE_HASH });
    await vi.waitFor(() => expect(c.onSettleSent).toHaveBeenCalledWith(SETTLE_HASH));
    expect((await createSettleRunner(prompt).run(REQ, again)).kind).toBe("submitted");
  });

  it("refuses: a wallet that cannot report the result leaves sending blocked, not open to a second payment", async () => {
    const prompt: SettlePromptState = { open: false };
    const c = batching({ waitForBatch: vi.fn().mockRejectedValue(new Error("unknown bundle")) });
    expect((await createSettleRunner(prompt).run(REQ, c)).kind).toBe("abandoned");
    expect(c.settle).not.toHaveBeenCalled();
    expect((await createSettleRunner(prompt).run(REQ, batching())).kind).toBe("refused");
  });

  it("refuses: a batch that would revert is not sent, and one that failed is not recorded as paid", async () => {
    const reverting = batching({ batchWouldRevert: vi.fn().mockResolvedValue(true) });
    expect((await createSettleRunner({ open: false }).run(REQ, reverting)).kind).toBe("refused");
    expect(reverting.sendBatch).not.toHaveBeenCalled();
    expect(reverting.approve).not.toHaveBeenCalled();

    const failed = batching({ waitForBatch: vi.fn().mockResolvedValue({ status: "failed" }) });
    expect((await createSettleRunner({ open: false }).run(REQ, failed)).kind).toBe("refused");
    expect(failed.onSettleSent).not.toHaveBeenCalled();
  });

  it("an account upgrade is asked for only after the member agrees in the page", async () => {
    const c = batching({
      readBatchSupport: vi.fn().mockResolvedValue("ready"),
      chooseUpgrade: vi.fn().mockResolvedValue("two_steps"),
    });
    expect((await createSettleRunner({ open: false }).run(REQ, c)).kind).toBe("submitted");
    expect(c.sendBatch).not.toHaveBeenCalled();
    expect(c.settle).toHaveBeenCalledTimes(1);
  });
});

// Both ways to pay. Catches the page saying a payment didn't go when it may have.
describe("after the wallet was asked for the payment", () => {
  const ways = [
    ["two steps", (send: () => Promise<never>) => calls({ settle: vi.fn(send) })],
    ["one request", (send: () => Promise<never>) =>
      calls({ readAllowance: vi.fn().mockResolvedValue(0n), readBatchSupport: vi.fn().mockResolvedValue("supported"), sendBatch: vi.fn(send) })],
  ] as const;
  const fails = (code: number) => () => Promise.reject(Object.assign(new Error("wallet error"), { code }));

  it.each(ways)("refuses to call it unsent: an error that doesn't say so may hide a payment (%s)", async (_way, make) => {
    for (const [code, end] of [[-32603, "unclear"], [-32002, "not_taken"]] as const) {
      const c = make(fails(code));
      expect(await createSettleRunner({ open: false }).run(REQ, c)).toMatchObject({ kind: "abandoned", mayBeSent: end === "unclear" });
      expect(c.onPaymentAsked).toHaveBeenCalledTimes(1);
      expect(vi.mocked(c.onPaymentEnd).mock.calls).toEqual([[end]]);
    }
  });

  // Catches: a payment that MetaMask's relayer may still have, cleared by the wallet's own count of transactions (unclearTries.ts), and so paid twice.
  it("only a plain payment from a wallet that can't take its fee in USDC is one the wallet can only have sent itself", async () => {
    const alone = async (walletTakesFeeInUsdc: boolean, over: Partial<SettleCalls> = {}) => {
      const c = calls({ readEthBalance: vi.fn().mockResolvedValue(10n ** 18n), ...over }); // plenty of ETH
      await createSettleRunner({ open: false }).run({ ...REQ, walletTakesFeeInUsdc }, c);
      return vi.mocked(c.onPaymentAsked).mock.calls;
    };
    const inOneRequest = { readAllowance: vi.fn().mockResolvedValue(0n), readBatchSupport: vi.fn().mockResolvedValue("supported") };
    expect(await alone(true)).toEqual([[false]]); // MetaMask, whatever its ETH
    expect(await alone(false)).toEqual([[true]]);
    expect(await alone(false, inOneRequest)).toEqual([[false]]);
  });

  it.each(ways)("permits: the member's own no is certain (%s)", async (_way, make) => {
    const c = make(fails(4001));
    await expect(createSettleRunner({ open: false }).run(REQ, c)).rejects.toMatchObject({ code: 4001 });
    expect(vi.mocked(c.onPaymentEnd).mock.calls).toEqual([["not_sent"]]);
  });

  // Catches a second payment for one that may have gone, or that the list has by now.
  it.each(ways)("refuses: no wallet prompt while an earlier try may have gone, no payment once it is in the list (%s)", async (_way, make) => {
    const held = make(fails(4001));
    held.checkEarlier = vi.fn().mockResolvedValue({ kind: "ask" });
    expect(await createSettleRunner({ open: false }).run(REQ, held)).toEqual({ kind: "held", hold: { kind: "ask" } });
    expectNoPrompt(held);

    const listed = make(fails(4001));
    listed.checkEarlier = vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ kind: "went" });
    expect((await createSettleRunner({ open: false }).run(REQ, listed)).kind).toBe("refused");
    expect(listed.sendBatch).not.toHaveBeenCalled();
    expect(listed.settle).not.toHaveBeenCalled();
    expect(listed.onPaymentAsked).not.toHaveBeenCalled();
  });

  it("no refusal, reworded for a page where an earlier try may have gone, denies that try", async () => {
    const batch = { readAllowance: vi.fn().mockResolvedValue(0n), readBatchSupport: vi.fn().mockResolvedValue("supported") };
    const refusals: Partial<SettleCalls>[] = [
      { screen: vi.fn().mockResolvedValue({ result: "listed", listed: "recipient" }) },
      { screen: vi.fn().mockRejectedValue(new Error("down")) },
      { readUsdcBalance: vi.fn().mockResolvedValue(1n) },
      { readEthBalance: vi.fn().mockResolvedValue(0n) },
      { ensureChain: vi.fn((): Promise<EnsureChainResult> => new Promise(() => {})), promptTimeoutMs: 1 },
      { estimateSettleGas: vi.fn().mockRejectedValue(revertError()) },
      { readAllowance: vi.fn().mockResolvedValue(0n), waitForReceipt: vi.fn().mockResolvedValue({ status: "cancelled" }) },
      { readAllowance: vi.fn().mockResolvedValue(0n), waitForReceipt: vi.fn().mockResolvedValue({ status: "reverted" }) },
      { ...batch, waitForBatch: vi.fn().mockResolvedValue({ status: "failed" }) },
    ];
    for (const over of refusals) {
      const out = await createSettleRunner({ open: false }).run(REQ, calls(over));
      const message = "message" in out ? out.message : "";
      expect(message).toMatch(/was (not )?sent/i); // certain, so the page says so
      expect(aboutThisTry(message)).not.toMatch(/(nothing|no usdc|it) was (not )?sent|settlement didn't go/i);
    }
  });
});
