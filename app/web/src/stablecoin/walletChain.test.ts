// guards: trust, money, logic
// catches: viem's wrong-network error missed when wrapped; a switch that worked refused because the chain was read too early
//
// The wallet link (trust: which wallet a member's settlements are tied to) and
// the settlement submit (money) both call ensureWalletOnChain before the
// challenge request or the first write. The components cannot be rendered here
// (no @testing-library/react in this package); that both call it above those
// steps is checked by reading, as submitGuard.test.ts notes for its guard.

import { afterEach, describe, expect, it, vi } from "vitest";
import { BaseError, ChainMismatchError, UserRejectedRequestError } from "viem";
import { base } from "viem/chains";
import { ConnectorChainMismatchError } from "wagmi";
import { ensureWalletOnChain, isChainMismatchError } from "./walletChain";

const BASE = 8453;
const ETHEREUM = 1;

describe("ensureWalletOnChain", () => {
  it("refuses: the wallet is still on Ethereum after a refused switch", async () => {
    const switchChain = vi.fn().mockRejectedValue(new UserRejectedRequestError(new Error("rejected")));
    const result = await ensureWalletOnChain({
      targetChainId: BASE,
      readChainId: async () => ETHEREUM,
      switchChain,
    });
    expect(switchChain).toHaveBeenCalledWith(BASE);
    expect(result).toMatchObject({ kind: "wrong_chain", walletChainId: ETHEREUM });
  });

  it("permits: the wallet started on Ethereum and the switch moved it to Base", async () => {
    let walletChain = ETHEREUM;
    const result = await ensureWalletOnChain({
      targetChainId: BASE,
      readChainId: async () => walletChain,
      switchChain: async (id) => {
        walletChain = id;
      },
    });
    expect(result).toEqual({ kind: "on_chain" });
  });

  describe("after a switch the wallet accepted", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    // Jake, 2026-12-21: MetaMask approved the switch, but eth_chainId read
    // right after still said Ethereum.
    it("permits: the wallet reads Ethereum just after the switch, then Base", async () => {
      vi.useFakeTimers();
      const reads = [ETHEREUM, ETHEREUM, ETHEREUM, BASE];
      const pending = ensureWalletOnChain({
        targetChainId: BASE,
        readChainId: async () => reads.shift() ?? BASE,
        switchChain: async () => undefined,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await pending).toEqual({ kind: "on_chain" });
    });

    it("refuses: the wallet still reads Ethereum when the wait ends", async () => {
      vi.useFakeTimers();
      const pending = ensureWalletOnChain({
        targetChainId: BASE,
        readChainId: async () => ETHEREUM,
        switchChain: async () => undefined,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await pending).toEqual({ kind: "wrong_chain", walletChainId: ETHEREUM });
    });
  });
});

describe("isChainMismatchError", () => {
  it("recognises wagmi's and viem's wrong-network errors, viem's when wrapped, and nothing else", () => {
    expect(isChainMismatchError(new ConnectorChainMismatchError({ connectionChainId: BASE, connectorChainId: ETHEREUM }))).toBe(true);
    const wrapped = new BaseError("Contract call failed", {
      cause: new ChainMismatchError({ chain: base, currentChainId: ETHEREUM }),
    });
    expect(isChainMismatchError(wrapped)).toBe(true);
    expect(isChainMismatchError(new UserRejectedRequestError(new Error("rejected")))).toBe(false);
  });
});
