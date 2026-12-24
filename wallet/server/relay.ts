// The sponsor relay: it IS the policy for what BitCorn pays for. The window hands over
// four things about an operation; everything else, and everything sent to Coinbase, is
// put together here from what was understood.
import { getUserOperationHash } from "viem/account-abstraction";
import { decodeEventLog, encodeEventTopics, encodeFunctionData, getAddress, isAddress, isAddressEqual, isHex, numberToHex, size, slice, toHex, type Address, type Hex } from "viem";
import { CHAIN_ID, ENTRY_POINT, entryPointAbi, WALLET_CODE, WALLET_CONTRACT, WALLET_CONTRACT_SLOT } from "../src/config.ts";
import { approvalEnds, describe, inGwei, mostGas, mostGwei, type Action } from "../src/policy.ts";
import type { Offer, Sent, ServerCode, Status, Unsponsored, WireOperation } from "../src/protocol.ts";
import type { Claim, Ledger, Source } from "./ledger.ts";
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
  /** Where the request came from: one internet connection, and the blocks around it. */
  source: Source;
}

const PURPOSE: Record<Action["kind"], Purpose> = { create: "create", pay: "move", send: "move", finish: "recover", recover: "recover" };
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

/**
 * A send is only turned away for certain when the bundler checked the operation and says why it can't run: these codes
 * (ERC-7769). Any other error is about the road and not the operation, which may have got through. Nor is it certain when the
 * nonce is used or the wallet already there: then what ran may have been this very operation.
 */
const TURNED_AWAY = new Set([-32500, -32501, -32502, -32503, -32504, -32505, -32506, -32507, -32521]);
const sendRefusal = (err: unknown): No => {
  const no = refusal(err, "send");
  return err instanceof UpstreamError && TURNED_AWAY.has(err.code) && !/AA10|AA25|nonce|already|known/i.test(err.message) ? no : new No(502, "send_unsure");
};

const big = (x: unknown): bigint => { if (!isHex(x)) throw new Unreachable("not a number"); return BigInt(x); };

const nonceCall = (sender: Address) => ({ to: ENTRY_POINT, data: encodeFunctionData({ abi: entryPointAbi, functionName: "getNonce", args: [sender, 0n] }) });

/** The next nonce of a genuine wallet. Any other contract could take our call and burn gas with it, so it gets nothing. */
async function nonceOf(sender: Address, s: Services): Promise<Hex> {
  const [code, contract, nonce] = await Promise.all([
    s.chain("eth_getCode", [sender, "latest"]), s.chain("eth_getStorageAt", [sender, WALLET_CONTRACT_SLOT, "latest"]),
    s.chain("eth_call", [nonceCall(sender), "latest"]),
  ]);
  if (code !== WALLET_CODE || !isHex(contract) || size(contract) !== 32 || !isAddressEqual(slice(contract, 12), WALLET_CONTRACT)) throw new No(403, "not_allowed");
  return toHex(big(nonce));
}

/** A place in the pots. When they are full, first the places nobody can use any more are given back, and then once more. */
async function takePlace(c: Claim, s: Services) {
  const first = await s.ledger.claim(c);
  if (!("refused" in first) || first.refused === "limit_wallet") return first;
  const ended = await s.ledger.ended(c.source);
  if (!ended.length) return first;
  try {
    const read = await Promise.all(ended.map(async (e) => ({ ...e, moved: big(await s.chain("eth_call", [nonceCall(e.wallet as Address), "latest"])) > BigInt(e.nonce) })));
    // The nonce hasn't moved: nothing ran there, not even through someone else's bundler.
    const never = read.filter((e) => !e.moved).map((e) => e.hash);
    // It has. A wallet in use moves its own, so that alone proves nothing: look for our operation. What ran is counted at its real cost.
    for (const e of read.filter((x) => x.moved).slice(0, 3)) {
      const { state } = await outcome({ hash: e.hash as Hex, sender: e.wallet as Address, nonce: toHex(e.nonce), block: e.block as Hex, until: e.until }, s);
      if (state === "never") never.push(e.hash);
    }
    await s.ledger.neverRan(never);
  } catch (err) {
    if (err instanceof UpstreamError || err instanceof Unreachable) return first;
    throw err;
  }
  return s.ledger.claim(c);
}

