// guards: money
// The settlement send path's money rules (settleFlow.ts): one run at a time, no
// wallet prompt for an unfunded send, and no settle sent (or shown as sent)
// when it would revert. One refuse and one permit case per rule.
//
// What these do not cover: that SettlementForm passes its real wallet and RPC
// calls in. The form cannot be rendered with a wallet here; that coupling
// rests on tsc and reading, as submitGuard.test.ts notes for its guard.

import { describe, expect, it, vi } from "vitest";
import { BaseError, ContractFunctionRevertedError, parseAbi } from "viem";
import {
  SETTLE_GAS_FLOOR,
  createSettleRunner,
  type SettleCalls,
  type SettleRequest,
} from "./settleFlow";
import type { EnsureChainResult } from "./walletChain";

const REQ: SettleRequest = { amountUnits: 100_000_000n, chainLabel: "Base" };
const APPROVE_HASH = ("0x" + "a".repeat(64)) as `0x${string}`;
const SETTLE_HASH = ("0x" + "b".repeat(64)) as `0x${string}`;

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
    readUsdcBalance: vi.fn().mockResolvedValue(500_000_000n),
    readEthBalance: vi.fn().mockResolvedValue(10n ** 15n),
    ensureChain: vi.fn().mockResolvedValue({ kind: "on_chain" }),
    readAllowance: vi.fn().mockResolvedValue(REQ.amountUnits),
    approve: vi.fn().mockResolvedValue(APPROVE_HASH),
    waitForReceipt: vi.fn().mockResolvedValue({ status: "success" }),
    estimateSettleGas: vi.fn().mockResolvedValue(90_000n),
    settle: vi.fn().mockResolvedValue(SETTLE_HASH),
    onSettleSent: vi.fn(),
    onProgress: vi.fn(),
    sleep: () => Promise.resolve(),
    ...over,
  };
}

/** No wallet prompt of any kind: no switch, no approve, no settle. */
function expectNoPrompt(c: SettleCalls) {
  expect(c.ensureChain).not.toHaveBeenCalled();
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
