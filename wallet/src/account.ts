// The wallet itself: Coinbase's open Smart Wallet contract (v1.1, EntryPoint 0.6). The
// member's passkey is one key on it and their 12 words are
// another. No key is ever kept by this page or sent anywhere.
import {
  bytesToHex, concatHex, getAddress, hexToBytes, isAddressEqual, pad, size, slice, stringToBytes, toHex,
  type Address, type Hex, type LocalAccount, type PublicClient, type Transport,
} from "viem";
import { createWebAuthnCredential, getUserOperationHash, toCoinbaseSmartAccount, toWebAuthnAccount, type UserOperation, type WebAuthnAccount } from "viem/account-abstraction";
import { english, mnemonicToAccount } from "viem/accounts";
import { LIMITS } from "../server/limits.ts";
import { CHAIN_ID, ENTRY_POINT, walletAbi, type Network } from "./config.ts";
import { asFailure, Failure, wasTurnedAway } from "./failure.ts";
import { build, describe, isStarter, mostGwei, walletAddress, type Action, type KeyOnWallet } from "./policy.ts";
import type { Offer, Sent, Status, Unsponsored, WireOperation } from "./protocol.ts";

export type Client = PublicClient<Transport, Network["chain"]>;
/** `away`: made on, or answered by, a security key or another phone, by the browser's own word. So this device may not have it next time. */
export type Passkey = WebAuthnAccount & { away?: boolean };
export type Signer = Passkey | LocalAccount;
/** What the wallet was made with. Every one has 12 words; `device` is one from before 2027-01-01, with a second device and no words. None is made any more. */
export type Way = "words" | "device";
/** A wallet and the one of its keys that signs. */
export interface Wallet { address: Address; signer: Signer; ownerIndex: number; way: Way }

// ── Passkeys ───────────────────────────────────────────────────────────────

/** A passkey carries its wallet's address, so it finds the wallet again by itself, and the way back in, so half a wallet can't pass for a whole one. */
const MARK = { words: "0x01", device: "0x02" } as const satisfies Record<Way, Hex>;
const random = (bytes: number): Hex => bytesToHex(crypto.getRandomValues(new Uint8Array(bytes)));

/**
 * Any kind of passkey (R-101): the device offers all it has. It must be findable without
 * anything stored here, and must check the person (a PIN, a face, …). A device keeps one passkey per user id and
 * writes over it, so each gets an id of its own: making a new one never takes an old one away.
 * `elsewhere` asks for another device or a security key, for one more device.
 */
export async function createPasskey(name: string, address: Address, way: Way, not: string[] = [], elsewhere = false): Promise<Passkey> {
  const credential = await createWebAuthnCredential({
    rp: { id: location.hostname, name: "BitCorn wallet" },
    user: { id: hexToBytes(concatHex([MARK[way], address, random(16)])), name, displayName: name },
    authenticatorSelection: {
      residentKey: "required", requireResidentKey: true, userVerification: "required", ...(elsewhere ? { authenticatorAttachment: "cross-platform" as const } : {}),
    },
    excludeCredentialIds: not,
  });
  return { ...checked(toWebAuthnAccount({ credential })), away: isAway(credential.raw) };
}
/** The browser says who answered: this device itself, or something else that was at hand. One that doesn't say counts as this device. */
const isAway = (raw: unknown): boolean => (raw as { authenticatorAttachment?: string | null }).authenticatorAttachment === "cross-platform";

