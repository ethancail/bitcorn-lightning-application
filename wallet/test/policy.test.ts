// guards: money, trust, protocol
// catches: signing or paying for anything that isn't one of the six actions, shown in full
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPublicClient, custom, decodeAbiParameters, encodeFunctionData, hashTypedData, maxUint256, pad, parseAbi, recoverAddress, toHex, type Address, type Hex } from "viem";
import { getUserOperationHash } from "viem/account-abstraction";
import { privateKeyToAccount } from "viem/accounts";
import { fillIn, isWhole, keyChanges, prepare, sign, toRemove, type Client, type Server, type Wallet } from "../src/account.ts";
import { assertChain, CHAIN_ID, ENTRY_POINT, MAINNET_ON, NETWORK, networkFor, ROUTER, USDC, usdcAbi, walletAbi } from "../src/config.ts";
import { Failure } from "../src/failure.ts";
import { message, plain } from "../src/metamask.ts";
import { build, describe, describeLink, Refused, walletAddress, type Action } from "../src/policy.ts";
import { LIMITS } from "../server/limits.ts";
import { loadSiwe } from "../local/siwe.ts";

const STARTER: Address = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
// What the live factory's getAddress() answers for this starter, read 2026-12-22.
const ME: Address = "0x4f604E26c139DaC04cDf58F973149B8e27644215";
const BOB: Address = "0x1111111111111111111111111111111111111111";
const EVE: Address = "0x2222222222222222222222222222222222222222";
/** The network this build is not for, whichever way the mainnet switch is. */
const OTHER_CHAIN = networkFor(!MAINNET_ON).chain.id;
const [KEY_A, KEY_B, LOST] = ["aa", "bb", "cc"].map((x) => `0x${x.repeat(64)}` as Hex);
const PAY: Action = { kind: "pay", recipient: BOB, amount: 5_000_000n, tradeRef: `0x${"ab".repeat(32)}` };
const IN = { kind: "collect", from: BOB, amount: 7_000_000n, validBefore: 1_900_000_000n, nonce: `0x${"0a".repeat(32)}`, signature: `0x${"11".repeat(32)}${"22".repeat(32)}1b` } as const satisfies Action;

