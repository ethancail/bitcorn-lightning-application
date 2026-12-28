// What a BitCorn wallet may do, and nothing else. The window uses this to work out what
// it shows from the very bytes it will sign; the server uses it to decide what BitCorn
// pays for. Anything not understood down to the last byte is refused.
import {
  concatHex, decodeFunctionData, encodeAbiParameters, encodeFunctionData, getAddress, getContractAddress, isAddressEqual, keccak256, numberToHex,
  pad, size, slice, zeroAddress, type Address, type Hex,
} from "viem";
import { createSiweMessage, parseSiweMessage } from "viem/siwe";
import { CHAIN_ID, ENTRY_POINT, FACTORY, factoryAbi, ROUTER, routerAbi, USDC, usdcAbi, WALLET_CODE_HASH, walletAbi } from "./config.ts";
import type { WireOperation } from "./protocol.ts";

/**
 * When Coinbase's yes runs out, in seconds, or 0 when that can't be told. Its contract keeps the time in the six bytes right
 * after its own address (coinbase/verifying-paymaster; seen on live operations, 2026-12-23). In another contract's data those
 * bytes would only be taken for one if they happened to name a moment in the next hour.
 */
export function approvalEnds(paymasterAndData: Hex, now: number): number {
  const until = size(paymasterAndData) >= 26 ? Number(BigInt(slice(paymasterAndData, 20, 26))) : 0;
  return until > now && until <= now + 3600 ? until : 0;
}

type Priced = Pick<WireOperation, "callGasLimit" | "verificationGasLimit" | "preVerificationGas" | "maxFeePerGas">;
/** The most gas EntryPoint 0.6 could charge for an operation, and what that costs in gwei, rounded up. */
export const mostGas = (op: Priced): bigint => BigInt(op.callGasLimit) + 3n * BigInt(op.verificationGasLimit) + BigInt(op.preVerificationGas);
export const inGwei = (wei: bigint): number => Number((wei + 999_999_999n) / 1_000_000_000n);
export const mostGwei = (op: Priced): number => inGwei(mostGas(op) * BigInt(op.maxFeePerGas));

/** How long a signature that brings money in is good for: long enough to unlock and look, and no longer. */
export const COLLECT_SECONDS = 30 * 60;

interface Call { target: Address; value: bigint; data: Hex }
/** What an operation does, before anyone signs or pays for it. */
export interface Operation { sender: Address; initCode: Hex; callData: Hex }
export interface KeyOnWallet { index: bigint; owner: Hex }

export type Action =
  /** `backup` is the second passkey. Without one, the key the wallet started from stays on it: the recovery words. */
  | { kind: "create"; starter: Address; passkey: Hex; backup: Hex | null }
  | { kind: "pay"; recipient: Address; amount: bigint; tradeRef: Hex }
  | { kind: "send"; recipient: Address; amount: bigint }
  /** The making of a second-device wallet that stopped halfway: both passkeys on, the key it started from off. */
  | { kind: "finish"; starter: Address; passkey: Hex; backup: Hex }
  /**
   * USDC of the member's own coming in from another wallet, on that wallet's signature. USDC itself holds it to the receiver, the amount, the end
   * (in seconds) and to once, and takes it only from the receiver: nobody else can use the signature.
   */
  | { kind: "collect"; from: Address; amount: bigint; validBefore: bigint; nonce: Hex; signature: Hex }
  /** A new passkey on, and every key in `removed` off, all in the one operation. */
  | { kind: "recover"; passkey: Hex; removed: KeyOnWallet[] };

export class Refused extends Error {}
const refuse = (why: string): never => { throw new Refused(why); };

/**
 * A wallet's address follows from the one key it starts with. With recovery words that
 * key is theirs, so the 12 words alone always lead back to the wallet.
 */
export function walletAddress(starter: Address): Address {
  const salt = keccak256(encodeAbiParameters([{ type: "bytes[]" }, { type: "uint256" }], [[pad(starter)], 0n]));
  return getContractAddress({ opcode: "CREATE2", from: FACTORY, salt, bytecodeHash: WALLET_CODE_HASH });
}

/** Is this the one key the wallet started from? The wallet's own address says so. */
export const isStarter = (owner: Hex, self: Address): boolean =>
  size(owner) === 32 && slice(owner, 0, 12) === pad("0x", { size: 12 }) && isAddressEqual(walletAddress(slice(owner, 12)), self);

