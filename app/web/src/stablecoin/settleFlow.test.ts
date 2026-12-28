// guards: money, trust, integrity, consent-text
// The settlement send path's money rules (settleFlow.ts): one run at a time, no
// wallet prompt for an unfunded send, no settle sent (or shown as sent) when it
// would revert, and a settle the page stopped waiting on is never lost or
// doubled. And the sanctions check: only a clear answer opens a wallet prompt.
// One refuse and one permit case per rule. "One request for both" catches a
// payment sent twice, once in the batch and once step by step.
//
// What these do not cover: that SettlementForm passes its real wallet and RPC
// calls in. The form cannot be rendered with a wallet here; that coupling
// rests on tsc and reading, as submitGuard.test.ts notes for its guard.

import { describe, expect, it, vi } from "vitest";
import { BaseError, ContractFunctionRevertedError, parseAbi } from "viem";
import {
  SETTLE_GAS_FLOOR,
  createSettleRunner,
  type SettlePromptState,
  type SettleCalls,
  type SettleRequest,
} from "./settleFlow";
import { aboutThisTry } from "./unclearTries";
import type { EnsureChainResult } from "./walletChain";

const REQ: SettleRequest = { amountUnits: 100_000_000n, chainLabel: "Base", walletName: "MetaMask" };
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
    readUsdcBalance: vi.fn().mockResolvedValue(500_000_000n),
    readEthBalance: vi.fn().mockResolvedValue(10n ** 15n),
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

  it("refuses: no ETH for gas", async () => {
    const c = calls({ readEthBalance: vi.fn().mockResolvedValue(0n) });
    const out = await createSettleRunner().run(REQ, c);
    expect(out.kind).toBe("refused");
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
