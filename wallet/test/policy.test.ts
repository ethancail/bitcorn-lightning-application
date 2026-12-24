// guards: money, trust, protocol
// catches: signing or paying for anything that isn't one of the five actions, shown in full
import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeFunctionData, maxUint256, pad, parseAbi, toHex, type Address, type Hex } from "viem";
import { checkOperation, isWhole, toRemove, type Wallet } from "../src/account.ts";
import { assertChain, networkFor, ROUTER, USDC, usdcAbi, walletAbi } from "../src/config.ts";
import { Failure } from "../src/failure.ts";
import { build, describe, describeLink, Refused, walletAddress, type Action } from "../src/policy.ts";
import { LIMITS } from "../server/limits.ts";
import { loadSiwe } from "../local/siwe.ts";

const STARTER: Address = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
// What the live factory's getAddress() answers for this starter, read 2026-12-22.
const ME: Address = "0x4f604E26c139DaC04cDf58F973149B8e27644215";
const BOB: Address = "0x1111111111111111111111111111111111111111";
const EVE: Address = "0x2222222222222222222222222222222222222222";
const [KEY_A, KEY_B, LOST] = ["aa", "bb", "cc"].map((x) => `0x${x.repeat(64)}` as Hex);
const PAY: Action = { kind: "pay", recipient: BOB, amount: 5_000_000n, tradeRef: `0x${"ab".repeat(32)}` };

test("each of the five actions reads back from its own bytes as itself", () => {
  const actions: Action[] = [
    { kind: "create", starter: STARTER, passkey: KEY_A, backup: null },
    { kind: "create", starter: STARTER, passkey: KEY_A, backup: KEY_B },
    PAY,
    { kind: "send", recipient: BOB, amount: 1n },
    { kind: "finish", starter: STARTER, passkey: KEY_A, backup: KEY_B },
    { kind: "recover", passkey: KEY_A, removed: [] },
    // Every key but the words, in one operation: passkeys, and an address a thief may have put on.
    { kind: "recover", passkey: KEY_A, removed: [{ index: 1n, owner: LOST }, { index: 2n, owner: KEY_B }, { index: 5n, owner: pad(EVE) }] },
  ];
  assert.equal(walletAddress(STARTER), ME);
  for (const a of actions) assert.deepEqual(describe(build(a, ME)), a);
});

test("anything else is refused", () => {
  const batch = (...calls: { target: Address; value?: bigint; data: Hex }[]) =>
    ({ sender: ME, initCode: "0x" as Hex, callData: encodeFunctionData({ abi: walletAbi, functionName: "executeBatch", args: [calls.map((c) => ({ value: 0n, ...c }))] }) });
  const usdc = (functionName: "approve" | "transfer", to: Address, amount: bigint) => ({ target: USDC, data: encodeFunctionData({ abi: usdcAbi, functionName, args: [to, amount] }) });
  const add = (target: Address, k: Hex) => ({ target, data: encodeFunctionData({ abi: walletAbi, functionName: "addOwnerPublicKey", args: [`0x${k.slice(2, 66)}`, `0x${k.slice(66)}`] }) });
  const remove = (owner: Hex) => ({ target: ME, data: encodeFunctionData({ abi: walletAbi, functionName: "removeOwnerAtIndex", args: [0n, owner] }) });
  const settle = { target: ROUTER, data: encodeFunctionData({ abi: parseAbi(["function settle(address,uint256,bytes32)"]), args: [BOB, 5_000_000n, `0x${"ab".repeat(32)}`] }) };
  const pay = build(PAY, ME);
  const create = build({ kind: "create", starter: STARTER, passkey: KEY_A, backup: KEY_B }, ME);
  const cases: Record<string, Parameters<typeof describe>[0]> = {
    "the payment batch rebuilt by hand, plus a third call": batch(usdc("approve", ROUTER, 5_000_000n), settle, usdc("transfer", EVE, 1n)),
    "an approval larger than the payment": batch(usdc("approve", ROUTER, maxUint256), settle),
    "an approval to someone else": batch(usdc("approve", EVE, 5_000_000n), settle),
    "ETH along with it": batch({ ...usdc("transfer", BOB, 1n), value: 1n }),
    "bytes after the end": { ...pay, callData: `${pay.callData}00` },
    "a token that isn't USDC": batch({ ...usdc("transfer", BOB, 1n), target: EVE }),
    "nothing at all": batch(usdc("transfer", BOB, 0n)),
    "USDC to the USDC contract, where it is lost": batch(usdc("transfer", USDC, 1n)),
    "a new key on someone else's wallet": batch(add(EVE, KEY_A)),
    "taking the recovery words off": batch(add(ME, KEY_A), remove(pad(STARTER))),
    "taking the recovery words off, behind a passkey": batch(add(ME, KEY_A), remove(LOST), remove(pad(STARTER))),
    "finishing a wallet by throwing away a key it didn't start from": batch(add(ME, KEY_A), add(ME, KEY_B), remove(pad(EVE))),
    "finishing a wallet with one passkey twice, so no way back in": build({ kind: "finish", starter: STARTER, passkey: KEY_A, backup: KEY_A }, ME),
    "making a wallet with one passkey twice, so no way back in": build({ kind: "create", starter: STARTER, passkey: KEY_A, backup: KEY_A }, ME),
    "making a wallet other than the one it is for": build({ kind: "create", starter: STARTER, passkey: KEY_A, backup: null }, EVE),
    "a payment that also makes a wallet": { ...pay, initCode: create.initCode },
    // Good on every network at once, mainnet included.
    "a call that skips the network check": { ...pay, callData: encodeFunctionData({ abi: parseAbi(["function executeWithoutChainIdValidation(bytes[] calls)"]), args: [[add(ME, KEY_A).data]] }) },
  };
  for (const [name, op] of Object.entries(cases)) assert.throws(() => describe(op), Refused, name);
});

