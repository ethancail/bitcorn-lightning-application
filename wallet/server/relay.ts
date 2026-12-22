// The sponsor relay: it IS the policy for what BitCorn pays for. The window hands over
// four things about an operation; everything else, and everything sent to Coinbase, is
// put together here from what was understood.
import { getUserOperationHash } from "viem/account-abstraction";
import { encodeFunctionData, getAddress, isAddress, isAddressEqual, isHex, size, slice, toHex, type Address, type Hex } from "viem";
import { CHAIN_ID, ENTRY_POINT, entryPointAbi, WALLET_CODE, WALLET_CONTRACT, WALLET_CONTRACT_SLOT } from "../src/config.ts";
import { describe, type Action } from "../src/policy.ts";
import type { ServerCode, Status, Unsponsored, WireOperation } from "../src/protocol.ts";
import type { Ledger } from "./ledger.ts";
import { LIMITS, type Purpose } from "./limits.ts";
import type { Sanctions } from "./sanctions.ts";
import { rpc, Unreachable, UpstreamError } from "./upstream.ts";

export class No extends Error {
  readonly status: number;
  readonly code: ServerCode;
  constructor(status: number, code: ServerCode) { super(code); this.status = status; this.code = code; }
}

export interface Services {
  chain: (method: string, params: unknown[]) => Promise<unknown>;
  sponsorUrl: string;
  ledger: DurableObjectStub<Ledger>;
  sanctions: DurableObjectStub<Sanctions>;
  /** Where the request came from: one internet connection. */
  source: string;
}

const PURPOSE: Record<Action["kind"], Purpose> = { create: "create", pay: "move", send: "move", recover: "recover" };
/** viem's floor for a passkey-signed operation; the estimate alone is too low for it. */
const PASSKEY_CHECK_GAS = 800_000n;

const FIELDS = [
  "sender", "nonce", "initCode", "callData", "callGasLimit", "verificationGasLimit", "preVerificationGas", "maxFeePerGas", "maxPriorityFeePerGas",
  "paymasterAndData", "signature",
] as const satisfies readonly (keyof WireOperation)[];

/** Exactly these fields, all of them hex, nothing else. */
function fields<K extends keyof WireOperation>(given: unknown, names: readonly K[]): Pick<WireOperation, K> {
  const g = given as Record<string, unknown> | null;
  if (typeof g !== "object" || g === null || Object.keys(g).length !== names.length || !names.every((n) => isHex(g[n]))) throw new No(400, "bad_request");
  if (!isAddress(String(g.sender), { strict: false })) throw new No(400, "bad_request");
  return Object.fromEntries(names.map((n) => [n, n === "sender" ? getAddress(g[n] as Hex) : g[n]])) as Pick<WireOperation, K>;
}

function allowed(op: Pick<WireOperation, "sender" | "initCode" | "callData">): Action {
  try {
    return describe({ sender: op.sender, initCode: op.initCode, callData: op.callData });
  } catch {
    throw new No(403, "not_allowed");
  }
}

/** What Coinbase said, as one of our own codes. Its words go to our log only. */
function refusal(err: unknown, step: string): No {
  if (err instanceof UpstreamError) {
    console.warn(JSON.stringify({ step, code: err.code, said: err.message }));
    if (err.code === -32004 || err.code === -32521 || err.code === -32500 || /revert/i.test(err.message)) return new No(409, "would_fail");
    if (err.code === -32000 || err.code === -32003) return new No(502, "sponsor_down");
    return new No(403, "sponsor_refused");
  }
  if (!(err instanceof Unreachable)) throw err;
  console.warn(JSON.stringify({ step, unreachable: true }));
  return new No(502, "sponsor_down");
}

const big = (x: unknown): bigint => { if (!isHex(x)) throw new Unreachable("not a number"); return BigInt(x); };

/** Rounded up. */
const inGwei = (wei: bigint): number => Number((wei + 999_999_999n) / 1_000_000_000n);

/** The next nonce of a genuine wallet. Any other contract could take our call and burn gas with it, so it gets nothing. */
async function nonceOf(sender: Address, s: Services): Promise<Hex> {
  const [code, contract, nonce] = await Promise.all([
    s.chain("eth_getCode", [sender, "latest"]), s.chain("eth_getStorageAt", [sender, WALLET_CONTRACT_SLOT, "latest"]),
    s.chain("eth_call", [{ to: ENTRY_POINT, data: encodeFunctionData({ abi: entryPointAbi, functionName: "getNonce", args: [sender, 0n] }) }, "latest"]),
  ]);
  if (code !== WALLET_CODE || !isHex(contract) || size(contract) !== 32 || !isAddressEqual(slice(contract, 12), WALLET_CONTRACT)) throw new No(403, "not_allowed");
  return toHex(big(nonce));
}

