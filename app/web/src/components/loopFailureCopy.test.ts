// guards: consent-text
// drive-mode P2 item 7 (R18(12)): every value failure_reason can hold gives a
// member-facing sentence, and what each sentence says happened to the money
// ("nothing was sent", "the amount stayed", "may have left") is what loopd's
// source supports. The money claims are checked against loopd's source in the
// module header.

import { describe, it, expect } from "vitest";
import { loopFailureSentence, type SwapDirection } from "./loopFailureCopy";

// The values each direction can produce (loopd's per loopout.go / loopin.go,
// mapped at loopd/swapclient_server.go:350-375), and Bitcorn's own.
const LOOPD: Record<SwapDirection, string[]> = {
  loop_out: [
    "FAILURE_REASON_OFFCHAIN",
    "FAILURE_REASON_TIMEOUT",
    "FAILURE_REASON_SWEEP_TIMEOUT",
    "FAILURE_REASON_INSUFFICIENT_VALUE",
    "FAILURE_REASON_TEMPORARY",
  ],
  loop_in: [
    "FAILURE_REASON_TIMEOUT",
    "FAILURE_REASON_TEMPORARY",
    "FAILURE_REASON_INCORRECT_AMOUNT",
    "FAILURE_REASON_ABANDONED",
    "FAILURE_REASON_INSUFFICIENT_CONFIRMED_BALANCE",
    "FAILURE_REASON_INCORRECT_HTLC_AMT_SWEPT",
  ],
};
const BITCORN = [
  "Quote expired",
  "interrupted",
  "outcome_unknown",
  "requote_required",
  "fee_rate_over_quote",
  "miner_fee_unknown",
  "Loop state: FAILED",
];

for (const direction of ["loop_out", "loop_in"] as const) {
  describe(`${direction}: every value is recognised`, () => {
    const values = [...LOOPD[direction], ...BITCORN];

    it("no sentence is the generic one (each value is recognised)", () => {
      const generic = loopFailureSentence("something nobody wrote", direction);
      for (const v of values) expect(loopFailureSentence(v, direction), v).not.toBe(generic);
    });
  });
}

describe("the money claims, as loopd's source supports them", () => {
  it("Withdraw OFFCHAIN: the amount stayed, the prepay may not (loopout.go:1059-1060)", () => {
    const s = loopFailureSentence("FAILURE_REASON_OFFCHAIN", "loop_out");
    expect(s).toContain("The amount stayed in your connection, but the prepay may not come back.");
    expect(s).not.toMatch(/nothing left/i);
  });

  it("once LND has said whether the prepay was paid, the sentence says that instead", () => {
    const s = (lost: number) => loopFailureSentence("FAILURE_REASON_TIMEOUT", "loop_out", false, lost);
    expect(s(30_000)).toContain("The amount stayed in your connection, but the prepay of 30,000 sats is lost.");
    expect(s(0)).toContain("The amount stayed in your connection. ");
    expect(s(0)).not.toContain("prepay");
  });

  it("Withdraw SWEEP_TIMEOUT is the one that may have lost the amount (loopout.go:623-629)", () => {
    expect(loopFailureSentence("FAILURE_REASON_SWEEP_TIMEOUT", "loop_out")).toContain(
      "The amount may have left your connection without reaching your wallet",
    );
  });

  it("Top Up INSUFFICIENT_CONFIRMED_BALANCE sent nothing (loopin.go:801-815)", () => {
    expect(loopFailureSentence("FAILURE_REASON_INSUFFICIENT_CONFIRMED_BALANCE", "loop_in")).toContain("nothing was sent");
  });

  it("the pre-initiation refusals sent nothing (swapService.ts:200-252)", () => {
    for (const v of ["requote_required", "fee_rate_over_quote", "miner_fee_unknown", "Quote expired"]) {
      expect(loopFailureSentence(v, "loop_out"), v).toContain("nothing was sent");
    }
  });
});

describe("a swap that may be running", () => {
  it("never reads as failed or not sent, and warns against starting another while it is checked", () => {
    for (const direction of ["loop_out", "loop_in"] as const) {
      for (const reason of ["outcome_unknown", "interrupted"]) {
        const now = loopFailureSentence(reason, direction, true);
        expect(now).toMatch(/Don't start another one/);
        for (const s of [now, loopFailureSentence(reason, direction)]) expect(s).not.toMatch(/nothing was sent|failed|didn't go through/i);
      }
    }
  });
});

describe("unknown or missing values", () => {
  it("get the generic sentence, which makes no claim about the money", () => {
    for (const v of [null, "", "lnd: unable to route", "FAILURE_REASON_OFFCHAIN" /* never a Top Up reason */]) {
      const s = loopFailureSentence(v, "loop_in");
      expect(s).toBe("The top-up didn't go through. Check your balances before trying again.");
    }
    expect(loopFailureSentence("connect ECONNREFUSED", "loop_out")).toBe(
      "The withdrawal didn't go through. Check your balances before trying again.",
    );
  });
});