// catches: a passkey the member lost still opening the wallet after a recovery; money going into a wallet with no way back in
test("a recovery takes off every key but the one approving it and the words; half a wallet is never whole", () => {
  const on = (...owners: Hex[]) => owners.map((owner, i) => ({ index: BigInt(i), owner }));
  const all = on(pad(STARTER), KEY_A, KEY_B, LOST, pad(EVE));
  const by = (ownerIndex: number) => ({ address: ME, ownerIndex }) as Wallet;
  assert.deepEqual(toRemove(all, by(0)).map((k) => k.index), [1n, 2n, 3n, 4n]);
  assert.deepEqual(toRemove(all, by(2)).map((k) => k.index), [1n, 3n, 4n]);
  assert.deepEqual([isWhole(on(pad(STARTER), KEY_A), ME, "words"), isWhole(on(KEY_A, KEY_B), ME, "device")], [true, true]);
  // The key a second-device wallet started from doesn't count as its recovery, and may not stay on.
  for (const half of [on(pad(STARTER), KEY_A), on(KEY_A), on(pad(STARTER), KEY_A, KEY_B)]) assert.equal(isWhole(half, ME, "device"), false);
  for (const half of [on(pad(STARTER)), on(KEY_A, KEY_B), on(pad(EVE), KEY_A)]) assert.equal(isWhole(half, ME, "words"), false);
});

test("the server can only add a price and a sponsor to what the window asked for", () => {
  const given = build(PAY, ME);
  const back = {
    ...given, nonce: "0x5" as Hex, signature: "0x" as Hex, paymasterAndData: EVE as Hex,
    callGasLimit: "0x1", verificationGasLimit: "0x1", preVerificationGas: "0x1", maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x1",
  } as const;
  assert.deepEqual(checkOperation(back, given), PAY);
  const cost = (gwei: number) => ({ callGasLimit: toHex(1_000), verificationGasLimit: "0x0" as Hex, preVerificationGas: "0x0" as Hex, maxFeePerGas: toHex(BigInt(gwei) * 1_000_000n) });
  assert.deepEqual(checkOperation({ ...back, ...cost(LIMITS.perOperation) }, given), PAY);
  const swapped = build({ ...PAY, recipient: EVE } as Action, ME).callData;
  for (const change of [{ callData: swapped }, { sender: EVE }, { nonce: toHex(8453n << 64n) }, { paymasterAndData: "0x" as Hex },
    // An address of nothing but zeros is nobody: the wallet itself would pay, at whatever price the server set.
    { paymasterAndData: `0x${"00".repeat(20)}` as Hex },
    // The same, hidden by half a byte: read as text it isn't all zeros, hashed it is.
    { paymasterAndData: `0x${"0".repeat(39)}10` as Hex }, cost(LIMITS.perOperation + 1)]) {
    assert.throws(() => checkOperation({ ...back, ...change }, given), Failure, JSON.stringify(Object.keys(change)));
  }
});

test("the app's real link message is accepted only for the page that asked", async () => {
  const { buildSiweMessage } = await loadSiwe();
  const page = "http://umbrel.local:3200";
  const member = `02${"ab".repeat(32)}`;
  const message = (over = {}) => buildSiweMessage({
    memberPubkey: member, walletAddress: ME, domain: "umbrel.local:3200", uri: page, chainId: 84532, nonce: "abcdefgh12345678",
    issuedAtMs: Date.now(), expiresAtMs: Date.now() + 300_000, ...over,
  });
  assert.deepEqual(describeLink(message(), ME, page), { member, page });
  for (const bad of [
    message({ domain: "192.168.1.9:3200", uri: "http://192.168.1.9:3200" }), message({ chainId: 8453 }), message({ walletAddress: EVE }),
    message({ expiresAtMs: Date.now() - 1 }), message().replace("Bind this wallet", "Send all USDC from this wallet"), "Any other text",
  ]) assert.throws(() => describeLink(bad, ME, page), Refused);
});

test("with the mainnet switch off, chain 8453 is refused", () => {
  assertChain(84532, networkFor(false));
  assert.throws(() => assertChain(8453, networkFor(false)), /refusing chain 8453/);
});
