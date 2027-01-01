// The sponsor relay: it IS the policy for what BitCorn pays for. The window hands over
// four things about an operation, and the ticket it came with; everything else, and everything sent to Coinbase, is
// put together here from what was understood.
import { getUserOperationHash } from "viem/account-abstraction";
import { encodeFunctionData, getAddress, isAddress, isAddressEqual, isHex, parseAbi, size, slice, toHex, type Address, type Hex } from "viem";
import { CHAIN_ID, ENTRY_POINT, WALLET_CODE, WALLET_CONTRACT, WALLET_CONTRACT_SLOT, walletAbi } from "../src/config.ts";
import { approvalEnds, COLLECT_SECONDS, describe, mostGas, mostGwei, type Action } from "../src/policy.ts";
import type { Offer, Sent, ServerCode, Status, Unsponsored, WireOperation } from "../src/protocol.ts";
import type { Claim, Claimed, Ledger, Source } from "./ledger.ts";
import { DOLLAR, LIMITS, type Purpose } from "./limits.ts";
import { big, look, outcome } from "./record.ts";
import type { Sanctions } from "./sanctions.ts";
import { rpc, Unreachable, UpstreamError, type Chain } from "./upstream.ts";

export class No extends Error {
  readonly status: number;
  readonly code: ServerCode;
  constructor(status: number, code: ServerCode) { super(code); this.status = status; this.code = code; }
}

export interface Services {
  chain: Chain;
  sponsorUrl: string;
  ledger: DurableObjectStub<Ledger>;
  /** The same kind of book, for counting questions that anybody can ask. */
  reads: DurableObjectStub<Ledger>;
  sanctions: DurableObjectStub<Sanctions>;
  /** Where the request came from: one internet connection, and the blocks around it. */
  source: Source;
}

const PURPOSE: Record<Action["kind"], Purpose> = { create: "create", pay: "move", send: "move", collect: "move", finish: "recover", recover: "recover" };
/** What counts for the limits in dollars. Money sent out and money brought in don't: nobody here can tell whose the other address is (SECURITY.md, "The limits in dollars"). */
const paysSomebody = (action: Action): bigint => {
  switch (action.kind) {
    case "pay": return action.amount;
    case "create": case "send": case "collect": case "finish": case "recover": return 0n;
  }
};
/** What also works without a ticket, for a wallet that belonged to a member: whoever lost everything may have no node. */
const ALONE: Partial<Record<Action["kind"], "recover" | "out">> = { send: "out", finish: "recover", recover: "recover" };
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

/** Any other contract could take our call and burn gas with it, so it gets nothing. */
async function assertGenuine(wallet: Address, { chain }: Services): Promise<void> {
  const [code, contract] = await Promise.all([chain("eth_getCode", [wallet, "latest"]), chain("eth_getStorageAt", [wallet, WALLET_CONTRACT_SLOT, "latest"])]);
  if (code !== WALLET_CODE || !isHex(contract) || size(contract) !== 32 || !isAddressEqual(slice(contract, 12), WALLET_CONTRACT)) throw new No(403, "not_allowed");
}
/** Finishing takes the starting key off, and that may be a member's recovery words. So only where no other key was ever added. */
async function assertUnfinished(wallet: Address, { chain }: Services): Promise<void> {
  if (big(await chain("eth_call", [{ to: wallet, data: encodeFunctionData({ abi: walletAbi, functionName: "nextOwnerIndex" }) }, "latest"])) !== 1n) throw new No(403, "not_allowed");
}

/**
 * Did this wallet's own key sign it? Asked of the wallet itself, the way EntryPoint does before it runs one. Anyone can hand us an operation we agreed
 * to with a false signature, and what is handed on counts for the wallet's day.
 */
async function assertSigned(op: WireOperation, hash: Hex, { chain }: Services): Promise<void> {
  const { sender, initCode, callData, paymasterAndData, signature } = op;
  const userOp = {
    sender, initCode, callData, paymasterAndData, signature, nonce: big(op.nonce), callGasLimit: big(op.callGasLimit), verificationGasLimit: big(op.verificationGasLimit),
    preVerificationGas: big(op.preVerificationGas), maxFeePerGas: big(op.maxFeePerGas), maxPriorityFeePerGas: big(op.maxPriorityFeePerGas),
  };
  const data = encodeFunctionData({ abi: validateAbi, functionName: "validateUserOp", args: [userOp, hash, 0n] });
  // A signature that isn't even one makes the wallet's contract give up.
  const said = await chain("eth_call", [{ from: ENTRY_POINT, to: sender, data }, "latest"]).catch((err) => {
    if (err instanceof UpstreamError && (err.code === 3 || /revert/i.test(err.message))) return null;
    throw err;
  });
  if (said === null || big(said) !== 0n) throw new No(403, "not_allowed");
}
const validateAbi = parseAbi([
  "struct Op { address sender; uint256 nonce; bytes initCode; bytes callData; uint256 callGasLimit; uint256 verificationGasLimit; uint256 preVerificationGas; uint256 maxFeePerGas; uint256 maxPriorityFeePerGas; bytes paymasterAndData; bytes signature; }",
  "function validateUserOp(Op userOp, bytes32 userOpHash, uint256 missingAccountFunds) returns (uint256)",
]);

