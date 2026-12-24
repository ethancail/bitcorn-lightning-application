// The wallet itself: Coinbase's open Smart Wallet contract (v1.1, EntryPoint 0.6). The
// member's passkey is one key on it and their recovery (12 words, or a second passkey) is
// another. No key is ever kept by this page or sent anywhere.
import {
  bytesToHex, concatHex, getAddress, hexToBytes, isAddressEqual, pad, size, slice, stringToBytes,
  type Address, type Hex, type LocalAccount, type PublicClient, type Transport,
} from "viem";
import { createWebAuthnCredential, getUserOperationHash, toCoinbaseSmartAccount, toWebAuthnAccount, type UserOperation, type WebAuthnAccount } from "viem/account-abstraction";
import { english, mnemonicToAccount } from "viem/accounts";
import { LIMITS } from "../server/limits.ts";
import { ENTRY_POINT, walletAbi, type Network } from "./config.ts";
import { asFailure, Failure, wasTurnedAway } from "./failure.ts";
import { build, describe, isStarter, mostGwei, walletAddress, type Action, type KeyOnWallet } from "./policy.ts";
import type { Offer, Sent, Status, Unsponsored, WireOperation } from "./protocol.ts";

export type Client = PublicClient<Transport, Network["chain"]>;
export type Signer = WebAuthnAccount | LocalAccount;
/** The way back in the member chose: 12 words, or a second device. */
export type Way = "words" | "device";
/** A wallet and the one of its keys that signs. */
export interface Wallet { address: Address; signer: Signer; ownerIndex: number; way: Way }

// ── Passkeys ───────────────────────────────────────────────────────────────

/** A passkey carries its wallet's address, so it finds the wallet again by itself, and the way back in, so half a wallet can't pass for a whole one. */
const MARK = { words: "0x01", device: "0x02" } as const satisfies Record<Way, Hex>;

/**
 * Any kind of passkey (R-101): the device offers all it has. It must be findable without
 * anything stored here, and must check the person (a PIN, a face, …).
 * `elsewhere` asks for another device or a security key, for a backup.
 */
export async function createPasskey(name: string, address: Address, way: Way, not: string[] = [], elsewhere = false): Promise<WebAuthnAccount> {
  const credential = await createWebAuthnCredential({
    rp: { id: location.hostname, name: "BitCorn wallet" },
    user: { id: hexToBytes(concatHex([MARK[way], address])), name, displayName: name },
    authenticatorSelection: {
      residentKey: "required", requireResidentKey: true, userVerification: "required", ...(elsewhere ? { authenticatorAttachment: "cross-platform" as const } : {}),
    },
    excludeCredentialIds: not,
  });
  return checked(toWebAuthnAccount({ credential }));
}

/** The wallet contract doesn't insist that the device checked who is holding it. We do. */
export function checked(passkey: WebAuthnAccount): WebAuthnAccount {
  return {
    ...passkey,
    async sign(request) {
      const signed = await passkey.sign(request);
      if (!(Number(slice(signed.webauthn.authenticatorData, 32, 33)) & 0x04)) throw new Failure("passkey_no_check");
      return signed;
    },
  };
}