// ── Building ───────────────────────────────────────────────────────────────
const call = (target: Address, data: Hex): Call => ({ target, value: 0n, data });
const add = (self: Address, passkey: Hex) =>
  call(self, encodeFunctionData({ abi: walletAbi, functionName: "addOwnerPublicKey", args: [slice(passkey, 0, 32), slice(passkey, 32, 64)] }));
const remove = (self: Address, { index, owner }: KeyOnWallet) =>
  call(self, encodeFunctionData({ abi: walletAbi, functionName: "removeOwnerAtIndex", args: [index, owner] }));

/** The one operation that performs `action` for the wallet `self`. */
export function build(action: Action, self: Address): Operation {
  let initCode: Hex = "0x";
  let calls: Call[];
  if (action.kind === "create" || action.kind === "finish") {
    if (action.kind === "create") initCode = concatHex([FACTORY, encodeFunctionData({ abi: factoryAbi, functionName: "createAccount", args: [[pad(action.starter)], 0n] })]);
    calls = [add(self, action.passkey)];
    // Two passkeys: the key it started from is thrown away in the same step.
    if (action.backup) calls.push(add(self, action.backup), remove(self, { index: 0n, owner: pad(action.starter) }));
  } else if (action.kind === "pay") {
    calls = [
      call(USDC, encodeFunctionData({ abi: usdcAbi, functionName: "approve", args: [ROUTER, action.amount] })),
      call(ROUTER, encodeFunctionData({ abi: routerAbi, functionName: "settle", args: [action.recipient, action.amount, action.tradeRef] })),
    ];
  } else if (action.kind === "send") {
    calls = [call(USDC, encodeFunctionData({ abi: usdcAbi, functionName: "transfer", args: [action.recipient, action.amount] }))];
  } else if (action.kind === "collect") {
    const { r, s, v } = split(action.signature);
    calls = [call(USDC, encodeFunctionData({ abi: usdcAbi, functionName: "receiveWithAuthorization", args: [action.from, self, action.amount, 0n, action.validBefore, action.nonce, v, r, s] }))];
  } else {
    calls = [add(self, action.passkey), ...action.removed.map((k) => remove(self, k))];
  }
  // Small letters throughout: these bytes are compared, and an address inside them may carry capitals.
  const callData = encodeFunctionData({ abi: walletAbi, functionName: "executeBatch", args: [calls] });
  return { sender: self, initCode: initCode.toLowerCase() as Hex, callData: callData.toLowerCase() as Hex };
}

/** A plain wallet's signature, in the parts USDC takes. */
const split = (signature: Hex) => ({ r: slice(signature, 0, 32), s: slice(signature, 32, 64), v: Number(slice(signature, 64, 65)) });

// ── Reading ────────────────────────────────────────────────────────────────

/** Money sent to one of these is lost, or goes nowhere. */
export const canReceive = (to: Address, self: Address): boolean =>
  ![zeroAddress, USDC, ROUTER, FACTORY, ENTRY_POINT, self].some((a) => isAddressEqual(a, to));

/** What the operation does, read from its bytes, or a refusal. */
export function describe(op: Operation): Action {
  let action: Action;
  try {
    action = read(op);
  } catch (err) {
    if (err instanceof Refused) throw err;
    return refuse("not one of the wallet's six actions");
  }
  // Rebuilt from what was understood, it must come out the same to the last byte: a
  // larger approval, a hidden extra or trailing data cannot get past this line.
  const same = build(action, op.sender);
  if (same.callData !== op.callData.toLowerCase() || same.initCode !== op.initCode.toLowerCase()) {
    return refuse("holds something the wallet does not show");
  }
  return action;
}