type Way = Pick<Claim, "by" | "purpose">;
/**
 * Who this is counted to: the member whose ticket it came with, or, for getting back in and sending out, where it came from. The
 * three calls to Coinbase it takes are counted here, before the first of them is made. A ticket never leaves a member worse off than
 * none: what it can't pay for any more goes the other way, when there is one (the second in the list).
 */
async function countTo(ticket: unknown, kind: Action["kind"], sender: Address, { ledger, source }: Services): Promise<Way[]> {
  const wallet = sender.toLowerCase();
  const purpose = ALONE[kind];
  const alone: Way[] = purpose && (await ledger.knows(wallet)) ? [{ by: { source }, purpose }] : [];
  const paid = typeof ticket === "string" ? await ledger.redeem(ticket, wallet, PURPOSE[kind]) : null;
  if (paid) {
    if (await ledger.use("calls", 3, [[paid.member, LIMITS.perMember.calls]])) return [{ by: { member: paid.member }, purpose: paid.purpose }, ...alone];
    if (!alone.length) throw new No(429, "limit_member");
  }
  if (!alone.length) throw new No(403, ticket === undefined ? "members_only" : purpose === "recover" ? "wallet_unknown" : "ticket_ended");
  // When neighbours have used up a connection's calls, the wallet still has a few of its own. The connection's share of the pot still holds (claim).
  const { perSource, perWallet } = LIMITS.withoutTicket;
  const counted = (await ledger.use("alone", 3, source.map((s, i) => [s, perSource[i].calls]))) || (await ledger.use("own", 3, [[wallet, perWallet.calls]]));
  if (!counted) throw new No(429, "limit_source");
  return alone;
}