/** Decide whether BitCorn pays, and if so fill in the operation, ready to sign. */
export async function prepare(body: unknown, s: Services): Promise<Offer> {
  const given: Unsponsored = fields(body, ["sender", "initCode", "callData", "signature"]);
  if (size(given.signature) > 2000) throw new No(400, "bad_request"); // a real one is under 1,000 bytes; its length costs gas
  const action = allowed(given);
  const purpose = PURPOSE[action.kind];

  const moves = action.kind === "pay" || action.kind === "send";
  const screened = await s.sanctions.screen(given.sender, moves ? action.recipient : null);
  // Making or recovering a wallet moves no money, so it doesn't wait for the list.
  if (screened !== "clear" && (moves || screened !== "list_unavailable")) throw new No(screened === "list_unavailable" ? 503 : 403, screened);

  // Part 2 checks a member's membership token here, before anything is counted: then the pots below are for members only.

  // The three calls to Coinbase below, counted before the first of them is made.
  if (!(await s.ledger.use(s.source, "calls", 3))) throw new No(429, "limit_source");

  let op: WireOperation;
  let block: Hex;
  try {
    const [newest, tip, nonce] = await Promise.all([
      s.chain("eth_getBlockByNumber", ["latest", false]), s.chain("eth_maxPriorityFeePerGas", []),
      given.initCode === "0x" ? nonceOf(given.sender, s) : "0x0" as Hex,
    ]);
    // The same allowance viem makes: the bundler refuses less.
    const priority = big(tip) * 2n;
    const max = (big((newest as { baseFeePerGas?: unknown }).baseFeePerGas) * 12n * 2n) / 10n + priority;
    block = toHex(big((newest as { number?: unknown }).number));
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

  if (mostGas(op) > BigInt(LIMITS.gasPerOperation)) throw new No(403, "sponsor_refused");
  const gwei = mostGwei(op);
  if (gwei > LIMITS.perOperation) throw new No(503, "network_busy");
  const claimed = await takePlace({ wallet: op.sender.toLowerCase(), nonce: Number(BigInt(op.nonce)), purpose, source: s.source, gwei }, s);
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
  const until = approvalEnds(op.paymasterAndData, Math.floor(Date.now() / 1000));
  await s.ledger.agreed(claimed.id, { hash: hashOf(op), block, until });
  return { op, block, until };
}

/** Hand a signed operation to the bundler: only one we agreed to pay for, exactly as we agreed it. */
export async function send(body: unknown, s: Services): Promise<{ hash: Hex }> {
  const op = fields(body, FIELDS);
  allowed(op);
  const hash = hashOf(op);
  if (!(await s.ledger.isAgreed(hash))) throw new No(403, "not_allowed");
  if (!(await s.ledger.use(s.source, "calls", 1))) throw new No(429, "limit_source");
  try {
    await rpc(s.sponsorUrl, "eth_sendUserOperation", [op, ENTRY_POINT]);
  } catch (err) {
    throw sendRefusal(err);
  }
  return { hash };
}

/** The most blocks Base's own public node will search at once. */
const SEARCH = 200n;
/** How old something must be before "never" rests on it, so a node that is a little behind can't make a payment look unsent. */
const SURE_SECONDS = 30n;
const SURE_BLOCKS = 150n;
/** Searches in one answer. At a block every 0.2 seconds this is over 13 minutes, and Coinbase's yes lasts two. */
const SEARCHES = 20;

/**
 * What became of an operation, from the network's own record: the event EntryPoint writes for every operation that ran. So it
 * can be asked at any time, by anyone, and Coinbase isn't. "never" is said only when the operation isn't in the record, and has
 * been unable to run for half a minute or more: its nonce was used by another, or the sponsor's yes had run out.
 */
async function outcome({ hash, sender, nonce, block, until }: Sent, s: Services): Promise<Status> {
  const ends = BigInt(until);
  const blockAt = async (n: bigint | "latest") => {
    const b = await s.chain("eth_getBlockByNumber", [n === "latest" ? n : numberToHex(n), false]) as { number?: unknown; timestamp?: unknown } | null;
    return { number: big(b?.number), time: big(b?.timestamp) };
  };
  try {
    const head = await blockAt("latest");
    const topics = encodeEventTopics({ abi: entryPointAbi, eventName: "UserOperationEvent", args: { userOpHash: hash, sender } });
    let from = BigInt(block);
    for (let i = 0; i < SEARCHES && from <= head.number; i++, from += SEARCH) {
      const last = from + SEARCH - 1n < head.number ? await blockAt(from + SEARCH - 1n) : head;
      const logs = await s.chain("eth_getLogs", [{ address: ENTRY_POINT, topics, fromBlock: numberToHex(from), toBlock: numberToHex(last.number) }]);
      if (!Array.isArray(logs)) throw new Unreachable("no logs");
      if (logs.length) {
        const { transactionHash, data, topics: found } = logs[0] as { transactionHash: Hex; data: Hex; topics: [Hex, ...Hex[]] };
        const { args } = decodeEventLog({ abi: entryPointAbi, eventName: "UserOperationEvent", data, topics: found });
        await s.ledger.cost(hash, inGwei(args.actualGasCost));
        return { state: "done", success: args.success, txHash: transactionHash };
      }
      if (ends > 0n && last.time > ends && head.time > ends + SURE_SECONDS) return { state: "never" };
      if (last.number === head.number) {
        // Searched to the newest block. Was its nonce already used a while before that?
        const earlier = head.number - SURE_BLOCKS;
        if (earlier < BigInt(block) || (await blockAt(earlier)).time + SURE_SECONDS > head.time) return { state: "waiting" };
        const used = big(await s.chain("eth_call", [nonceCall(sender), numberToHex(earlier)])) > BigInt(nonce);
        return { state: used ? "never" : "waiting" };
      }
    }
    return { state: "waiting" };
  } catch {
    return { state: "waiting" };
  }
}

export async function status(body: unknown, s: Services): Promise<Status> {
  const { hash, sender, nonce, block, until, ...rest } = (body ?? {}) as Record<keyof Sent, unknown>;
  const small = (x: unknown): x is Hex => isHex(x) && size(x) >= 1 && size(x) <= 8;
  if (!isHex(hash) || size(hash) !== 32 || !isAddress(String(sender), { strict: false }) || !small(nonce) || !small(block)
    || !Number.isSafeInteger(until) || (until as number) < 0 || Object.keys(rest).length) throw new No(400, "bad_request");
  if (!(await s.ledger.use(s.source, "looks", 1))) throw new No(429, "limit_source");
  return outcome({ hash, sender: sender as Address, nonce, block, until: until as number }, s);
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