function read(op: Operation): Action {
  const outer = decodeFunctionData({ abi: walletAbi, data: op.callData });
  if (outer.functionName !== "executeBatch") return refuse("not a wallet call");
  const calls = outer.args[0];

  if (op.initCode !== "0x") {
    const made = decodeFunctionData({ abi: factoryAbi, data: slice(op.initCode, 20) });
    const starter = getAddress(slice(made.args[0][0], 12));
    if (!isAddressEqual(walletAddress(starter), op.sender)) return refuse("creates another wallet");
    const [passkey, backup] = [added(calls[0]), calls.length > 1 ? added(calls[1]) : null];
    if (backup === passkey) return refuse("the backup is the same passkey");
    return { kind: "create", starter, passkey, backup };
  }
  if (isAddressEqual(calls[0].target, op.sender)) {
    const passkey = added(calls[0]);
    if (calls.length === 3 && decodeFunctionData({ abi: walletAbi, data: calls[1].data }).functionName === "addOwnerPublicKey") {
      const [backup, starter] = [added(calls[1]), taken(calls[2]).owner];
      if (!isStarter(starter, op.sender)) return refuse("throws away a key the wallet didn't start from");
      if (backup === passkey) return refuse("the backup is the same passkey");
      return { kind: "finish", starter: getAddress(slice(starter, 12)), passkey, backup };
    }
    const removed = calls.slice(1).map(taken);
    // Any key may come off but the one the wallet started from: that is the recovery words.
    if (removed.some((k) => isStarter(k.owner, op.sender))) return refuse("takes off the recovery words");
    return { kind: "recover", passkey, removed };
  }

  let to: Address;
  let action: Action;
  if (calls.length === 1) {
    const transfer = decodeFunctionData({ abi: usdcAbi, data: calls[0].data });
    if (transfer.functionName === "receiveWithAuthorization") {
      const [from, , amount, , validBefore, nonce, v, r, s] = transfer.args;
      if (amount === 0n || isAddressEqual(from, op.sender)) return refuse("brings nothing in");
      if (v !== 27 && v !== 28) return refuse("not a plain wallet's signature");
      // Into this wallet and good from now on: rebuilt that way below, so anything else doesn't come out the same.
      return { kind: "collect", from, amount, validBefore, nonce, signature: concatHex([r, s, numberToHex(v, { size: 1 })]) };
    }
    if (transfer.functionName !== "transfer") return refuse("not a send");
    to = transfer.args[0];
    action = { kind: "send", recipient: to, amount: transfer.args[1] };
  } else {
    const settle = decodeFunctionData({ abi: routerAbi, data: calls[1].data });
    if (settle.functionName !== "settle") return refuse("not a payment");
    to = settle.args[0];
    action = { kind: "pay", recipient: to, amount: settle.args[1], tradeRef: settle.args[2] };
  }
  if (action.amount === 0n || !canReceive(to, op.sender)) return refuse("no amount, or an address that can't receive");
  return action;
}

function added(c: { data: Hex }): Hex {
  const d = decodeFunctionData({ abi: walletAbi, data: c.data });
  return d.functionName === "addOwnerPublicKey" ? concatHex([d.args[0], d.args[1]]) : refuse("adds something else");
}

function taken(c: { data: Hex }): KeyOnWallet {
  const d = decodeFunctionData({ abi: walletAbi, data: c.data });
  return d.functionName === "removeOwnerAtIndex" ? { index: d.args[0], owner: d.args[1] } : refuse("takes off something else");
}

// ── The link message ───────────────────────────────────────────────────────
export const LINK_STATEMENT = "Bind this wallet to your Bitcorn membership.";
export interface LinkDetails { member: string; page: string }

/** The app's own link message, for this wallet and the page that asked, or a refusal. */
export function describeLink(message: string, self: Address, pageOrigin: string): LinkDetails {
  const m = parseSiweMessage(message);
  const member = /^urn:bitcorn:member:(0[23][0-9a-f]{64})$/.exec(m.resources?.[0] ?? "")?.[1];
  if (!m.address || !m.nonce || !m.issuedAt || !m.expirationTime || !member) return refuse("not a BitCorn link message");
  if (m.expirationTime.getTime() <= Date.now()) return refuse("expired");
  if (!isAddressEqual(m.address, self)) return refuse("names another wallet");
  // Rebuilt with our own fixed words and network; every byte must match.
  const rebuilt = createSiweMessage({
    domain: new URL(pageOrigin).host, uri: pageOrigin, address: m.address, statement: LINK_STATEMENT, version: "1", chainId: CHAIN_ID,
    nonce: m.nonce, issuedAt: m.issuedAt, expirationTime: m.expirationTime, resources: [`urn:bitcorn:member:${member}`],
  });
  if (rebuilt !== message) return refuse("not for the page that asked");
  return { member, page: pageOrigin };
}