/** Decide whether BitCorn pays, and if so fill in the operation, ready to sign. At most 9 calls outside: 6 to the Base node and 3 to Coinbase. */
export async function prepare(body: unknown, s: Services): Promise<Offer> {
  const { ticket, page, ...asked } = (body ?? {}) as Record<string, unknown>;
  if (page !== undefined && !(typeof page === "string" && /^[0-9a-f]{24}$/.test(page))) throw new No(400, "bad_request");
  const given: Unsponsored = fields(asked, ["sender", "initCode", "callData", "signature"]);
  if (size(given.signature) > 2000) throw new No(400, "bad_request"); // a real one is under 1,000 bytes; its length costs gas
  const action = allowed(given);
  const moves = action.kind === "pay" || action.kind === "send";
  const collects = action.kind === "collect";
  // From the bytes that are signed and sent. Before it is made a plain number, and before anybody is asked anything.
  const pays = paysSomebody(action);
  if (pays > BigInt(LIMITS.dollars.aPayment * DOLLAR)) throw new No(403, "over_payment_cap");
  // A signature good for long could be asked about for as long, and USDC would turn down one that has ended.
  const left = collects ? Number(action.validBefore) - Math.floor(Date.now() / 1000) : 1;
  if (left <= 0) throw new No(409, "would_fail");
  if (left > COLLECT_SECONDS + 60) throw new No(403, "not_allowed");
  const found = await s.sanctions.screen(given.sender, moves ? action.recipient : collects ? action.from : null);
  // Where the money comes from is the member's own other wallet.
  const screened = collects && found === "recipient_listed" ? "own_wallet_listed" : found;
  // Making or recovering a wallet moves no money, so it doesn't wait for the list.
  if (screened !== "clear" && (moves || collects || screened !== "list_unavailable")) throw new No(screened === "list_unavailable" ? 503 : 403, screened);

  // Before anything is counted to it: also one that pays for nothing any more was used, and a move goes on without it.
  const before = typeof ticket === "string" && typeof page === "string" ? await s.ledger.usedElsewhere(ticket, page) : null;
  const ways = await countTo(ticket, action.kind, given.sender, s);

  let op: WireOperation;
  let block: Hex;
  let time: number;
  try {
    const there = given.initCode === "0x";
    const [newest, tip, wallet] = await Promise.all([
      s.chain("eth_getBlockByNumber", ["latest", false]), s.chain("eth_maxPriorityFeePerGas", []),
      look(s.chain, given.sender, "latest"), there && assertGenuine(given.sender, s), action.kind === "finish" && assertUnfinished(given.sender, s),
    ]);
    // The same allowance viem makes: the bundler refuses less.
    const priority = big(tip) * 2n;
    const max = (big((newest as { baseFeePerGas?: unknown }).baseFeePerGas) * 12n * 2n) / 10n + priority;
    block = toHex(big((newest as { number?: unknown }).number));
    time = Number(wallet.time);
    op = {
      ...given, nonce: toHex(there ? wallet.nonce : 0n), callGasLimit: "0x0", verificationGasLimit: size(given.signature) > 300 ? toHex(PASSKEY_CHECK_GAS) : "0x0", preVerificationGas: "0x0",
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
  const place = { wallet: op.sender.toLowerCase(), nonce: Number(BigInt(op.nonce)), gwei, block, time, pays: Number(pays) };
  let claimed: Claimed | undefined;
  for (const way of ways) {
    const said: Claimed = await s.ledger.claim({ ...place, ...way });
    // Refused both ways: the first is what the member can do something about.
    if ("id" in said || !claimed) claimed = said;
    if ("id" in said) break;
  }
  if (!claimed || "refused" in claimed) throw new No(429, claimed?.refused ?? "members_only");

  try {
    const paid = await sponsor("pm_getPaymasterData", [op, ENTRY_POINT, toHex(CHAIN_ID), {}]) as { paymasterAndData?: Hex };
    if (!isHex(paid?.paymasterAndData) || size(paid.paymasterAndData) < 20) throw new Unreachable("no sponsor data");
    op.paymasterAndData = paid.paymasterAndData;
  } catch (err) {
    // Only a clear no frees the place. After silence Coinbase may have agreed, and the book's timer looks at the place later.
    if (err instanceof UpstreamError) await s.ledger.release(claimed.id);
    throw refusal(err, "sponsor");
  }
  const until = approvalEnds(op.paymasterAndData, Math.floor(Date.now() / 1000));
  await s.ledger.agreed(claimed.id, { hash: hashOf(op), block, until });
  return { op, block, until, ...(before === null ? {} : { before }) };
}

/** Hand a signed operation to the bundler: only one we agreed to pay for, exactly as we agreed it. At most 4 calls outside. */
export async function send(body: unknown, s: Services): Promise<{ hash: Hex }> {
  const op = fields(body, FIELDS);
  allowed(op);
  const hash = hashOf(op);
  if (!(await s.ledger.isAgreed(hash))) throw new No(403, "not_allowed");
  // Before the Base node is asked anything. Never "nothing was sent": one of those before may have been the real one, and may have gone.
  if (!(await s.reads.count("sends", 1, [[hash, LIMITS.triesPerOperation]]))) throw new No(502, "send_unsure");
  try {
    // Its owner can point a wallet at another contract at any time, so look again. All of it before it counts for that wallet.
    if (op.initCode === "0x") await Promise.all([assertGenuine(op.sender, s), assertSigned(op, hash, s)]);
  } catch (err) {
    throw err instanceof No ? err : sendRefusal(err); // nobody could say: an earlier try with it may have gone
  }
  const may = await s.ledger.maySend(hash);
  if (may === "often enough") throw new No(502, "send_unsure"); // it went before, and that may have worked
  if (may !== "yes") throw may === "not agreed" ? new No(403, "not_allowed") : new No(429, "limit_wallet");
  try {
    await rpc(s.sponsorUrl, "eth_sendUserOperation", [op, ENTRY_POINT]);
  } catch (err) {
    const no = sendRefusal(err);
    if (no.code !== "send_unsure") await s.ledger.turnedAway(hash);
    throw no;
  }
  return { hash };
}

export async function status(body: unknown, s: Services): Promise<Status> {
  const { hash, sender, nonce, block, until, ...rest } = (body ?? {}) as Record<keyof Sent, unknown>;
  const small = (x: unknown): x is Hex => isHex(x) && size(x) >= 1 && size(x) <= 8;
  if (!isHex(hash) || size(hash) !== 32 || !isAddress(String(sender), { strict: false }) || !small(nonce) || !small(block)
    || !Number.isSafeInteger(until) || (until as number) < 0 || Object.keys(rest).length) throw new No(400, "bad_request");
  if (!(await s.reads.count("looks", 1, s.source.map((x, i) => [x, LIMITS.looks[i]])))) throw new No(429, "limit_source");
  const { status: said, gwei } = await outcome({ hash, sender: sender as Address, nonce, block, until: until as number }, s.chain);
  if (gwei !== undefined) await s.ledger.cost(hash, gwei, said.state === "done" && said.success);
  return said;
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