test("each of the six actions reads back from its own bytes as itself", () => {
  const actions: Action[] = [
    { kind: "create", starter: STARTER, passkey: KEY_A, backup: null },
    { kind: "create", starter: STARTER, passkey: KEY_A, backup: KEY_B },
    PAY,
    { kind: "send", recipient: BOB, amount: 1n },
    IN,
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
  const collect = (to: Address, after = 0n, v = 27) => ({ target: USDC, data: encodeFunctionData({ abi: usdcAbi, functionName: "receiveWithAuthorization", args: [IN.from, to, IN.amount, after, IN.validBefore, IN.nonce, v, `0x${"11".repeat(32)}`, `0x${"22".repeat(32)}`] }) });
  const create = build({ kind: "create", starter: STARTER, passkey: KEY_A, backup: KEY_B }, ME);
  const cases: Record<string, Parameters<typeof describe>[0]> = {
    "the payment batch rebuilt by hand, plus a third call": batch(usdc("approve", ROUTER, 5_000_000n), settle, usdc("transfer", EVE, 1n)),
    "two payments in one, so that only the first would be counted": batch(usdc("approve", ROUTER, 10_000_000n), settle, settle),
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
    "money brought in to somebody else": batch(collect(EVE)),
    "money brought in, with a start time nobody was shown": batch(collect(ME, 5n)),
    "money brought in on something else than a plain signature": batch(collect(ME, 0n, 5)),
    "money brought in, and sent on": batch(collect(ME), usdc("transfer", EVE, IN.amount)),
    "nothing brought in": build({ ...IN, amount: 0n }, ME),
    // Good on every network at once, mainnet included.
    "a call that skips the network check": { ...pay, callData: encodeFunctionData({ abi: parseAbi(["function executeWithoutChainIdValidation(bytes[] calls)"]), args: [[add(ME, KEY_A).data]] }) },
  };
  for (const [name, op] of Object.entries(cases)) assert.throws(() => describe(op), Refused, name);
});

// catches: a signature MetaMask gave for something else, or that another account gave, taken for the member's own; and one network's name for USDC used on the other
test("only the account's own plain signature, over exactly this, brings money in", async () => {
  const me = privateKeyToAccount(toHex(77, { size: 32 }));
  const m = message(me.address, ME, 7_000_000n, 1_900_000_000n, IN.nonce);
  const signed = await me.signTypedData(m);
  assert.equal(await plain(signed, hashTypedData(m), me.address), signed);
  // Some wallets end theirs with 0 or 1.
  assert.equal(await plain(`${signed.slice(0, -2)}0${signed.endsWith("1b") ? 0 : 1}`, hashTypedData(m), me.address), signed);
  const other = message(me.address, EVE, 7_000_000n, 1_900_000_000n, IN.nonce);
  for (const bad of [await me.signTypedData(other), `${signed}00`, "0x", null]) await assert.rejects(plain(bad, hashTypedData(m), me.address), Failure);
  await assert.rejects(plain(signed, hashTypedData(m), BOB), Failure);
  assert.deepEqual([networkFor(true).usdcName, networkFor(false).usdcName], ["USD Coin", "USDC"]);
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

// catches: a thief's key in place of the member's own backup, which leaves the number of keys the same
test("a key swapped for another is a change, though there are as many as before", () => {
  assert.deepEqual(keyChanges([KEY_A, KEY_B], [KEY_A, LOST]), { on: 1, off: 1 });
  assert.deepEqual(keyChanges([KEY_A, KEY_B], [KEY_B, KEY_A]), { on: 0, off: 0 });
});

const PRICE = { nonce: "0x5", callGasLimit: "0x1", verificationGasLimit: "0x1", preVerificationGas: "0x1", maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x1", paymasterAndData: EVE } as const;
test("the server can only add a price and a sponsor to what the window asked for", () => {
  const ours = { ...build(PAY, ME), signature: "0x" as Hex };
  assert.deepEqual(fillIn(ours, { ...ours, ...PRICE }), { ...ours, ...PRICE });
  // Whatever else it says is dropped: another payment, another wallet, a field of its own.
  const swapped = build({ ...PAY, recipient: EVE } as Action, ME).callData;
  assert.deepEqual(fillIn(ours, { ...ours, ...PRICE, callData: swapped, sender: EVE, initCode: "0x12", signature: "0x34", chainId: 8453 } as never), { ...ours, ...PRICE });
  const cost = (gwei: number) => ({ callGasLimit: toHex(1_000), verificationGasLimit: "0x0" as Hex, preVerificationGas: "0x0" as Hex, maxFeePerGas: toHex(BigInt(gwei) * 1_000_000n) });
  fillIn(ours, { ...ours, ...PRICE, ...cost(LIMITS.perOperation) });
  for (const change of [{ nonce: toHex(8453n << 64n) }, { paymasterAndData: "0x" as Hex },
    // An address of nothing but zeros is nobody: the wallet itself would pay, at whatever price the server set.
    { paymasterAndData: `0x${"00".repeat(20)}` as Hex },
    // The same, hidden by half a byte: read as text it isn't all zeros, hashed it is.
    { paymasterAndData: `0x${"0".repeat(39)}10` as Hex }, cost(LIMITS.perOperation + 1)]) {
    assert.throws(() => fillIn(ours, { ...ours, ...PRICE, ...change }), Failure, JSON.stringify(Object.keys(change)));
  }
});

// catches: a signature that is good on another network because the server's answer said so
test("signs for its own network, whatever network the server's answer names", async () => {
  const signer = privateKeyToAccount(toHex(1, { size: 32 }));
  const wallet: Wallet = { address: walletAddress(signer.address), signer, ownerIndex: 0, way: "words" };
  const client = createPublicClient({ chain: NETWORK.chain, transport: custom({ request: async () => { throw new Error("nothing to ask"); } }) }) as Client;
  const server = { prepare: async (ours: object) => ({ op: { ...ours, ...PRICE, chainId: OTHER_CHAIN }, block: "0x1", until: 0 }) } as unknown as Server;
  const { op, sent } = await sign(client, await prepare(client, server, wallet, { kind: "send", recipient: BOB, amount: 1n }));
  const [{ signature }] = decodeAbiParameters([{ type: "tuple", components: [{ name: "index", type: "uint256" }, { name: "signature", type: "bytes" }] }], op.signature);
  const numbers = Object.fromEntries((["nonce", "callGasLimit", "verificationGasLimit", "preVerificationGas", "maxFeePerGas", "maxPriorityFeePerGas"] as const).map((f) => [f, BigInt(op[f])]));
  const goodOn = async (chainId: number) => {
    const hash = getUserOperationHash({ chainId, entryPointAddress: ENTRY_POINT, entryPointVersion: "0.6", userOperation: { ...op, ...numbers } as never });
    return [(await recoverAddress({ hash, signature })) === signer.address, hash === sent.hash];
  };
  assert.deepEqual([await goodOn(CHAIN_ID), await goodOn(OTHER_CHAIN)], [[true, true], [false, false]]);
});

test("the app's real link message is accepted only for the page that asked", async () => {
  const { buildSiweMessage } = await loadSiwe();
  const page = "http://umbrel.local:3200";
  const member = `02${"ab".repeat(32)}`;
  const message = (over = {}) => buildSiweMessage({
    memberPubkey: member, walletAddress: ME, domain: "umbrel.local:3200", uri: page, chainId: CHAIN_ID, nonce: "abcdefgh12345678",
    issuedAtMs: Date.now(), expiresAtMs: Date.now() + 300_000, ...over,
  });
  assert.deepEqual(describeLink(message(), ME, page), { member, page });
  for (const bad of [
    message({ domain: "192.168.1.9:3200", uri: "http://192.168.1.9:3200" }), message({ chainId: OTHER_CHAIN }), message({ walletAddress: EVE }),
    message({ expiresAtMs: Date.now() - 1 }), message().replace("Bind this wallet", "Send all USDC from this wallet"), "Any other text",
  ]) assert.throws(() => describeLink(bad, ME, page), Refused);
});

test("with the mainnet switch off, chain 8453 is refused", () => {
  assertChain(84532, networkFor(false));
  assert.throws(() => assertChain(8453, networkFor(false)), /refusing chain 8453/);
});
