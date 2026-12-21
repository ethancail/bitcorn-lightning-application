// guards: trust, money, logic
// catches: viem's wrong-network error missed when wrapped, so the member sees raw connector text
//
// The wallet link (trust: which wallet a member's settlements are tied to) and
// the settlement submit (money) both call ensureWalletOnChain before the
// challenge request or the first write. The components cannot be rendered here
// (no @testing-library/react in this package); that both call it above those
// steps is checked by reading, as submitGuard.test.ts notes for its guard.

import { describe, expect, it, vi } from "vitest";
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
