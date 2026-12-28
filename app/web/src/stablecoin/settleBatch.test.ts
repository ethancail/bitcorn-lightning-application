// guards: money, integrity, protocol
// Catches: a one-prompt payment that asks the wallet for anything but approve
// then settle of the same amount, all-or-nothing; a wallet error read as "safe
// to pay the other way" when it is not; a batch id kept as a transaction hash; and
// a payment that the member sped up in the wallet called unsent, and so paid twice.
//
// The request goes through viem's own sendCalls to a fake EIP-1193 wallet, so
// what is asserted is what a wallet receives, and the errors carry viem's real
// wrapping.

import { describe, expect, it } from "vitest";
import { createWalletClient, custom, decodeFunctionData, type Hex } from "viem";
import { base } from "viem/chains";
import { ERC20_ABI, SETTLEMENT_ROUTER_ABI } from "./contract";
import { buildSettleBatch, isBatchRefusal, readBatchResult } from "./settleBatch";

const WALLET = `0x${"a1".repeat(20)}` as const;
const USDC = `0x${"b2".repeat(20)}` as const;
const ROUTER = `0x${"c3".repeat(20)}` as const;
const SELLER = `0x${"d4".repeat(20)}` as const;
const REF = `0x${"e5".repeat(32)}` as const;
const AMOUNT = 1_234_567n;

function ask(answer: () => unknown) {
  const requests: Array<{ method: string; params: any }> = [];
  const client = createWalletClient({
    chain: base,
    transport: custom({
      request: async (r: { method: string; params: any }) => {
        requests.push(r);
        return answer();
      },
    }),
  });
  const { chainId: _chainId, ...request } = buildSettleBatch(base.id, {
    wallet: WALLET, usdc: USDC, router: ROUTER, recipient: SELLER, amountUnits: AMOUNT, tradeRef: REF,
  });
  return { requests, sent: client.sendCalls(request) };
}

describe("the request the wallet receives", () => {
  it("is exactly approve(router, amount) then settle(recipient, amount, ref), all-or-nothing, on the settlement chain", async () => {
    const { requests, sent } = ask(() => ({ id: "0x01" }));
    await sent;
    expect(requests.map((r) => r.method)).toEqual(["wallet_sendCalls"]);
    const [req] = requests[0].params;
    expect(req.atomicRequired).toBe(true);
    expect(req.from).toBe(WALLET);
    expect(Number(req.chainId)).toBe(base.id);
    expect(req.calls.map((c: any) => [c.to, c.value])).toEqual([[USDC, undefined], [ROUTER, undefined]]);
    const [approve, settle] = req.calls;
    const a = decodeFunctionData({ abi: ERC20_ABI, data: approve.data });
    const s = decodeFunctionData({ abi: SETTLEMENT_ROUTER_ABI, data: settle.data });
    expect([a.functionName, ...a.args!].map((x) => String(x).toLowerCase())).toEqual(["approve", ROUTER, String(AMOUNT)]);
    expect([s.functionName, ...s.args!].map((x) => String(x).toLowerCase())).toEqual(["settle", SELLER, String(AMOUNT), REF]);
  });
});

describe("which wallet errors allow the two-step flow", () => {
  const errorFor = (code: number) =>
    ask(() => { throw Object.assign(new Error("wallet said no"), { code }); }).sent.then(
      () => { throw new Error("expected a rejection"); },
      (err: unknown) => err,
    );

  it.each([
    ["the method is unknown", -32601],
    ["the member declined the account upgrade", 5750],
    ["it cannot be all-or-nothing", 5760],
  ])("permits: %s (%i)", async (_name, code) => {
    expect(isBatchRefusal(await errorFor(code))).toBe(true);
  });

  it.each([
    ["the member rejected the payment", 4001],
    ["an internal error, which may hide a sent payment", -32603],
  ])("refuses: %s (%i)", async (_name, code) => {
    expect(isBatchRefusal(await errorFor(code))).toBe(false);
  });
});

describe("the payment's own hash", () => {
  const hash = (c: string) => `0x${c.repeat(64)}` as Hex;
  const receipt = (transactionHash: Hex, address: string) => ({ transactionHash, logs: [{ address }] });

  it("is the transaction the router logged in, wherever it sits among the receipts", () => {
    const checksummed = ROUTER.toUpperCase().replace("0X", "0x");
    const answer = { statusCode: 200, receipts: [receipt(hash("1"), USDC), receipt(hash("2"), checksummed), receipt(hash("3"), USDC)] };
    expect(readBatchResult(answer, ROUTER)).toEqual({ status: "success", txHash: hash("2") });
  });

  // MetaMask answers 500 without a receipt for a payment that was sped up, and the faster one went.
  it("only a receipt that says it reverted proves that nothing was paid, whatever the status", () => {
    const with_ = (status: string) => [{ ...receipt(hash("1"), ROUTER), status }];
    expect(readBatchResult({ statusCode: 500, receipts: with_("reverted") }, ROUTER)).toEqual({ status: "failed" });
    for (const statusCode of [400, 500, 600]) expect(readBatchResult({ statusCode, receipts: [] }, ROUTER)).toEqual({ status: "unclear" });
    expect(readBatchResult({ statusCode: 500, receipts: with_("success") }, ROUTER)).toEqual({ status: "unclear" });
  });
});