/** Decide whether BitCorn pays, and if so fill in the operation, ready to sign. */
export async function prepare(body: unknown, s: Services): Promise<WireOperation> {
  const given: Unsponsored = fields(body, ["sender", "initCode", "callData", "signature"]);
  if (size(given.signature) > 2000) throw new No(400, "bad_request"); // a real one is under 1,000 bytes; its length costs gas
  const action = allowed(given);
  const purpose = PURPOSE[action.kind];

  const moves = action.kind === "pay" || action.kind === "send";
  const screened = await s.sanctions.screen(given.sender, moves ? action.recipient : null);
  // Making or recovering a wallet moves no money, so it doesn't wait for the list.
  if (screened !== "clear" && (moves || screened !== "list_unavailable")) throw new No(screened === "list_unavailable" ? 503 : 403, screened);

  let op: WireOperation;
  try {
    const [block, tip, nonce] = await Promise.all([
      s.chain("eth_getBlockByNumber", ["latest", false]), s.chain("eth_maxPriorityFeePerGas", []),
      given.initCode === "0x" ? nonceOf(given.sender, s) : "0x0" as Hex,
    ]);
    // The same allowance viem makes: the bundler refuses less.
    const priority = big(tip) * 2n;
    const max = (big((block as { baseFeePerGas?: unknown }).baseFeePerGas) * 12n * 2n) / 10n + priority;
    op = {
      ...given, nonce, callGasLimit: "0x0", verificationGasLimit: size(given.signature) > 300 ? toHex(PASSKEY_CHECK_GAS) : "0x0", preVerificationGas: "0x0",
      maxFeePerGas: toHex(max), maxPriorityFeePerGas: toHex(priority), paymasterAndData: "0x",
    };
  } catch (err) {
    if (err instanceof UpstreamError || err instanceof Unreachable) throw new No(502, "sponsor_down");
    throw err;
  }

  const sponsor = (method: string, params: unknown[]) => rpc(s.sponsorUrl, method, params);
  try {
    const stub = await sponsor("pm_getPaymasterStubData", [op, ENTRY_POINT, toHex(CHAIN_ID), {}]) as { paymasterAndData?: Hex };
    const gas = await sponsor("eth_estimateUserOperationGas", [{ ...op, paymasterAndData: stub.paymasterAndData }, ENTRY_POINT]) as Record<string, unknown>;
    op.callGasLimit = toHex(big(gas.callGasLimit));
    op.preVerificationGas = toHex(big(gas.preVerificationGas));
    if (op.verificationGasLimit === "0x0") op.verificationGasLimit = toHex(big(gas.verificationGasLimit));
  } catch (err) {
    throw refusal(err, "estimate");
  }

  // The most EntryPoint 0.6 could take from the sponsor for this, rounded up.
  const gasLimit = big(op.callGasLimit) + 3n * big(op.verificationGasLimit) + big(op.preVerificationGas);
  if (gasLimit > BigInt(LIMITS.gasPerOperation)) throw new No(403, "sponsor_refused");
  const gwei = inGwei(gasLimit * big(op.maxFeePerGas));
  if (gwei > LIMITS.perOperation) throw new No(503, "network_busy");
  const claimed = await s.ledger.claim({ wallet: op.sender.toLowerCase(), nonce: BigInt(op.nonce).toString(), purpose, source: s.source, gwei });
  if ("refused" in claimed) throw new No(429, claimed.refused);

  try {
    const paid = await sponsor("pm_getPaymasterData", [op, ENTRY_POINT, toHex(CHAIN_ID), {}]) as { paymasterAndData?: Hex };
    if (!isHex(paid?.paymasterAndData) || size(paid.paymasterAndData) < 20) throw new Unreachable("no sponsor data");
    op.paymasterAndData = paid.paymasterAndData;
  } catch (err) {
    // Only a clear no frees the place. After silence Coinbase may have agreed.
    if (err instanceof UpstreamError) await s.ledger.release(claimed.id);
    throw refusal(err, "sponsor");
  }
  await s.ledger.agreed(claimed.id, hashOf(op));
  return op;
}

/** Hand a signed operation to the bundler: only one we agreed to pay for, exactly as we agreed it. */
export async function send(body: unknown, s: Services): Promise<{ hash: Hex }> {
  const op = fields(body, FIELDS);
  allowed(op);
  const hash = hashOf(op);
  if (!(await s.ledger.isAgreed(hash))) throw new No(403, "not_allowed");
  try {
    await rpc(s.sponsorUrl, "eth_sendUserOperation", [op, ENTRY_POINT]);
  } catch (err) {
    if (err instanceof Unreachable) throw new No(502, "send_unsure");
    throw refusal(err, "send");
  }
  return { hash };
}

export async function status(body: unknown, s: Services): Promise<Status> {
  const hash = (body as { hash?: unknown } | null)?.hash;
  if (!isHex(hash) || size(hash) !== 32) throw new No(400, "bad_request");
  if (!(await s.ledger.isAgreed(hash))) throw new No(403, "not_allowed");
  try {
    const r = await rpc(s.sponsorUrl, "eth_getUserOperationReceipt", [hash]) as { success?: unknown; actualGasCost?: unknown; receipt?: { transactionHash?: Hex } } | null;
    const txHash = r?.receipt?.transactionHash;
    if (!isHex(txHash)) return { state: "waiting" };
    if (isHex(r?.actualGasCost)) await s.ledger.cost(hash, inGwei(BigInt(r.actualGasCost)));
    return { state: "done", success: r?.success === true, txHash };
  } catch {
    return { state: "waiting" };
  }
}

const hashOf = (op: WireOperation): Hex =>
  getUserOperationHash({
    chainId: CHAIN_ID, entryPointAddress: ENTRY_POINT, entryPointVersion: "0.6",
    userOperation: {
      sender: op.sender, initCode: op.initCode, callData: op.callData, paymasterAndData: op.paymasterAndData, signature: op.signature,
      nonce: big(op.nonce), callGasLimit: big(op.callGasLimit), verificationGasLimit: big(op.verificationGasLimit),
      preVerificationGas: big(op.preVerificationGas), maxFeePerGas: big(op.maxFeePerGas), maxPriorityFeePerGas: big(op.maxPriorityFeePerGas),
    },
  });