/** Open the wallet a passkey belongs to, from the passkey alone. */
export async function openWithPasskey(client: Client): Promise<Wallet> {
  // No id: the device offers every passkey it has for this site.
  const anyPasskey = checked(toWebAuthnAccount({ credential: { id: undefined as never, publicKey: "0x" } }));
  const { signature, webauthn, raw } = await anyPasskey.sign({ hash: bytesToHex(crypto.getRandomValues(new Uint8Array(32))) });
  const handle = (raw.response as unknown as { userHandle: ArrayBuffer | null }).userHandle;
  const named = handle ? bytesToHex(new Uint8Array(handle)) : "0x";
  const way = (["words", "device"] as const).find((w) => size(named) === 21 && slice(named, 0, 1) === MARK[w]);
  if (!way) throw new Failure("passkey_unknown");
  const address = getAddress(slice(named, 1));
  const owners = await readOwners(client, address);
  // Not on the network, or there with only the key it started from: its making was interrupted.
  if (!owners?.some((o) => size(o.owner) === 64)) throw new Failure("wallet_unfinished");
  // A passkey doesn't say its public key when it signs, so see which key on the wallet the signature fits.
  const signed = concatHex([webauthn.authenticatorData, bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", stringToBytes(webauthn.clientDataJSON) as BufferSource)))]);
  for (const { index, owner } of owners) {
    if (size(owner) !== 64) continue;
    const key = await crypto.subtle.importKey("raw", hexToBytes(concatHex(["0x04", owner])) as BufferSource, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const fits = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, hexToBytes(slice(signature, 0, 64)) as BufferSource, hexToBytes(signed) as BufferSource);
    if (fits) return { address, signer: checked(toWebAuthnAccount({ credential: { id: raw.id, publicKey: owner } })), ownerIndex: Number(index), way };
  }
  throw new Failure("passkey_unknown");
}

// ── Recovery words ─────────────────────────────────────────────────────────

/** The key the 12 words make. Says which kind of mistake was made in typing them. */
export function keyFromWords(typed: string): LocalAccount {
  const words = typed.trim().toLowerCase().split(/[\s,.\d]+/).filter(Boolean);
  if (words.length !== 12 || words.some((w) => !english.includes(w))) throw new Failure("words_typo");
  return mnemonicToAccount(words.join(" "));
}

/** The wallet the words open. The words alone are enough: they give its address too. */
export async function openWithWords(client: Client, typed: string): Promise<Wallet> {
  const signer = keyFromWords(typed);
  const address = walletAddress(signer.address);
  const mine = (await readOwners(client, address))?.find((o) => o.owner.toLowerCase() === pad(signer.address).toLowerCase());
  if (!mine) throw new Failure("words_unknown");
  return { address, signer, ownerIndex: Number(mine.index), way: "words" };
}

// ── What the chain says ────────────────────────────────────────────────────

/** Every key on the wallet, or null when it isn't on the network yet. */
export async function readOwners(client: Client, address: Address): Promise<KeyOnWallet[] | null> {
  if (!(await client.getCode({ address }))) return null;
  const next = await client.readContract({ address, abi: walletAbi, functionName: "nextOwnerIndex" });
  const all = await Promise.all(Array.from({ length: Number(next) }, async (_, i) => ({
    index: BigInt(i), owner: await client.readContract({ address, abi: walletAbi, functionName: "ownerAtIndex", args: [BigInt(i)] }),
  })));
  return all.filter((o) => o.owner !== "0x");
}

/** How many keys open the wallet, for the member to read. `other`: keys no BitCorn page put there. */
export function countKeys(owners: KeyOnWallet[], address: Address) {
  const passkeys = owners.filter((o) => size(o.owner) === 64).length;
  const starter = owners.some((o) => isStarter(o.owner, address));
  return { passkeys, starter, other: owners.length - passkeys - Number(starter) };
}

/** A passkey, and the way back in the member chose. The key a second-device wallet starts from is nobody's way back in, and must be gone. */
export function isWhole(owners: KeyOnWallet[], address: Address, way: Way): boolean {
  const { passkeys, starter } = countKeys(owners, address);
  return way === "words" ? starter && passkeys >= 1 : !starter && passkeys >= 2;
}

/** What a recovery takes off: every key but the one approving it and the recovery words. Nobody can say which passkey was lost, so none is guessed at. */
export const toRemove = (owners: KeyOnWallet[], by: Wallet): KeyOnWallet[] =>
  owners.filter((o) => Number(o.index) !== by.ownerIndex && !isStarter(o.owner, by.address));

/** Money may only move once this key and a recovery are both on the wallet. */
export async function assertReady(client: Client, wallet: Wallet): Promise<void> {
  const owners = await readOwners(client, wallet.address);
  if (!owners) throw new Failure("wallet_unfinished");
  const mine = wallet.signer.type === "webAuthn" ? wallet.signer.publicKey : pad(wallet.signer.address);
  if (!owners.some((o) => Number(o.index) === wallet.ownerIndex && o.owner.toLowerCase() === mine.toLowerCase())) throw new Failure("passkey_unknown");
  if (!isWhole(owners, wallet.address, wallet.way)) throw new Failure("recovery_missing");
}

export async function signLink(client: Client, wallet: Wallet, message: string): Promise<Hex> {
  return (await toAccount(client, wallet)).signMessage({ message });
}

function toAccount(client: Client, { address, signer, ownerIndex }: Wallet) {
  // Only the signer's own place matters; the others are never read.
  const owners = Array.from({ length: ownerIndex + 1 }, () => signer);
  return toCoinbaseSmartAccount({ client, address, owners, ownerIndex, version: "1.1" });
}

// ── Operations ─────────────────────────────────────────────────────────────

export interface Server {
  prepare(op: Unsponsored): Promise<Offer>;
  send(op: WireOperation): Promise<{ hash: Hex }>;
  status(sent: Sent): Promise<Status>;
}

/** An operation BitCorn has agreed to pay for, and what it does, read back from its own bytes. */
export interface Prepared extends Offer { action: Action; wallet: Wallet }

export async function prepare(client: Client, server: Server, wallet: Wallet, wanted: Action): Promise<Prepared> {
  const { initCode, callData } = build(wanted, wallet.address);
  const signature = await (await toAccount(client, wallet)).getStubSignature();
  const given: Unsponsored = { sender: wallet.address, initCode, callData, signature };
  const { op, block, until } = await server.prepare(given);
  return { action: checkOperation(op, given), op, block, until, wallet };
}

/**
 * The last look before signing. The server may only have added the price, the sponsor and
 * the place in line (the nonce). A nonce from any other line than the first is refused:
 * one of them is for operations that are good on every network at once.
 */
export function checkOperation(op: WireOperation, given: Omit<Unsponsored, "signature">): Action {
  const same = isAddressEqual(op.sender, given.sender) && BigInt(op.nonce) < 2n ** 64n && op.initCode === given.initCode && op.callData === given.callData;
  if (!same) throw new Failure("bug");
  // Nobody is paying: no sponsor, or the empty address, which means the wallet itself pays. Whole bytes only, so that what is looked at here is what gets signed.
  if (!/^0x([0-9a-f]{2}){20,}$/i.test(op.paymasterAndData) || BigInt(slice(op.paymasterAndData, 0, 20)) === 0n) throw new Failure("sponsor_refused");
  if (mostGwei(op) > LIMITS.perOperation) throw new Failure("network_busy");
  return describe(op);
}

export async function sign(client: Client, { op, wallet, block, until }: Prepared): Promise<{ op: WireOperation; sent: Sent }> {
  const account = await toAccount(client, wallet);
  const userOperation = {
    ...op, ...Object.fromEntries((["nonce", "callGasLimit", "verificationGasLimit", "preVerificationGas", "maxFeePerGas", "maxPriorityFeePerGas"] as const).map((f) => [f, BigInt(op[f])])),
  } as unknown as UserOperation<"0.6">;
  const signature = await account.signUserOperation(userOperation);
  const hash = getUserOperationHash({ chainId: client.chain.id, entryPointAddress: ENTRY_POINT, entryPointVersion: "0.6", userOperation });
  return { op: { ...op, signature }, sent: { hash, sender: op.sender, nonce: op.nonce, block, until } };
}

/** Coinbase's yes lasts two minutes (measured on the test network, 2026-12-23). Waiting a little longer than that, the network can nearly always say how it ended. */
const SETTLE_MS = 140_000;

/** Send a signed operation, and find out what became of it before saying anything. Throws `reverted` or `never_ran` when it moved nothing, `unsure` when nobody can say yet. */
export async function submit(server: Server, op: WireOperation, sent: Sent, waitMs = SETTLE_MS): Promise<Hex> {
  try {
    await server.send(op);
  } catch (err) {
    const f = asFailure(err);
    // Turned away. One look all the same: an earlier try, or a copy, may have run.
    if (wasTurnedAway(f) && (await server.status(sent).catch(() => null))?.state !== "done") throw f;
  }
  return settle(server, sent, waitMs);
}

export async function settle(server: Server, sent: Sent, waitMs = SETTLE_MS): Promise<Hex> {
  for (let pause = 1500, end = Date.now() + waitMs; ; pause = Math.min(pause * 1.3, 6000)) {
    const s = await server.status(sent).catch(() => ({ state: "waiting" as const }));
    if (s.state === "never") throw new Failure("never_ran");
    if (s.state === "done") {
      if (!s.success) throw new Failure("reverted");
      return s.txHash;
    }
    if (Date.now() >= end) throw new Failure("unsure");
    await new Promise((r) => setTimeout(r, Math.min(pause, waitMs)));
  }
}
