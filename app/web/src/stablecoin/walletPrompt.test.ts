// guards: logic
// catches: a wallet refusal or "request already pending" missed when viem wraps it, so the raw text shows
//
// viem and wagmi wrap the wallet's own error (code 4001 or -32002) inside their
// errors; the code sits on an error in the cause chain, not on the one thrown.

import { describe, expect, it } from "vitest";
import { BaseError, ResourceUnavailableRpcError, UserRejectedRequestError } from "viem";
import { walletErrorKind } from "./walletPrompt";

describe("walletErrorKind", () => {
  it("finds a refusal and a pending request through viem's wrapping, and nothing else", () => {
    const wrappedRefusal = new BaseError("Contract function execution error", {
      cause: new UserRejectedRequestError(new Error("User rejected the request.")),
    });
    expect(walletErrorKind(wrappedRefusal)).toBe("rejected");
    expect(walletErrorKind({ code: 4001, message: "User rejected the request." })).toBe("rejected");
    const wrappedPending = new BaseError("Connection failed", {
      cause: new ResourceUnavailableRpcError(new Error("Request already pending")),
    });
    expect(walletErrorKind(wrappedPending)).toBe("pending");
    expect(walletErrorKind(new Error("execution reverted"))).toBe("other");
  });
});