type Signed = Awaited<ReturnType<WebAuthnAccount["sign"]>>;
const signAnything = (passkey: WebAuthnAccount): Promise<Signed> => passkey.sign({ hash: random(32) });
/** Which of these public keys made this signature? */
async function madeBy({ signature, webauthn }: Signed, keys: Hex[]): Promise<Hex | undefined> {
  const signed = concatHex([webauthn.authenticatorData, bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", stringToBytes(webauthn.clientDataJSON) as BufferSource)))]);
  for (const publicKey of keys) {
    const key = await crypto.subtle.importKey("raw", hexToBytes(concatHex(["0x04", publicKey])) as BufferSource, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    if (await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, hexToBytes(slice(signature, 0, 64)) as BufferSource, hexToBytes(signed) as BufferSource)) return publicKey;
  }
}
/** Has this new passkey sign once, before the wallet or the member relies on it. */
export async function prove(passkey: Passkey): Promise<void> {
  if (!(await madeBy(await signAnything(passkey), [passkey.publicKey]))) throw new Failure("passkey_unknown");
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

/** A wallet that somebody has used or linked was on the network: then not seeing it says something about our Base node, and nothing about the wallet. */
const notThere = (address: Address, known?: Address) => new Failure(known && isAddressEqual(address, known) ? "wallet_not_shown" : "wallet_unfinished");

/** Open the wallet a passkey belongs to, from the passkey alone. `known`: the one it should be, which was on the network before. */
export async function openWithPasskey(client: Client, known?: Address): Promise<Wallet> {
  // No id: the device offers every passkey it has for this site.
  const anyPasskey = checked(toWebAuthnAccount({ credential: { id: undefined as never, publicKey: "0x" } }));
  const signed = await signAnything(anyPasskey);
  const handle = (signed.raw.response as unknown as { userHandle: ArrayBuffer | null }).userHandle;
  const named = handle ? bytesToHex(new Uint8Array(handle)) : "0x";
  const way = (["words", "device"] as const).find((w) => size(named) === 37 && slice(named, 0, 1) === MARK[w]);
  if (!way) throw new Failure("passkey_unknown");
  const address = getAddress(slice(named, 1, 21));
  const owners = await readOwners(client, address);
  // Not on the network, or there with only the key it started from: its making was interrupted.
  const passkeys = owners?.filter((o) => size(o.owner) === 64);
  if (!passkeys?.length) throw notThere(address, known);
  // A passkey doesn't say its public key when it signs, so see which key on the wallet the signature fits.
  const publicKey = await madeBy(signed, passkeys.map((o) => o.owner));
  const mine = passkeys.find((o) => o.owner === publicKey);
  if (!mine) throw new Failure("passkey_unknown");
  const signer: Passkey = { ...checked(toWebAuthnAccount({ credential: { id: signed.raw.id, publicKey: mine.owner } })), away: isAway(signed.raw) };
  return { address, signer, ownerIndex: Number(mine.index), way };
}

// ── Recovery words ─────────────────────────────────────────────────────────

/** The key the 12 words make. Says which mistake was made in typing them. */
export function keyFromWords(typed: string): LocalAccount {
  const words = typed.trim().toLowerCase().split(/[\s,.\d]+/).filter(Boolean);
  if (words.length !== 12) throw new Failure("words_typo", { found: { count: words.length } });
  const wrong = words.flatMap((word, i) => (english.includes(word) ? [] : [{ place: i + 1, word }]));
  if (wrong.length) throw new Failure("words_typo", { found: { wrong } });
  return mnemonicToAccount(words.join(" "));
}

/** The wallet the words open. The words alone are enough: they give its address too. `known`: as for a passkey. */
export async function openWithWords(client: Client, typed: string, known?: Address): Promise<Wallet> {
  const signer = keyFromWords(typed);
  const address = walletAddress(signer.address);
  const owners = await readOwners(client, address);
  // The right words. Whoever is told that they open nothing looks for another paper.
  if (!owners && known && isAddressEqual(address, known)) throw notThere(address, known);
  const mine = owners?.find((o) => o.owner.toLowerCase() === pad(signer.address).toLowerCase());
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

/** A passkey, and the way back in that the wallet was made with. The key a second-device wallet starts from is nobody's way back in, and must be gone. */
export function isWhole(owners: KeyOnWallet[], address: Address, way: Way): boolean {
  const { passkeys, starter } = countKeys(owners, address);
  return way === "words" ? starter && passkeys >= 1 : !starter && passkeys >= 2;
}

/** What a recovery takes off: every key but the one approving it and the recovery words. Nobody can say which passkey was lost, so none is guessed at. */
export const toRemove = (owners: KeyOnWallet[], by: Wallet): KeyOnWallet[] =>
  owners.filter((o) => Number(o.index) !== by.ownerIndex && !isStarter(o.owner, by.address));

/** What came on and went off, going by the keys themselves. */
export const keyChanges = (before: Hex[], now: Hex[]) =>
  ({ on: now.filter((k) => !before.includes(k)).length, off: before.filter((k) => !now.includes(k)).length });

/** Every key on the wallet, this one among them. That is all it takes for a member to send their own money out. Whoever has a `Wallet` has seen it on the network before. */
export async function readKeys(client: Client, wallet: Wallet): Promise<KeyOnWallet[]> {
  const owners = await readOwners(client, wallet.address);
  if (!owners) throw notThere(wallet.address, wallet.address);
  const mine = wallet.signer.type === "webAuthn" ? wallet.signer.publicKey : pad(wallet.signer.address);
  if (!owners.some((o) => Number(o.index) === wallet.ownerIndex && o.owner.toLowerCase() === mine.toLowerCase())) throw new Failure("passkey_unknown");
  return owners;
}
/** Linking and paying wait until a way back in is on the wallet too. */
export async function assertWhole(client: Client, wallet: Wallet): Promise<void> {
  if (!isWhole(await readKeys(client, wallet), wallet.address, wallet.way)) throw new Failure("recovery_missing");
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
  const ours: Unsponsored = { sender: wallet.address, initCode, callData, signature };
  const offer = await server.prepare(ours);
  const op = fillIn(ours, offer.op);
  return { action: describe(op), op, block: offer.block, until: offer.until, wallet };
}

const NUMBERS = ["nonce", "callGasLimit", "verificationGasLimit", "preVerificationGas", "maxFeePerGas", "maxPriorityFeePerGas"] as const;
/**
 * The last look before signing. What the wallet does is our own bytes, never the server's. From the server come the price, the
 * sponsor and the place in line (the nonce), each taken by name: anything else it says is dropped. A nonce from any other
 * line than the first is refused: one of them is for operations that are good on every network at once.
 */
export function fillIn(ours: Unsponsored, from: WireOperation): WireOperation {
  const numbers = Object.fromEntries(NUMBERS.map((n) => [n, toHex(BigInt(from[n]))])) as Record<(typeof NUMBERS)[number], Hex>;
  const { paymasterAndData } = from;
  const op: WireOperation = { sender: ours.sender, initCode: ours.initCode, callData: ours.callData, signature: ours.signature, ...numbers, paymasterAndData };
  if (BigInt(op.nonce) >= 2n ** 64n) throw new Failure("bug");
  // Nobody is paying: no sponsor, or the empty address, which means the wallet itself pays. Whole bytes only, so that what is looked at here is what gets signed.
  if (typeof paymasterAndData !== "string" || !/^0x([0-9a-f]{2}){20,}$/i.test(paymasterAndData) || BigInt(slice(paymasterAndData, 0, 20)) === 0n) throw new Failure("sponsor_refused");
  if (mostGwei(op) > LIMITS.perOperation) throw new Failure("network_busy");
  return op;
}

/** Signs for this build's own network, whatever else is in the operation. */
export async function sign(client: Client, { op, wallet, block, until }: Prepared): Promise<{ op: WireOperation; sent: Sent }> {
  const account = await toAccount(client, wallet);
  const userOperation = { ...op, ...Object.fromEntries(NUMBERS.map((f) => [f, BigInt(op[f])])) } as unknown as UserOperation<"0.6">;
  const signature = await account.signUserOperation({ ...userOperation, chainId: CHAIN_ID });
  const hash = getUserOperationHash({ chainId: CHAIN_ID, entryPointAddress: ENTRY_POINT, entryPointVersion: "0.6", userOperation });
  return { op: { ...op, signature }, sent: { hash, sender: op.sender, nonce: op.nonce, block, until } };
}

/** Coinbase's yes lasts two minutes (measured on the test network, 2026-12-23). Waiting until it is surely over, the network can nearly always say how it ended. */
const SETTLE_MS = 160_000;

/** Send a signed operation, and find out what became of it before saying anything. Throws `reverted` or `never_ran` when it moved nothing, `unsure` when nobody can say yet. */
export async function submit(server: Server, op: WireOperation, sent: Sent, waitMs = SETTLE_MS): Promise<Hex> {
  try {
    await server.send(op);
  } catch (err) {
    const f = asFailure(err);
    // Turned away. Look all the same: an earlier try, or a copy, may have run.
    if (wasTurnedAway(f)) return settle(server, sent, 0).catch((e) => { throw e.code === "reverted" ? e : f; });
  }
  return settle(server, sent, waitMs);
}

/** Going through what the network has already recorded takes a few questions, and may take this much longer. */
const CATCH_UP_MS = 5000;
export async function settle(server: Server, sent: Sent, waitMs = SETTLE_MS): Promise<Hex> {
  let { block } = sent;
  for (let pause = 1500, end = Date.now() + waitMs; ; ) {
    const s = await server.status({ ...sent, block }).catch(() => null);
    // The server says it only when it is proven, and never because a search found nothing (record.ts).
    if (s?.state === "never") throw new Failure("never_ran");
    if (s?.state === "done") {
      if (!s.success) throw new Failure("reverted");
      return s.txHash;
    }
    if (s && s.block !== block && Date.now() < end + CATCH_UP_MS) {
      block = s.block; // more to search, and it is there already
      continue;
    }
    if (Date.now() >= end) throw new Failure("unsure");
    await new Promise((r) => setTimeout(r, Math.min(pause, waitMs)));
    pause = Math.min(pause * 1.3, 6000);
  }
}
