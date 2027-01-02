// guards: money, trust, protocol
// catches: BitCorn paying for something it shouldn't, more than its limits, or the sponsor's address getting out
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { concatHex, decodeFunctionData, encodeAbiParameters, encodeFunctionResult, pad, toFunctionSelector, toHex, type Address, type Hex } from "viem";
import { getUserOperationHash } from "viem/account-abstraction";
import { privateKeyToAddress } from "viem/accounts";
import { CHAIN_ID, ENTRY_POINT, multicallAbi, networkFor, WALLET_CODE, WALLET_CONTRACT } from "../src/config.ts";
import { build, walletAddress, type Action } from "../src/policy.ts";
import { decode, encode, fromTab, VERSION } from "../src/conversation.ts";
import { DOLLAR, LIMITS } from "../server/limits.ts";
import { readSdnFile, screen, MAX_AGE_MS } from "../server/sanctions-list.ts";
import { isSponsorFor } from "../server/upstream.ts";
import { askTicket, treasury } from "../local/member.ts";
import { memberOf } from "../server/membership.ts";
import { RpcError, sdnFile, SPONSOR_KEY, startWorker } from "../local/worker.ts";

const LISTED: Address = `0x${"de".repeat(20)}`;
const BOB: Address = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const KEY = `0x${"aa".repeat(64)}` as Hex;
const PAYMASTER: Hex = `0x${"99".repeat(20)}`;
const ORIGIN = "https://wallet.test";

let worker: Awaited<ReturnType<typeof startWorker>>;
let asked: string[] = [];
let gas = 100_000;
let baseFee = 5_000_000;
let say: ((method: string) => unknown) | null = null;
let nonce = 0;
/** For wallets whose nonce isn't everyone's. */
const nonces = new Map<string, number>();
/** The block in which everyone's nonce came to be what it is. Before that it was one less. */
let moved = 0;
/** The network this node is on. `mute`: it finds nothing, whatever ran, and says so as if that were all. `refuses`: it doesn't search at all. `forgets`: it knows the state of its newest blocks only. */
let network: number = CHAIN_ID;
let mute = false;
let refuses: RpcError | null = null;
let forgets = false;
/** How many keys a wallet has ever had, and every question the Base node was asked. */
let keysEver = 1;
let chainAsked: string[] = [];
/** Whose operations it was asked to search for. */
let searchedFor: string[] = [];
let code: Hex = WALLET_CODE;
let contract: Address = WALLET_CONTRACT;
/** The network's newest block, a block a second, and the operations that ran: in which block, and whether it worked. */
const START = 1_000_000;
let head = START;
/** When that first block was made, in seconds. */
let began = 1_800_000_000;
/** By how many blocks the server that is asked for the newest one is ahead of the one that looks at a wallet: one address can lead to several. */
let fresher = 0;
const ran = new Map<string, { at: number; success: boolean; cost: number; nonce?: number; sender?: Address }>();
const block = (n: number) => ({ number: toHex(n), timestamp: toHex(began + n - START), baseFeePerGas: toHex(baseFee) });
const events = ({ topics, fromBlock, toBlock }: { topics: Hex[]; fromBlock: Hex; toBlock: Hex }) => {
  searchedFor.push(`0x${topics[2]?.slice(26)}`);
  if (refuses) throw refuses;
  if (mute) return [];
  if (Number(toBlock) - Number(fromBlock) >= 200 || Number(toBlock) > head) throw new RpcError(-32614, "eth_getLogs is limited to a 200 range"); // as Base's public node says
  return [...ran].filter(([hash, it]) => (topics[1] ? topics[1] === hash : pad(it.sender ?? "0x").toLowerCase() === topics[2].toLowerCase()) && it.at >= Number(fromBlock) && it.at <= Number(toBlock)).map(([hash, it]) => ({
    blockNumber: toHex(it.at), transactionHash: `0x${"22".repeat(32)}`, topics: [topics[0], hash, topics[2], pad(PAYMASTER)],
    data: encodeAbiParameters([{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }], [BigInt(it.nonce ?? 0), it.success, BigInt(it.cost), 1n]),
  }));
};

const NEXT_OWNER = toFunctionSelector("function nextOwnerIndex()");
const VALIDATE = toFunctionSelector("function validateUserOp((address,uint256,bytes,bytes,uint256,uint256,uint256,uint256,uint256,bytes,bytes),bytes32,uint256)");
/** A signature the wallet's own key didn't make. */
const FALSE: Hex = "0xbad0bad0";
/** One look at one block (record.ts): the network, the block's number and time, and a wallet's next nonce there. */
const looked = (data: Hex, tag: "latest" | Hex) => {
  const at = tag === "latest" ? head : Number(tag);
  if (at > head) throw new RpcError(-32000, "header not found");
  if (forgets && at < head - 128) throw new RpcError(-32000, "missing trie node");
  const [calls] = decodeFunctionData({ abi: multicallAbi, data }).args as unknown as [{ callData: Hex }[]];
  const wallet = `0x${calls[2].callData.slice(34, 74)}`;
  return encodeFunctionResult({ abi: multicallAbi, functionName: "aggregate", result: [BigInt(at), [network, began + at - START, nonces.get(wallet) ?? nonce - Number(at < moved)].map((x) => toHex(x, { size: 32 }))] });
};
const AGGREGATE = toFunctionSelector("function aggregate((address,bytes)[])");
const called = ({ data, from }: { data: Hex; from?: Address }, tag: "latest" | Hex) => data.startsWith(AGGREGATE) ? looked(data, tag) : data.startsWith(VALIDATE) ? toHex(from === ENTRY_POINT && !data.includes(FALSE.slice(2)) ? 0 : 1, { size: 32 }) : toHex(data.startsWith(NEXT_OWNER) ? keysEver : nonces.get(`0x${data.slice(34, 74)}`) ?? nonce, { size: 32 });
const outside: Parameters<typeof startWorker>[0] = {
    listed: [LISTED],
    chain: async (method, params) => (chainAsked.push(method), {
      eth_getBlockByNumber: () => block(params[0] === "latest" ? head + fresher : Number(params[0])), eth_maxPriorityFeePerGas: () => toHex(1_000_000), eth_chainId: () => "0x14a34",
      eth_getCode: () => code, eth_getStorageAt: () => pad(contract), eth_call: () => called(params[0], params[1]), eth_getLogs: () => events(params[0]),
    } as Record<string, () => unknown>)[method]?.(),
    sponsor: async (method) => {
      asked.push(method);
      const said = say?.(method);
      if (said !== undefined && said !== null) return said;
      if (method === "eth_estimateUserOperationGas") return { callGasLimit: toHex(gas), verificationGasLimit: toHex(gas), preVerificationGas: toHex(gas) };
      if (method === "eth_sendUserOperation") return `0x${"11".repeat(32)}`;
      return { paymasterAndData: PAYMASTER };
    },
};
const treasurer = treasury();
const start = (extra: Parameters<typeof startWorker>[1] = {}) => startWorker(outside, { bindings: { SUBSCRIPTION_PUBLIC_KEY: treasurer.publicKey }, ...extra });
before(async () => { worker = await start(); });
after(() => worker.stop());

/** The three limits in dollars, as USDC counts them. `rest`: what a member has left of a day after as many payments of the largest kind as leave something. */
const [ONE, MEMBERS, ALL] = [LIMITS.dollars.aPayment, LIMITS.dollars.aMemberADay, LIMITS.dollars.aDayInAll].map((d) => d * DOLLAR);
const whole = Math.ceil(MEMBERS / ONE) - 1;
const rest = MEMBERS - whole * ONE;

let next = 0;
/** A different wallet every time. */
const starter = () => privateKeyToAddress(toHex(++next, { size: 32 }));
const operation = (action: Action, self: Address) => ({ ...build(action, self), signature: "0x00" });
const making = (s = starter()) => operation({ kind: "create", starter: s, passkey: KEY, backup: null }, walletAddress(s));
const sending = (from: Address, to: Address = BOB) => operation({ kind: "send", recipient: to, amount: 1n }, from);

/**
 * The local server puts a connection away once nobody has used it for five seconds. A test that keeps this process busy for so long doesn't notice, and its next request goes into a
 * closed one: "fetch failed", ECONNRESET. So every request has a connection of its own.
 */
const reach = (at = worker) => (url: string, init: { headers?: object; [k: string]: unknown } = {}) => at.mf.dispatchFetch(url, { ...init, headers: { ...init.headers, connection: "close" } } as never);
/** The same for what a test asks the server's insides by miniflare's own road, which takes no such wish. A question that never arrived is asked once more; an answer, a no among them, never is. */
const onceMore = <T>(what: () => Promise<T>): Promise<T> => what().catch((err) => { if (["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"].includes(err?.cause?.code)) return what(); throw err; });
const bookOf = async (name: string, at = worker) => {
  const book = await onceMore(async () => { const all = await at.mf.getDurableObjectNamespace("LEDGER"); return { it: all.get(all.idFromName(name)) }; });
  return new Proxy(book.it, { get: (it, what) => (what === "then" ? undefined : (...args: unknown[]) => onceMore(async () => it[what](...args))) });
};
async function post(path: string, body: unknown, { ip = "1.0.113.1", origin = ORIGIN, at = worker } = {}) {
  const r = await reach(at)(`${ORIGIN}${path}`, { method: "POST", headers: { origin, "cf-connecting-ip": ip }, body: JSON.stringify(body) });
  const text = await r.text();
  assert.ok(!text.includes(SPONSOR_KEY) && !text.includes("sponsor.test"), "the sponsor's address got out");
  return { status: r.status as number, body: JSON.parse(text) };
}
const outcome = async (...args: Parameters<typeof post>) => { const { body } = await post(...args); return body.error ?? "paid"; };

const member = (n: number) => `02${n.toString(16).padStart(64, "0")}`;
/** A member nobody has met. */
const newMember = () => member(1_000_000 + ++next);
const ticketFor = (who: string, wallet: string | null = null, { at = worker, token = treasurer.token(who) } = {}) => askTicket(reach(at) as never, wallet, token);
/** What a member's node page has the window ask, with a ticket of its own each time: for the wallet itself, or for a new one. */
async function ask(op: { sender: string; initCode: string }, { who = newMember(), at = worker } = {}) {
  const { ticket } = await ticketFor(who, op.initCode === "0x" ? op.sender : null, { at });
  return post("/sponsor/prepare", { ...op, ticket }, { at });
}
const paid = async (...args: Parameters<typeof ask>) => { const { body } = await ask(...args); return body.error ?? "paid"; };

// catches: a stranger, a page, or anybody at all where no secret is set, taking a wallet off a member, who then can't get back in at BitCorn's cost; and one member's list changed through another's
test("only the operator's secret takes a wallet off a member's list, and only off that member's", async () => {
  const secret = "k".repeat(32), at = await start({ bindings: { SUBSCRIPTION_PUBLIC_KEY: treasurer.publicKey, OPERATOR_KEY: secret } }), short = await start({ bindings: { OPERATOR_KEY: "short" } });
  try {
    const [who, other, mine] = [newMember(), newMember(), walletAddress(starter()).toLowerCase()];
    assert.equal(await paid(sending(mine as Address), { who, at }), "paid");
    const say = async (body: object, headers: Record<string, string> = { authorization: `Bearer ${secret}` }, on = at) => { const r = await reach(on)(`${ORIGIN}/operator/wallets`, { method: "POST", headers, body: JSON.stringify(body) }); return [r.status, await r.json()]; };
    const off = { member: who, off: mine };
    const no = [403, { error: "operator_only" }];
    assert.deepEqual([await say(off, {}), await say(off, { authorization: `Bearer ${secret}x` }), await say(off, { authorization: `Bearer ${secret}`, origin: ORIGIN })], [no, no, no]);
    for (const [key, on] of [["short", short], ["", worker]] as const) assert.equal((await say(off, { authorization: `Bearer ${key}` }, on))[0], 404);
    assert.deepEqual(await say({ member: other, off: mine }), [200, { wallets: [], took: false }]);
    assert.deepEqual(await say({ member: who }), [200, { wallets: [mine], took: false }]);
    assert.deepEqual(await say(off), [200, { wallets: [], took: true }]);
  } finally { await at.stop(); await short.stop(); }
});

// catches: BitCorn paying to bring money in for somebody without a membership, outside a member's day, on a signature that has ended or is good for long, or from a listed address
test("bringing money in takes a ticket and a place in the member's day, a signature good for half an hour at most, and an address that isn't listed", async () => {
  const collecting = (self: Address, { ends = 1500, from = BOB as Address } = {}) => operation({
    kind: "collect", from, amount: 5n, validBefore: BigInt(Math.floor(Date.now() / 1000) + ends), nonce: toHex(++next, { size: 32 }), signature: `0x${"11".repeat(64)}1b`,
  }, self);
  const self = walletAddress(starter());
  assert.equal(await paid(collecting(self)), "paid");
  assert.equal(await outcome("/sponsor/prepare", collecting(self)), "members_only"); // known by now, and still not without a ticket
  assert.deepEqual([await paid(collecting(walletAddress(starter()), { ends: -5 })), await paid(collecting(walletAddress(starter()), { ends: 7200 })), await paid(collecting(walletAddress(starter()), { from: LISTED }))],
    ["would_fail", "not_allowed", "own_wallet_listed"]);
  // It counts with paying and sending, not beside them: a day of the one leaves none for the other.
  const who = newMember();
  const all: string[] = [];
  const mine = walletAddress(starter());
  const pay = operation({ kind: "pay", recipient: BOB, amount: 1n, tradeRef: `0x${"01".repeat(32)}` }, mine);
  for (nonce = 0; nonce <= LIMITS.perMember.aDay.move; nonce++) all.push(await paid(nonce % 2 ? pay : collecting(mine), { who }));
  assert.deepEqual(all, [...Array(LIMITS.perMember.aDay.move).fill("paid"), "limit_wallet"]);
  nonce = 0;
});

test("pays for a wallet's own actions, and asks Coinbase about nothing else", async () => {
  const first = starter();
  const from = walletAddress(first);
  for (const op of [
    making(), sending(from),
    operation({ kind: "pay", recipient: BOB, amount: 1n, tradeRef: `0x${"00".repeat(32)}` }, from),
    operation({ kind: "recover", passkey: KEY, removed: [] }, from),
  ]) assert.equal(await paid(op), "paid");
  // Any other contract could take our call and burn gas with it.
  code = "0x6001";
  assert.equal(await paid(sending(from)), "not_allowed");
  code = WALLET_CODE;
  contract = BOB;
  assert.equal(await paid(sending(from)), "not_allowed");
  contract = WALLET_CONTRACT;
  // Finishing takes the starting key off. Where other keys were ever added, that key can be a member's recovery words.
  const finishing = operation({ kind: "finish", starter: first, passkey: KEY, backup: `0x${"bb".repeat(64)}` }, from);
  keysEver = 2;
  assert.equal(await paid(finishing), "not_allowed");
  keysEver = 1;
  assert.equal(await paid(finishing), "paid");
  asked = [];
  const op = sending(from);
  for (const bad of [{ ...op, callData: `${op.callData}00` }, { ...op, initCode: making().initCode }]) assert.equal(await outcome("/sponsor/prepare", bad), "not_allowed");
  assert.equal(await outcome("/sponsor/prepare", { ...op, paymasterAndData: "0x" }), "bad_request");
  assert.equal(await outcome("/sponsor/prepare", op, { origin: "https://attacker.example" }), "own_page_only");
  assert.deepEqual(asked, []);
});

test("sends on only an operation it agreed to pay for, exactly as agreed", async () => {
  const { body: { op } } = await ask(making());
  assert.match((await post("/sponsor/send", { ...op, signature: "0x1234" })).body.hash, /^0x[0-9a-f]{64}$/);
  assert.equal(await outcome("/sponsor/send", { ...op, callGasLimit: "0xffffff", signature: "0x1234" }), "not_allowed");
  // The wallet was pointed at another contract after we agreed: the same bytes would now do something else.
  const { body: { op: later } } = await ask(sending(walletAddress(starter())));
  contract = BOB;
  asked = [];
  assert.equal(await outcome("/sponsor/send", { ...later, signature: "0x1234" }), "not_allowed");
  assert.deepEqual(asked, []);
  contract = WALLET_CONTRACT;
  assert.equal(await outcome("/sponsor/send", { ...later, signature: "0x1234" }), "paid");
});

// catches: a stranger having our Base node asked without end about one operation, by sending it with false signatures; a neighbour's true one turned away because of that; and one
// that went called "nothing was sent" once it was brought to us too often, so that it is paid again
test("one operation is brought to the Base node only so many times, whatever its signature, and past that nobody is told that nothing was sent", async () => {
  const most = LIMITS.triesPerOperation;
  const bring = async (op: object, signature: Hex) => { const all = []; for (let i = 0; i < most + 2; i++) all.push(await outcome("/sponsor/send", { ...op, signature }, { ip: "41.0.113.1" })); return all; };
  const { body: { op } } = await ask(sending(walletAddress(starter())));
  const { body: { op: honest } } = await ask(sending(walletAddress(starter())));
  chainAsked = [];
  assert.deepEqual(await bring(op, FALSE), [...Array(most).fill("not_allowed"), "send_unsure", "send_unsure"]);
  assert.equal(chainAsked.length, 3 * most);
  const said = await bring(honest, "0x1234");
  assert.deepEqual([said[0], said.at(-1), said.filter((x) => x !== "paid" && x !== "send_unsure")], ["paid", "send_unsure", []]);
});

test("only a no about the operation itself counts as not sent; anything else is not known", async () => {
  const answers = async (error: Error) => {
    const { body: { op } } = await ask(making());
    say = (m) => { if (m === "eth_sendUserOperation") throw error; };
    const said = await outcome("/sponsor/send", { ...op, signature: "0x1234" }, { ip: "40.0.113.1" });
    say = null;
    return said;
  };
  assert.equal(await answers(new RpcError(-32507, "invalid signature")), "sponsor_refused");
  assert.equal(await answers(new RpcError(-32500, "AA23 reverted")), "would_fail");
  for (const [code, message] of [[-32603, "internal error"], [-32005, "request timed out"], [0, "upstream timeout"], [-32000, "server error"], [-32602, "already known"],
    [-32500, "AA25 invalid account nonce"], [-32500, "AA10 sender already constructed"]] as const) assert.equal(await answers(new RpcError(code, message)), "send_unsure", message);
  assert.equal(await answers(new Error("no answer")), "send_unsure");
});

const hash = (n: number) => toHex(n, { size: 32 });
/** What the server says became of operation `n` of BOB's, at nonce 5. The sponsor's yes for it ended 120 s after START. */
const became = async (n: number, over = {}, at = worker) => (await post("/sponsor/status", { hash: hash(n), sender: BOB, nonce: "0x5", block: toHex(START), until: 1_800_000_120, ...over }, { at })).body;

test("what became of an operation comes from the network's record, however old, and never from Coinbase", async (t) => {
  t.after(() => { ran.clear(); [head, nonce, moved] = [START, 0, 0]; });
  const ask = async (n: number, over = {}) => (await became(n, over)).state;
  asked = [];
  nonce = 5;
  head = START + 100;
  assert.equal(await ask(2), "waiting"); // it can still run
  head = START + 150;
  assert.equal(await ask(2), "waiting"); // the sponsor's yes ran out, but only just
  head = START + 151;
  assert.equal(await ask(2), "never"); // and its nonce was never used
  assert.equal(await ask(2, { until: 0 }), "waiting"); // no end that we know of: it can run at any time
  // Another one used the nonce. That is sure once the network can't drop its block again.
  ran.set(hash(1), { at: START + 90, success: true, cost: 1, nonce: 5, sender: BOB });
  [nonce, moved] = [6, START + 90];
  assert.deepEqual([await ask(1), await ask(2)], ["done", "never"]);
  head = START + 119;
  assert.deepEqual([await ask(2), await ask(2, { until: 0 })], ["waiting", "waiting"]);
  head = START + 120;
  assert.deepEqual([await ask(2), await ask(2, { until: 0 })], ["never", "never"]);
  // One that ran and failed is as sure as that, and no sooner: in another block it could still work.
  ran.set(hash(1), { at: START + 90, success: false, cost: 1, nonce: 5, sender: BOB });
  assert.deepEqual(await became(1), { state: "done", success: false, txHash: `0x${"22".repeat(32)}` });
  head = START + 119;
  assert.equal(await ask(1), "waiting");
  // A month later, and the nonce was only used days after that yes had ended: it was still free when it did.
  ran.clear();
  head = START + 30 * 86_400;
  moved = START + 5 * 86_400;
  assert.equal(await ask(2, { block: toHex(START + 100) }), "never");
  assert.equal(await ask(2, { until: 0 }), "waiting");
  assert.deepEqual(asked, []);
  // However much there is to search, one question is a few calls. Asking again goes on from where that one stopped, and gets there.
  ran.set(hash(3), { at: START + 900, success: true, cost: 1, nonce: 5, sender: BOB });
  let said = { state: "waiting", block: toHex(START) };
  let questions = 0;
  for (; said.state === "waiting" && questions < 10; questions++) {
    chainAsked = [];
    said = await became(3, { block: said.block, until: 1_800_001_200 });
    assert.ok(chainAsked.length <= 3, chainAsked.join());
  }
  assert.deepEqual([said.state, questions], ["done", 5]);
  // But not past blocks so new that a node may not have them yet.
  head = START + 250;
  assert.equal((await became(4, { until: 0 })).block, toHex(START + 100));
});

// catches: a member told that a payment didn't go, and so paying twice, because a node left it out of its answer, was behind, or was on another network
test("a node that finds nothing is never proof that nothing ran", async (t) => {
  t.after(() => { ran.clear(); [head, nonce, moved, mute, network] = [START, 0, 0, false, CHAIN_ID]; });
  ran.set(hash(1), { at: START + 60, success: true, cost: 1, nonce: 5, sender: BOB });
  [nonce, moved, mute] = [6, START + 60, true];
  // The number was used, and the node shows nothing that used it. Now, when there are more blocks than one search, and a day later.
  for (const at of [100, 180, 400, 86_400]) {
    head = START + at;
    for (let block = toHex(START), i = 0; i < 6; i++) {
      const said = await became(1, { block });
      assert.equal(said.state, "waiting", String(at));
      block = said.block;
    }
  }
  mute = false;
  assert.equal((await became(1)).state, "done");
  // The same wallet on another network, where nothing of this ran.
  ran.clear();
  [nonce, moved, network] = [5, 0, 1];
  assert.equal((await became(1)).state, "waiting");
  // And a node that hasn't got the block it was agreed at.
  network = CHAIN_ID;
  assert.equal((await became(1, { block: toHex(head + 1) })).state, "waiting");
  assert.equal((await became(1)).state, "never");
});

// catches: a payment that went never being confirmed, to its member or in the book, by a node that doesn't keep old state; or one called "never" for that
test("a node that has forgotten old state still finds what went, and never makes a 'never' of what it can't say", async (t) => {
  const at = await start();
  t.after(async () => { ran.clear(); [head, nonce, moved, mute, forgets, began] = [START, 0, 0, false, false, 1_800_000_000]; await at.stop(); });
  forgets = true;
  ran.set(hash(1), { at: START + 500, success: true, cost: 1, nonce: 5, sender: BOB });
  [nonce, moved, head] = [6, START + 500, START + 86_400];
  const follow = async (questions: number) => {
    let said = { state: "waiting", block: toHex(START) };
    for (let i = 0; i < questions && said.state === "waiting"; i++) said = await became(1, { block: said.block });
    return said.state;
  };
  assert.equal(await follow(3), "done");
  mute = true;
  assert.equal(await follow(10), "waiting");
  mute = false;
  // The book: a place taken at its highest cost, and the timer still learns what it really cost.
  began = Math.floor(Date.now() / 1000) - 1000;
  head = START + 1000;
  const book = await ledger(at);
  const share = LIMITS.total.member * LIMITS.perMember.share;
  const by = { member: newMember() };
  const place = await book.claim({ wallet: BOB.toLowerCase(), nonce: 5, purpose: "move", by, gwei: share });
  await book.agreed(place.id, { hash: hash(1), block: toHex(START), until: Math.floor(Date.now() / 1000) - 100 });
  const fits = async (gwei: number) => "id" in (await book.claim({ wallet: "0xaa", nonce: 0, purpose: "move", by, gwei }));
  for (let i = 0; i < 40 && !(await fits(share - 1)); i++) await new Promise((r) => setTimeout(r, 250));
  assert.deepEqual([await fits(share - 1), await fits(share)], [true, false]); // counted, and not given back
});

// catches: nobody noticing that the Base node won't search, so that no payment can ever be confirmed; and its address, which can hold a key, in the log
test("a node that refuses to search is named as the trouble in the log, and its address isn't", async (t) => {
  const at = await start({ bindings: { SUBSCRIPTION_PUBLIC_KEY: treasurer.publicKey, RPC_URL: "https://node.test/key-0123456789" } });
  t.after(async () => { refuses = null; [head, nonce] = [START, 0]; await at.stop(); });
  [head, nonce] = [START + 100, 6];
  refuses = new RpcError(-32011, "no searches at https://node.test/key-0123456789");
  assert.equal((await became(1, {}, at)).state, "waiting");
  await new Promise((r) => setTimeout(r, 200));
  const log = at.logs.join("");
  assert.match(log, /-32011.*RPC_URL/);
  assert.ok(!log.includes("key-0123456789") && !log.includes("node.test"));
});

const hashOf = (op: any): Hex => getUserOperationHash({ chainId: CHAIN_ID, entryPointAddress: ENTRY_POINT, entryPointVersion: "0.6", userOperation: {
  ...op, ...Object.fromEntries(["nonce", "callGasLimit", "verificationGasLimit", "preVerificationGas", "maxFeePerGas", "maxPriorityFeePerGas"].map((f) => [f, BigInt(op[f])])) } });
const recovering = (from: Address) => operation({ kind: "recover", passkey: KEY, removed: [] }, from);
const alone = (op: object, ip = "6.0.113.1", at = worker) => outcome("/sponsor/prepare", op, { ip, at });
/** A wallet that a member's ticket has paid for. */
const known = async (at = worker) => {
  const wallet = walletAddress(starter());
  assert.equal(await paid(sending(wallet), { at }), "paid");
  return wallet;
};

// catches: BitCorn paying for someone whose membership the treasury didn't sign for, has ended, or lapsed; and the key left out read as "everyone"
test("only a full, unexpired token signed by the treasury counts as a member", async () => {
  const at = (token: string) => memberOf(token, treasurer.publicKey, 1_000_000);
  const good = { iat: 999_000, exp: 1_000_001 };
  assert.deepEqual(await at(treasurer.token(member(1), good)), { member: member(1) });
  const [head, , signature] = treasurer.token(member(1), good).split(".");
  const other = treasurer.token(member(2), good).split(".")[1];
  for (const [token, refused, key] of [
    [treasury().token(member(1), good), "bad_signature"],
    [`${head}.${other}.${signature}`, "bad_signature"],
    [treasurer.token(member(1), good, { alg: "none" }), "malformed"],
    [treasurer.token(member(1), { ...good, scope: "payment" }), "scope_insufficient"],
    [treasurer.token(member(1), { ...good, exp: 999_940 }), "expired"],
    [treasurer.token(member(1), { ...good, exp: undefined }), "expired"],
    [treasurer.token(member(1), { ...good, iss: "someone" }), "bad_issuer"],
    [treasurer.token("me", good), "bad_subject"],
    ["", "malformed"],
    // Our own setting, not there or not a key: never read as something wrong with the member's token.
    ...["", undefined, `"${treasurer.publicKey}"`, Buffer.from(treasurer.publicKey, "base64url").toString("hex"), treasurer.publicKey.slice(0, -4)].map((key) => [treasurer.token(member(1), good), "service_unconfigured", key ?? null] as const),
  ] as const) assert.deepEqual(await memberOf(token, key === null ? undefined : key ?? treasurer.publicKey, 1_000_000), { refused }, refused);
});

// catches: a ticket for anyone who asks, or the membership token being asked for by a page
test("a ticket is given to a member's node, and to nobody else", async () => {
  const good = await ticketFor(member(3), BOB);
  assert.match(good.ticket!, /^[0-9a-f]{48}$/);
  assert.equal((await ticketFor(member(3), BOB, { token: treasury().token(member(3)) })).error, "bad_signature");
  assert.equal((await ticketFor(member(3), BOB, { token: treasurer.token(member(3), { scope: "payment" }) })).status, 403);
  assert.equal((await ticketFor(member(3), "0x12")).error, "bad_request");
  const get = (headers: object, method = "POST") => reach()(`${ORIGIN}/ticket`, { method, headers, ...(method === "POST" ? { body: "{\"wallet\":null}" } : {}) });
  const authorization = `Bearer ${treasurer.token(member(3))}`;
  assert.equal((await get({ authorization })).status, 200);
  for (const origin of [ORIGIN, "http://192.168.1.20:3200", "null"]) assert.equal((await get({ authorization, origin })).status, 403, origin);
  assert.equal((await get({})).status, 401);
  // One member's node can't be made to fill the book with them.
  const all = await Promise.all(Array.from({ length: LIMITS.perMember.tickets + 1 }, () => ticketFor(member(4))));
  assert.equal(all.filter((x) => x.error === "limit_member").length, 1);
});

// catches: a stranger, or a member whose membership lapsed, having BitCorn pay for a wallet or a payment
test("no ticket: no new wallet and no payment, but a member's wallet can be got back into and emptied", async () => {
  const from = await known();
  asked = [];
  assert.equal(await alone(making()), "members_only");
  assert.equal(await alone(operation({ kind: "pay", recipient: BOB, amount: 1n, tradeRef: `0x${"01".repeat(32)}` }, from)), "members_only");
  for (const op of [recovering, sending]) assert.equal(await alone(op(walletAddress(starter()))), "members_only", "a wallet no member ever had");
  assert.deepEqual(asked, []);
  for (const op of [recovering, sending]) assert.equal(await alone(op(from)), "paid");
});

// catches: a payment that went offered again as new, where the browser's data was cleared since: only this tells the window that its request was open before (review F, 3)
test("a page is told whether another one came with its ticket first, also when the ticket pays for nothing any more; and nothing when nobody knows", async () => {
  const mine = walletAddress(starter());
  const { ticket } = await ticketFor(newMember(), mine);
  const [one, two] = ["ab", "cd"].map((x) => x.repeat(12));
  const before = async (more: object) => { const { status, body } = await post("/sponsor/prepare", { ...sending(mine), ...more }); assert.equal(status, 200); return body.before; };
  // However often the first one asks, and whether or not it heard the answer.
  assert.deepEqual([await before({ ticket, page: one }), await before({ ticket, page: one }), await before({ ticket, page: two }), await before({ ticket, page: one })], [false, false, true, false]);
  for (let i = 4; i < LIMITS.ticket.uses; i++) await before({ ticket, page: one });
  assert.equal(await outcome("/sponsor/prepare", { ...operation({ kind: "pay", recipient: BOB, amount: 1n, tradeRef: `0x${"01".repeat(32)}` }, mine), ticket, page: two }), "ticket_ended");
  assert.equal(await before({ ticket, page: two }), true); // a move goes on without it
  assert.deepEqual([await before({}), await before({ ticket: "ab".repeat(24), page: one })], [undefined, undefined]);
  assert.equal(await outcome("/sponsor/prepare", { ...sending(mine), ticket, page: "x" }), "bad_request");
});

// catches: a copied ticket paying for someone else's wallet, or using up its member's room
test("a ticket is for one wallet, for an hour, and for a few tries", async (t) => {
  const [mine, other] = [walletAddress(starter()), walletAddress(starter())];
  const pay = (from: Address) => operation({ kind: "pay", recipient: BOB, amount: 1n, tradeRef: `0x${"01".repeat(32)}` }, from);
  const { ticket, until } = await ticketFor(member(5), mine);
  assert.ok(until! - Date.now() / 1000 <= LIMITS.ticket.minutes * 60 + 1);
  for (const op of [pay(other), making()]) assert.equal(await alone({ ...op, ticket }), "ticket_ended");
  const said: string[] = [];
  for (let i = 0; i <= LIMITS.ticket.uses; i++) said.push(await alone({ ...pay(mine), ticket }));
  assert.deepEqual(said, [...Array(LIMITS.ticket.uses).fill("paid"), "ticket_ended"]);
  // An hour later.
  const keep = mkdtempSync(path.join(process.env.CLAUDE_JOB_DIR ? `${process.env.CLAUDE_JOB_DIR}/tmp` : tmpdir(), "book-"));
  let at = await start({ keep });
  t.after(async () => { await at.stop(); rmSync(keep, { recursive: true }); });
  const { ticket: old } = await ticketFor(member(5), mine, { at });
  assert.equal(await alone({ ...pay(mine), ticket: old }, "6.0.113.1", at), "paid");
  await at.stop();
  at = await start({ keep, ahead: LIMITS.ticket.minutes * 60_000 });
  assert.equal(await alone({ ...pay(mine), ticket: old }, "6.0.113.1", at), "ticket_ended");
});

// catches: a new-wallet ticket, copied or not, moving money, making wallet after wallet, or paying for getting into anybody's wallet and so putting it on this member's
// list, one it asked to make but didn't included
test("a ticket for a new wallet makes one, finishes that one, and gets back into the member's own; nothing else", async () => {
  const who = newMember();
  const { ticket } = await ticketFor(who);
  const [s, mine, strangers] = [starter(), walletAddress(starter()), walletAddress(starter())];
  await paid(sending(mine), { who }); // known as theirs
  const book = await ledger();
  assert.equal(await alone({ ...sending(mine), ticket }, "31.1.1.1"), "paid"); // as without a ticket
  assert.equal(await alone({ ...sending(strangers), ticket }), "ticket_ended");
  assert.equal(await alone({ ...recovering(strangers), ticket }), "wallet_unknown");
  assert.equal(await book.knows(strangers.toLowerCase()), false);
  // Asked to make a wallet that is there already, Coinbase says no. That doesn't make it this member's.
  const theirs = starter();
  const { ticket: second } = await ticketFor(who);
  say = (method) => { if (method === "eth_estimateUserOperationGas") throw new RpcError(-32500, "AA10 sender already constructed"); };
  assert.equal(await alone({ ...making(theirs), ticket: second }), "would_fail");
  say = null;
  assert.equal(await alone({ ...recovering(walletAddress(theirs)), ticket: second }), "wallet_unknown");
  assert.equal(await alone(sending(walletAddress(theirs))), "members_only");
  const { body: { op } } = await post("/sponsor/prepare", { ...making(s), ticket });
  assert.equal(await alone({ ...making(), ticket }), "ticket_ended");
  // Agreed to, and not known to have been made: somebody else can have made it since.
  assert.equal(await alone({ ...recovering(walletAddress(s)), ticket }), "wallet_unknown");
  await book.cost(hashOf(op), 1);
  for (const from of [walletAddress(s), mine]) assert.equal(await alone({ ...recovering(from), ticket }), "paid");
  // Finishing is part of making: it takes nothing from the member's day for getting back in.
  for (let i = 0; i < LIMITS.perMember.aDay.recover - 1; i++) assert.ok("id" in await book.claim({ wallet: `0xe${i}`, nonce: 0, purpose: "recover", by: { member: who }, gwei: 1 }));
  assert.equal((await book.claim({ wallet: "0xe9", nonce: 0, purpose: "recover", by: { member: who }, gwei: 1 })).refused, "limit_wallet");
});

// catches: a member getting more than a day's worth out of BitCorn, by having many wallets or by asking again without a ticket
// and a wallet somebody else made on a member's ticket keeping that member from their money, that day or any later one
test("without a ticket, all of one member's wallets share one day, but for a little that each has for itself; and a place that was a member's stays counted to them", async (t) => {
  const at = await start();
  t.after(() => at.stop());
  const book = await ledger(at);
  const [who, other] = [newMember(), newMember()];
  const place = async (wallet: string, purpose: string, by: object, nonce = 0) => {
    const r = await book.claim({ wallet, nonce, purpose, by, gwei: 1000 });
    if ("id" in r) { const hash = toHex(++next, { size: 32 }); await book.agreed(r.id, { hash, block: "0x1", until: 0 }); await book.cost(hash, 1000); }
    return r.refused ?? "yes";
  };
  const from = { source: ["a", "b", "c"] };
  const [{ out }, own] = [LIMITS.withoutTicket.perMember.aDay, LIMITS.withoutTicket.perWallet.aDay];
  const said: string[] = [];
  for (let i = 0; i < 3; i++) await place(`0xa${i}`, "create", { member: who });
  for (let i = 0; i <= out; i++) said.push(await place("0xa0", "out", from, i));
  assert.deepEqual(said, [...Array(out).fill("yes"), "limit_wallet"]);
  for (const other of ["0xa1", "0xa2"]) {
    const its: string[] = [];
    for (let i = 0; i <= own.out; i++) its.push(await place(other, "out", from, i));
    assert.deepEqual(its, [...Array(own.out).fill("yes"), "limit_wallet"], other);
  }
  await place("0xb0", "create", { member: other });
  assert.equal(await place("0xb0", "out", from), "yes");
  // Five recoveries with tickets, each asked for again without one: the sixth is still one too many.
  const { recover } = LIMITS.perMember.aDay;
  for (let i = 0; i < recover; i++) { await place("0xb0", "recover", { member: other }, i); await book.claim({ wallet: "0xb0", nonce: i, purpose: "recover", by: from, gwei: 1 }); }
  assert.equal(await place("0xb0", "recover", { member: other }, recover), "limit_wallet");
});

// catches: many wallets agreed to first and all sent afterwards, past the day; and a stranger using the day up with false signatures
test("without a ticket, what was handed on to be sent counts for the day at once, and what was turned away doesn't", async (t) => {
  const at = await start();
  t.after(() => at.stop());
  const book = await ledger(at);
  const who = newMember();
  const [{ out }, own] = [LIMITS.withoutTicket.perMember.aDay, LIMITS.withoutTicket.perWallet.aDay];
  const agree = async (wallet: string, nonce: number): Promise<Hex> => {
    const r = await book.claim({ wallet, nonce, purpose: "out", by: { source: ["a", "b", "c"] }, gwei: 1 });
    if ("refused" in r) return r.refused;
    const hash = toHex(++next, { size: 32 });
    await book.agreed(r.id, { hash, block: "0x1", until: Math.floor(Date.now() / 1000) + 120 });
    return hash;
  };
  const others = Array.from({ length: out - own.out }, (_, i) => `0xf${i + 1}`);
  for (const w of ["0xf0", ...others]) await book.claim({ wallet: w, nonce: 0, purpose: "move", by: { member: who }, gwei: 1 });
  // One wallet has used up its own two. Then everything is agreed to, before any of it is sent.
  for (let i = 0; i < own.out; i++) await book.cost(await agree("0xf0", i), 1);
  const last = await agree("0xf0", own.out);
  const all = await Promise.all(others.map((w) => agree(w, 0)));
  for (const hash of all) { assert.equal(await book.maySend(hash), "yes"); await book.turnedAway(hash); }
  assert.match(await agree("0xf0", own.out), /^0x/); // a stranger's false signatures have used up nothing
  for (const hash of all) assert.equal(await book.maySend(hash), "yes");
  assert.deepEqual([await book.maySend(last), await agree("0xf0", own.out)], ["day over", "limit_wallet"]);
});

// catches: a place held for a day because the same operation was agreed for two of them, because Coinbase's answer never came, or because somebody
// kept asking and so kept putting the timer off; and one given back though something ran there
test("the timer looks at every place: one agreed both ways, and one Coinbase never answered about", async (t) => {
  const keep = mkdtempSync(path.join(process.env.CLAUDE_JOB_DIR ? `${process.env.CLAUDE_JOB_DIR}/tmp` : tmpdir(), "book-"));
  let at = await start({ keep, ahead: -20 * 60_000 });
  t.after(async () => { await at.stop(); rmSync(keep, { recursive: true }); [began, head] = [1_800_000_000, START]; });
  const now = Math.floor(Date.now() / 1000);
  [began, head] = [now - 2000, START + 2000];
  let book = await ledger(at);
  const [both, silent, ranThere] = Array.from({ length: 3 }, () => walletAddress(starter()));
  const from = { source: ["a", "b", "c"] };
  const place = (wallet: Address, purpose: string, by: object, pays = 0) => book.claim({ wallet: wallet.toLowerCase(), nonce: 0, purpose, by, gwei: 1000, block: toHex(START + 700), pays });
  const same = toHex(++next, { size: 32 });
  for (const [purpose, by] of [["move", { member: newMember() }], ["out", from]] as const) await book.agreed((await place(both, purpose, by)).id, { hash: same, block: toHex(START + 700), until: now - 1100 });
  for (const w of [silent, ranThere]) await place(w, "out", from); // and no answer
  nonces.set(ranThere.toLowerCase(), 1);
  ran.set(toHex(++next, { size: 32 }), { at: START + 750, success: true, cost: 600e9, nonce: 0, sender: ranThere });
  // A member's whole day in dollars, and no answer about any of it. Something ran at each of those places.
  const payer = { member: newMember() };
  for (let used = 0; used < MEMBERS; used += ONE) {
    const wallet = walletAddress(starter());
    nonces.set(wallet.toLowerCase(), 1);
    ran.set(toHex(++next, { size: 32 }), { at: START + 750, success: true, cost: 1, nonce: 0, sender: wallet });
    assert.ok("id" in await place(wallet, "move", payer, Math.min(ONE, MEMBERS - used)));
  }
  await at.stop();
  at = await start({ keep });
  book = await ledger(at);
  // Anyone, without a pause: any request sets the timer, and none may put it off.
  for (let i = 0; i < 16; i++) {
    await book.release((await place(walletAddress(starter()), "out", { source: [`x${i}`, `y${i}`, `z${i}`] })).id);
    await new Promise((r) => setTimeout(r, 250));
  }
  // What is left of one connection's share says what is still held.
  const share = LIMITS.total.out * LIMITS.withoutTicket.perSource[0].share;
  const fits = async (gwei: number) => { const r = await book.claim({ wallet: "0xaa", nonce: 0, purpose: "out", by: from, gwei }); if ("id" in r) await book.release(r.id); return "id" in r; };
  assert.deepEqual([await fits(share - 600), await fits(share - 599)], [true, false]); // only what ran, at what it cost
  assert.equal((await place(walletAddress(starter()), "move", payer, 1)).refused, "over_member_day");
});

// catches: one member moving their wallet's number by hand and so keeping us asking the Base node all day; places nobody can explain holding up the others; and one that the
// record explains late never getting its real cost
test("what nobody can explain is looked for more and more rarely, so many times an hour for all together, and is counted once the record shows it", async (t) => {
  const keep = mkdtempSync(path.join(process.env.CLAUDE_JOB_DIR ? `${process.env.CLAUDE_JOB_DIR}/tmp` : tmpdir(), "book-"));
  const AGO = 300;
  let at = await start({ keep, ahead: -AGO * 1000 }); // this part is played five minutes ago
  t.after(async () => { ran.clear(); [head, began, mute] = [START, 1_800_000_000, false]; await at.stop(); rmSync(keep, { recursive: true }); });
  const then = Math.floor(Date.now() / 1000) - AGO;
  [began, head, mute] = [then - 1000, START + 1000, true];
  let book = await ledger(at);
  const [by, share] = [{ member: newMember() }, LIMITS.total.member * LIMITS.perMember.share];
  /** A place whose number was used, and nothing shows by what. */
  const place = async (hash: Hex, until: number, who: object, gwei: number) => {
    const wallet = walletAddress(starter()).toLowerCase() as Address;
    nonces.set(wallet, 1);
    await book.agreed((await book.claim({ wallet, nonce: 0, purpose: "move", by: who, gwei })).id, { hash, block: toHex(START + 900), until });
    return wallet;
  };
  const shown = toHex(++next, { size: 32 });
  const late = await place(shown, then - 100, by, share);
  const old = await place(toHex(++next, { size: 32 }), then - 6 * 60 * 60, { member: newMember() }, 1);
  const others: string[] = [];
  for (let i = 0; i < 38; i++) others.push(await place(toHex(++next, { size: 32 }), then - 99, { member: newMember() }, 1));
  const allSeen = () => [late, old, ...others].every((w) => searchedFor.includes(w));
  for (let i = 0; i < 40 && !allSeen(); i++) await new Promise((r) => setTimeout(r, 250));
  assert.ok(allSeen());
  await at.stop();

  // Now. The one of six hours ago has time; the others are due. Fifteen looks are left of this hour, with the twelve that the timer may have begun by then.
  head += AGO;
  mute = false;
  ran.set(shown, { at: START + 950, success: true, cost: 1e9, nonce: 0, sender: late });
  searchedFor = [];
  at = await start({ keep });
  book = await ledger(at);
  assert.equal(await book.use("again", LIMITS.again - 9 - 36, [["all", LIMITS.again]]), true);
  // One that is looked at for the first time isn't held up by them. Nobody used it.
  const fresh = { member: newMember() };
  const free = walletAddress(starter()).toLowerCase();
  nonces.set(free, 0);
  await book.agreed((await book.claim({ wallet: free, nonce: 0, purpose: "move", by: fresh, gwei: share })).id, { hash: toHex(++next, { size: 32 }), block: toHex(START + 900), until: then });
  await new Promise((r) => setTimeout(r, 6000));
  const room = async (who: object, gwei: number) => { const r = await book.claim({ wallet: walletAddress(starter()).toLowerCase(), nonce: 0, purpose: "move", by: who, gwei }); if ("id" in r) await book.release(r.id); return "id" in r; };
  assert.deepEqual([await room(by, share - 1), await room(by, share), await room(fresh, share)], [true, false, true]);
  assert.ok(!searchedFor.includes(old));
  assert.ok(searchedFor.length <= 15, String(searchedFor.length));
});

// catches: a place asked for at a number whose payment is settled already, as when the Base node is behind, kept at its highest cost and asked about every second for a day
test("a place at a number that a settled payment has used is settled with it", async (t) => {
  const at = await start();
  t.after(async () => { ran.clear(); [head, began, nonce, moved] = [START, 1_800_000_000, 0, 0]; await at.stop(); });
  const now = Math.floor(Date.now() / 1000);
  [began, head, nonce, moved] = [now - 1000, START + 1000, 1, START + 850];
  const book = await ledger(at);
  const [by, share, wallet] = [{ member: newMember() }, LIMITS.total.member * LIMITS.perMember.share, walletAddress(starter())];
  const [paidOne, other] = [toHex(++next, { size: 32 }), toHex(++next, { size: 32 })];
  ran.set(paidOne, { at: START + 850, success: true, cost: 1e9, nonce: 0, sender: wallet });
  const place = async (purpose: string, hash: Hex, gwei: number) => book.agreed((await book.claim({ wallet: wallet.toLowerCase(), nonce: 0, purpose, by, gwei })).id, { hash, block: toHex(START + 800), until: now - 100 });
  await place("move", paidOne, 5);
  await book.cost(paidOne, 1);
  await place("recover", other, share - 1);
  const fits = async (gwei: number) => "id" in (await book.claim({ wallet: "0xaa", nonce: 0, purpose: "move", by, gwei }));
  for (let i = 0; i < 24 && !(await fits(share - 1)); i++) await new Promise((r) => setTimeout(r, 250));
  assert.deepEqual([await fits(share - 1), await fits(share)], [true, false]); // only what ran, at what it cost
});

// catches: one member registering wallet after wallet, each with room of its own without a ticket
test("BitCorn remembers only so many wallets of one member, and makes no more than it remembers", async (t) => {
  const at = await start();
  t.after(() => at.stop());
  const book = await ledger(at);
  const who = newMember();
  const { wallets } = LIMITS.perMember;
  // Not by making them, which is a few a day, but by naming ones that exist.
  for (let i = 0; i <= wallets; i++) assert.ok("id" in await book.claim({ wallet: `0xc${i}`, nonce: 0, purpose: "move", by: { member: who }, gwei: 1 }));
  assert.deepEqual([await book.knows(`0xc${wallets - 1}`), await book.knows(`0xc${wallets}`)], [true, false]);
  const making = (wallet: string, member: string) => book.claim({ wallet, nonce: 0, purpose: "create", by: { member }, gwei: 1 });
  assert.equal((await making("0xd1", who)).refused, "limit_new_wallets");
  assert.ok("id" in await making("0xd1", newMember()));
});

test("two requests at once can't both take a member's last place for a new wallet", async () => {
  const who = newMember();
  const all = await Promise.all(Array.from({ length: LIMITS.perMember.aDay.create + 3 }, () => paid(making(), { who })));
  assert.equal(all.filter((x) => x === "paid").length, LIMITS.perMember.aDay.create);
  assert.equal(all.filter((x) => x === "limit_new_wallets").length, 3);
  assert.equal(await paid(making()), "paid"); // another member still can
});

test("one member can't go past their own day, whichever wallet it is from, and it costs no other member theirs", async () => {
  const who = newMember();
  const wallets = [walletAddress(starter()), walletAddress(starter())];
  const all: string[] = [];
  const pay = (from: Address) => operation({ kind: "pay", recipient: BOB, amount: 1n, tradeRef: `0x${"01".repeat(32)}` }, from);
  for (nonce = 0; nonce <= LIMITS.perMember.aDay.move; nonce++) all.push(await paid(pay(wallets[nonce % 2]), { who }));
  assert.deepEqual(all, [...Array(LIMITS.perMember.aDay.move).fill("paid"), "limit_wallet"]);
  assert.equal(await paid(recovering(wallets[0]), { who }), "paid"); // getting back in is counted apart
  assert.equal(await paid(sending(wallets[0]), { who }), "paid"); // and their money can still leave, as it could without a ticket
  assert.equal(await paid(sending(walletAddress(starter()))), "paid");
  nonce = 0;
});

// catches: a stranger who asks, and signs nothing, or falsely, taking a wallet's own room: at the nonce it has now, at those it has used since, and by
// handing us what was agreed when nobody can say what became of it
test("a stranger asking about your wallet can't use up its day", async () => {
  const [{ recover }, own] = [LIMITS.withoutTicket.perMember.aDay, LIMITS.withoutTicket.perWallet.aDay];
  const victim = await known();
  for (let i = 0; i < recover + 2; i++) assert.equal(await alone(recovering(victim), `${50 + (i % 4)}.9.113.1`), "paid");
  const theirs: object[] = [];
  for (nonce = 1; nonce <= recover + 1; nonce++) theirs.push((await post("/sponsor/prepare", recovering(victim), { ip: `${50 + (nonce % 4)}.9.113.1` })).body.op);
  asked = [];
  say = (method) => { if (method === "eth_sendUserOperation") throw new RpcError(-32500, "AA25 invalid account nonce"); }; // it can have run: not a clear no
  for (const op of theirs) assert.equal(await outcome("/sponsor/send", { ...op, signature: FALSE }, { ip: "55.9.113.1" }), "not_allowed");
  say = null;
  assert.deepEqual(asked, []); // nor does Coinbase hear of it
  // Your own key does, and then there is an end to it.
  for (let i = 0; i < Math.max(own.recover, recover); i++, nonce++) {
    const { body } = await post("/sponsor/prepare", recovering(victim), { ip: "21.0.113.1" });
    assert.equal(await outcome("/sponsor/send", { ...body.op, signature: "0x1234" }, { ip: "21.0.113.1" }), "paid", String(i));
  }
  assert.equal(await alone(recovering(victim), "21.0.113.1"), "limit_wallet");
  nonce = 0;
});

// catches: a stranger behind a shared address keeping its other members from paying, from getting back in, or from sending what was agreed
test("one connection can't ask without end; its neighbours can still pay, recover and send", async (t) => {
  const keep = mkdtempSync(path.join(process.env.CLAUDE_JOB_DIR ? `${process.env.CLAUDE_JOB_DIR}/tmp` : tmpdir(), "book-"));
  let at = await start({ keep });
  t.after(async () => { await at.stop(); rmSync(keep, { recursive: true }); });
  const ip = "22.0.113.1";
  const { calls } = LIMITS.withoutTicket.perSource[0];
  const [named, member1] = [await known(at), await known(at)];
  const { body: agreed } = await post("/sponsor/prepare", recovering(named), { ip, at });
  asked = [];
  const most = calls / 3 + LIMITS.withoutTicket.perWallet.calls / 3; // the connection's, and then the wallet's own
  const all = await Promise.all(Array.from({ length: most + 2 }, () => alone(recovering(named), ip, at)));
  assert.deepEqual([all.filter((x) => x === "paid").length, all.filter((x) => x === "limit_source").length], [most - 1, 3]);
  assert.equal(asked.length, (most - 1) * 3); // every call to Coinbase was counted, and what was refused made none
  const sends: string[] = [];
  for (let i = 0; i <= LIMITS.sendsPerOperation; i++) sends.push(await outcome("/sponsor/send", { ...agreed.op, signature: "0x1234" }, { ip, at }));
  assert.deepEqual(sends, [...Array(LIMITS.sendsPerOperation).fill("paid"), "send_unsure"]);
  assert.equal(await alone(recovering(member1), ip, at), "paid"); // that wallet has room of its own
  assert.equal(await paid(sending(member1), { at }), "paid"); // and with a ticket it isn't counted to the connection at all
  // The calls come back on the hour.
  await at.stop();
  at = await start({ keep, ahead: 60 * 60 * 1000 });
  assert.equal(await alone(recovering(named), ip, at), "paid");
});

// catches: one connection filling the whole pot for getting back in, by naming wallets
test("without a ticket, a connection is held to its share of the pot, and all of them to the pot; with a ticket a member isn't held up by either", async (t) => {
  const at = await start();
  t.after(() => at.stop());
  [gas, baseFee] = [Math.floor((LIMITS.gasPerOperation / 5) * 0.4), 5_000_000 * 10]; // a dearer day: a few fill the share
  t.after(() => { [gas, baseFee] = [100_000, 5_000_000]; });
  const wallets: Address[] = [];
  for (let i = 0; i < 7; i++) wallets.push(await known(at));
  const [mine, ...others] = wallets;
  const said: string[] = [];
  for (const w of others) said.push(await alone(recovering(w), "100.1.1.1", at));
  assert.deepEqual([said[0], said.at(-1)], ["paid", "limit_source"]);
  assert.equal(await alone(recovering(mine), "100.1.1.1", at), "limit_source");
  assert.equal(await alone(recovering(mine), "120.0.0.1", at), "paid");
  // Strangers from everywhere fill all of it.
  const book = await ledger(at);
  for (let i = 0, said = {}; !("refused" in said); i++) said = await book.claim({ wallet: `0x${i}`, nonce: 0, purpose: "recover", by: { source: [`a${i}`, `b${i}`, `c${i}`] }, gwei: 100_000 });
  assert.equal(await alone(recovering(others[4]), "130.0.0.1", at), "limit_total");
  assert.equal(await paid(recovering(others[4]), { at }), "paid");
});

// catches: the owner of one wallet moving its nonce by hand and holding a place at each, from many connections, until nobody else can get back in
test("without a ticket, one member's wallets can't hold a pot, however fast their nonces move, and none of them is without its first places for it", async (t) => {
  const at = await start();
  t.after(() => at.stop());
  const book = await ledger(at);
  const [who, gwei] = [newMember(), 100_000];
  for (const [wallet, member] of [["0xa0", who], ["0xa1", who], ["0xb0", newMember()]]) await book.claim({ wallet, nonce: 0, purpose: "move", by: { member }, gwei: 1 });
  const places = async (wallet: string) => {
    for (let nonce = 0; ; nonce++) {
      const r = await book.claim({ wallet, nonce, purpose: "recover", by: { source: [`a${++next}`, `b${next}`, `c${next}`] }, gwei });
      if ("refused" in r) return [nonce, r.refused];
    }
  };
  const [share, own] = [(LIMITS.total.recover * LIMITS.withoutTicket.perMember.share) / gwei, LIMITS.withoutTicket.perWallet.aDay.recover];
  assert.deepEqual([await places("0xa0"), await places("0xa1"), await places("0xb0")], [[share, "limit_member"], [own, "limit_member"], [share, "limit_member"]]);
});

test("everyone together can't go past the day's total, and one pot can't empty another", async () => {
  // Each at nearly the most one operation may be counted at. 0.014 gwei: the price the server works out from the mock chain.
  gas = Math.floor((LIMITS.gasPerOperation / 5) * 0.99);
  gas = Math.floor(gas * 0.8);
  baseFee = 5_000_000 * 10; // a dearer day, so it takes tens of wallets and not hundreds
  const all: string[] = [];
  while (all.at(-1) !== "limit_total" && all.length < 60) all.push(await paid(making()));
  const each = Math.ceil(gas * 5 * 0.122);
  const taken = all.filter((x) => x === "paid").length;
  assert.equal(all.at(-1), "limit_total");
  assert.ok(taken > 0 && taken * each <= LIMITS.total.create, `${taken} at ${each}`);
  assert.equal(await paid(sending(walletAddress(starter()))), "paid");
  baseFee *= 10;
  assert.equal(await paid(sending(walletAddress(starter()))), "network_busy");
  baseFee = 5_000_000;
  gas *= 2;
  assert.equal(await paid(sending(walletAddress(starter()))), "sponsor_refused");
  gas = 100_000;
});

test("a clear no doesn't free a place that another request is still using", async (t) => {
  const at = await start();
  t.after(() => at.stop());
  // Two at once about the same new wallet: one is refused, the other agreed. The agreed one must still be counted.
  const who = newMember();
  let n = 0;
  say = (m) => { if (m === "pm_getPaymasterData" && n++ === 0) throw new RpcError(-32001, "no"); };
  for (let i = 0; i < LIMITS.perMember.aDay.create; i++) {
    n = 0;
    const op = making();
    const both = await Promise.all([paid(op, { who, at }), paid(op, { who, at })]);
    assert.deepEqual(both.sort(), ["paid", "sponsor_refused"]);
  }
  say = null;
  assert.equal(await paid(making(), { who, at }), "limit_new_wallets");
});

test("a clear no from Coinbase gives the place back; silence doesn't", async (t) => {
  const at = await start();
  t.after(() => at.stop());
  const who = newMember();
  const tries = LIMITS.perMember.aDay.create + 1;
  say = (m) => { if (m === "pm_getPaymasterData") throw new RpcError(-32001, "called address not in allowlist"); };
  for (let i = 0; i < tries; i++) assert.equal(await paid(making(), { who, at }), "sponsor_refused");
  say = (m) => { if (m === "pm_getPaymasterData") throw new Error("no answer"); };
  for (let i = 0; i < tries - 1; i++) assert.equal(await paid(making(), { who, at }), "sponsor_down");
  say = null;
  assert.equal(await paid(making(), { who, at }), "limit_new_wallets");
});

const paying = (from: Address, amount: number | bigint) => operation({ kind: "pay", recipient: BOB, amount: BigInt(amount), tradeRef: toHex(++next, { size: 32 }) }, from);

// catches: BitCorn passing on a payment larger than one may be, or more in a day than a member or all of them together may pay, several asked at the same moment included; and any
// of that standing between a member and their own money
test("payments stop at each of the three limits in dollars, to the last fraction of a cent, and sending out at none", async (t) => {
  const at = await start();
  t.after(() => at.stop());
  const wallet = () => walletAddress(starter());
  const who = newMember();
  [asked, chainAsked] = [[], []];
  for (const amount of [ONE + 1, 2n ** 256n - 1n]) assert.equal(await paid(paying(wallet(), amount), { who, at }), "over_payment_cap");
  assert.deepEqual([asked, chainAsked], [[], []]);
  const together = await Promise.all(Array.from({ length: whole + 3 }, () => paid(paying(wallet(), ONE), { who, at })));
  const most = Math.floor(MEMBERS / ONE);
  assert.deepEqual(together.sort(), [...Array(whole + 3 - most).fill("over_member_day"), ...Array(most).fill("paid")]);
  const last = wallet();
  assert.equal(await paid(paying(last, MEMBERS - most * ONE || 1), { who, at }), MEMBERS % ONE ? "paid" : "over_member_day");
  assert.equal(await paid(paying(wallet(), 1), { who, at }), "over_member_day");
  // Everybody else, up to the last of it.
  let left = ALL - MEMBERS;
  for (; left > 0; left -= Math.min(left, ONE)) assert.equal(await paid(paying(wallet(), Math.min(left, ONE)), { at }), "paid");
  assert.equal(await paid(paying(wallet(), 1), { at }), "over_daily_cap");
  // All of their money, with a ticket and without one.
  const everything = operation({ kind: "send", recipient: BOB, amount: BigInt(ALL) * 100n }, last);
  assert.deepEqual([await paid(everything, { who, at }), await alone(everything, "6.0.113.1", at)], ["paid", "paid"]);
});

// catches: a payment counted twice when it is asked for twice, or as more than what ran; the room of a large one freed by Coinbase's no to a small one at the same number; a day used up by one that Coinbase refused, or that ran and failed; one forgotten by a restart,
// or because the Base node is behind; and whoever asks about another member's wallet using up that member's day
test("a payment's dollars are counted once, as what ran, for the member who asked, and for 24 hours", async (t) => {
  const keep = mkdtempSync(path.join(process.env.CLAUDE_JOB_DIR ? `${process.env.CLAUDE_JOB_DIR}/tmp` : tmpdir(), "book-"));
  let at = await start({ keep });
  t.after(async () => { await at.stop(); rmSync(keep, { recursive: true }); });
  let book = await ledger(at);
  const who = newMember();
  const claim = (pays: number, { wallet = walletAddress(starter()).toLowerCase(), by = who, nonce = 0 } = {}) => book.claim({ wallet, nonce, purpose: "move", by: { member: by }, gwei: 1, pays });
  const yes = async (question: string, ended = false) => { const hash = toHex(++next, { size: 32 }); await book.agreed(question, { hash, block: "0x1", until: Math.floor(Date.now() / 1000) + (ended ? -3600 : 3600) }); return hash; };
  /** Is exactly this much left of the member's day? */
  const isLeft = async (pays: number, by = who) => {
    const more = await claim(pays + 1, { by });
    if (!pays) return "refused" in more;
    const it = await claim(pays, { by });
    if ("id" in it) await book.release(it.id);
    return "refused" in more && "id" in it;
  };
  for (let i = 0; i < whole; i++) await yes((await claim(ONE)).id);
  assert.equal(await isLeft(rest), true);

  // The same place asked for with two amounts. Only one of them can run, so the larger counts, until Coinbase refuses that very one.
  const wallet = walletAddress(starter()).toLowerCase();
  const [large, smallest, small] = [await claim(rest, { wallet }), await claim(50, { wallet }), await claim(100, { wallet })];
  assert.equal(await isLeft(0), true);
  await book.release(smallest.id);
  assert.equal(await isLeft(0), true); // each answer settles its own question, in whatever order they come
  await book.release(large.id);
  assert.equal(await isLeft(rest - 100), true);
  // Agreed to after all, and the small one is what ran.
  await yes((await claim(rest, { wallet })).id);
  const ran = await yes(small.id, true);
  assert.equal(await isLeft(0), true);
  await book.cost(ran, 1);
  assert.equal(await isLeft(0), true); // the network can still drop that block, and run the large one
  const ended = Math.floor(Date.now() / 1000) + 7200;
  await book.cost(ran, 1, true, ended);
  assert.equal(await isLeft(rest - 100), true);
  // A Base node that is behind, and doesn't know that yet.
  await book.release((await claim(50, { wallet })).id);
  assert.equal(await isLeft(rest - 100), true);

  const failed = await yes((await claim(rest - 100)).id);
  assert.equal(await isLeft(0), true);
  await book.cost(failed, 1, false, ended);
  assert.equal(await isLeft(rest - 100), true);

  // Somebody else's ticket, for this member's wallet.
  const [other, mine] = [newMember(), walletAddress(starter()).toLowerCase()];
  for (let i = 0; i < whole; i++) await yes((await claim(ONE, { by: other })).id);
  await yes((await claim(rest, { by: other, wallet: mine })).id);
  assert.deepEqual([await isLeft(0, other), await isLeft(rest - 100)], [true, true]);
  await yes((await claim(rest - 150, { wallet: mine })).id);
  assert.equal(await isLeft(50), true);
  await yes((await claim(50)).id);
  assert.equal(await isLeft(0), true);

  await at.stop();
  at = await start({ keep });
  book = await ledger(at);
  assert.equal(await isLeft(0), true);
  await at.stop();
  at = await start({ keep, ahead: 24 * 60 * 60_000 + 60_000 });
  book = await ledger(at);
  for (let i = 0; i < whole; i++) assert.ok("id" in await claim(ONE));
});

// catches: dollars held all day for a payment nobody approved, or that failed; and given back for one that went, with nobody asking about any of them
test("the timer gives back the dollars of a payment that never ran or that failed, and keeps those of one that went", async (t) => {
  const at = await start();
  const now = Math.floor(Date.now() / 1000);
  [began, head] = [now - 1000, START + 1000];
  t.after(async () => { ran.clear(); [began, head] = [1_800_000_000, START]; await at.stop(); });
  const book = await ledger(at);
  const room = async (by: string) => { const r = await book.claim({ wallet: walletAddress(starter()).toLowerCase(), nonce: 0, purpose: "move", by: { member: by }, gwei: 1, pays: ONE }); if ("id" in r) await book.release(r.id); return "id" in r; };
  const all: string[] = [];
  for (const success of [null, false, true]) {
    const by = newMember();
    all.push(by);
    for (let used = 0; used < MEMBERS; used += ONE) {
      const [wallet, hash] = [walletAddress(starter()).toLowerCase() as Address, toHex(++next, { size: 32 })];
      if (success !== null) { nonces.set(wallet, 1); ran.set(hash, { at: START + 850, success, cost: 1, nonce: 0, sender: wallet }); }
      const { id } = await book.claim({ wallet, nonce: 0, purpose: "move", by: { member: by }, gwei: 1, pays: Math.min(ONE, MEMBERS - used), block: toHex(START + 800) });
      // All of it asked for before the first yes, or the timer could give one back meanwhile.
      (yeses[by] ??= []).push([id, { hash, block: toHex(START + 800), until: now - 61 }]);
    }
    assert.equal(await room(by), false);
  }
  for (const by of all) for (const [id, yes] of yeses[by]) await book.agreed(id, yes);
  for (let i = 0; i < 32 && !(await room(all[0]) && await room(all[1])); i++) await new Promise((r) => setTimeout(r, 250));
  assert.deepEqual(await Promise.all(all.map(room)), [true, true, false]);
});
const yeses: Record<string, [string, object][]> = {};

const folder = () => mkdtempSync(path.join(process.env.CLAUDE_JOB_DIR ? `${process.env.CLAUDE_JOB_DIR}/tmp` : tmpdir(), "book-"));
/** A member's whole day, in payments as large as they may be. */
const DAY: number[] = [...Array(whole).fill(ONE), rest];
/** Coinbase's yes as it really is, good for two minutes, on a day when it is `ago` seconds earlier. */
const twoMinutes = (ago = 0) => (method: string) => (method === "pm_getPaymasterData"
  ? { paymasterAndData: concatHex([PAYMASTER, toHex(Math.floor(Date.now() / 1000) - ago + 120, { size: 6 }), toHex(++next, { size: 32 })]) } : null);
/** What was agreed to ran, in the newest block. */
const runs = ({ op }: any, success = true) => { nonces.set(op.sender.toLowerCase(), 1); ran.set(hashOf(op), { at: head, success, cost: 1, nonce: 0, sender: op.sender }); };
/** The window's own question about it. */
const askAbout = async ({ op, block, until }: any, at: typeof worker) => (await post("/sponsor/status", { hash: hashOf(op), sender: op.sender, nonce: op.nonce, block, until }, { at })).body;

// catches: payments that can still run, because Base stands still or the server that says a number is free is behind, forgotten as soon as their place is asked for again, so that a
// member's day goes twice; and the same standstill keeping anybody from sending their money out
test("a payment stays counted until its yes has ended by the network's clock too, and meanwhile sending out goes on", async (t) => {
  const keep = folder(), who = newMember(), now = Math.floor(Date.now() / 1000);
  // No block for 230 seconds.
  [began, head, fresher] = [now - 1000, START + 770, 230];
  let at = await start({ keep, ahead: -200_000 });
  t.after(async () => { [began, head, fresher, say] = [1_800_000_000, START, 0, null]; await at.stop(); rmSync(keep, { recursive: true }); });
  say = twoMinutes(200);
  const first = DAY.map(() => walletAddress(starter()));
  for (const [i, from] of first.entries()) assert.equal(await paid(paying(from, DAY[i]), { who, at }), "paid");
  await at.stop();
  at = await start({ keep });
  say = twoMinutes();
  for (const from of first) assert.equal(await paid(paying(from, 1), { who, at }), "paid");
  assert.equal(await paid(paying(walletAddress(starter()), 1), { who, at }), "over_member_day");
  const everything = operation({ kind: "send", recipient: BOB, amount: BigInt(ALL) * 100n }, first[0]);
  assert.deepEqual([await paid(everything, { who, at }), await alone(everything, "6.0.113.1", at)], ["paid", "paid"]);
});

// catches: a Base node whose clock stands still keeping a member's day full for as long as they go on asking, because asking renews the place
test("a Base node whose clock stands still holds a payment's room for a day, however often its place is asked for", async (t) => {
  const keep = folder(), who = newMember(), HOUR = 3600, start0 = Math.floor(Date.now() / 1000) - 25 * HOUR;
  [began, head] = [start0 - 1000, START + 1000];
  let at = await start({ keep, ahead: -25 * HOUR * 1000 });
  t.after(async () => { [began, head] = [1_800_000_000, START]; await at.stop(); rmSync(keep, { recursive: true }); });
  const claim = async (wallet: string, pays: number) => (await ledger(at)).claim({ wallet, nonce: 0, purpose: "move", by: { member: who }, gwei: 1, pays, time: start0 });
  const wallets = DAY.map(() => walletAddress(starter()).toLowerCase());
  for (const [i, wallet] of wallets.entries()) await (await ledger(at)).agreed((await claim(wallet, DAY[i])).id, { hash: hash(++next), block: toHex(START), until: start0 + 120 });
  const askAgain = async (ahead: number) => {
    await at.stop();
    at = await start({ keep, ahead });
    for (const wallet of wallets) assert.ok("id" in await claim(wallet, 1));
    return (await claim(walletAddress(starter()).toLowerCase(), ONE)).refused ?? "yes";
  };
  assert.deepEqual([await askAgain(-2 * HOUR * 1000), await askAgain(0)], ["over_member_day", "yes"]);
});

// catches: the window's own question, the road by which nearly every payment is settled, giving back the dollars of one that went, so that there is no limit for a day; or keeping those of one that failed
test("what the window asks about a payment gives back one that failed, and keeps one that went", async (t) => {
  const at = await start();
  t.after(async () => { ran.clear(); [began, head, say] = [1_800_000_000, START, null]; await at.stop(); });
  [began, head] = [Math.floor(Date.now() / 1000) - 1000, START + 1000];
  say = twoMinutes();
  for (const success of [true, false]) {
    const who = newMember();
    const all: any[] = [];
    for (const amount of DAY) all.push((await ask(paying(walletAddress(starter()), amount), { who, at })).body);
    for (const it of all) runs(it, success);
    head += 200; // its yes is over: nothing but the answer to this question keeps its dollars any more
    for (const it of all) assert.deepEqual(await askAbout(it, at), { state: "done", success, txHash: `0x${"22".repeat(32)}` });
    assert.equal(await paid(paying(walletAddress(starter()), ONE), { who, at }), success ? "over_member_day" : "paid");
  }
});

// catches: a payment that isn't counted because another at its number was seen first, in a block that the network then dropped
test("a payment that runs after the network dropped the block with the other one at its number is counted", async (t) => {
  const at = await start(), who = newMember(), from = walletAddress(starter());
  t.after(async () => { ran.clear(); [began, head, say] = [1_800_000_000, START, null]; await at.stop(); });
  [began, head] = [Math.floor(Date.now() / 1000) - 1000, START + 1000];
  say = twoMinutes();
  const [large, small] = [(await ask(paying(from, ONE), { who, at })).body, (await ask(paying(from, 1), { who, at })).body];
  for (const it of [small, large]) {
    ran.clear();
    runs(it);
    assert.equal((await askAbout(it, at)).state, "done");
  }
  for (const amount of DAY.slice(1)) assert.equal(await paid(paying(walletAddress(starter()), amount), { who, at }), "paid");
  assert.equal(await paid(paying(walletAddress(starter()), 1), { who, at }), "over_member_day");
});

// catches: room made in a member's day by asking about a payment that failed with an end of one's own making, while another at its number can still run if the network drops that block
test("asked with a made-up end about a payment that has just failed, the others at its number go on counting", async (t) => {
  const at = await start(), who = newMember(), from = walletAddress(starter());
  t.after(async () => { ran.clear(); [began, head, say] = [1_800_000_000, START, null]; await at.stop(); });
  [began, head] = [Math.floor(Date.now() / 1000) - 1000, START + 1000];
  say = twoMinutes();
  const [large, small] = [(await ask(paying(from, ONE), { who, at })).body, (await ask(paying(from, 1), { who, at })).body];
  runs(small, false);
  assert.equal((await askAbout({ ...small, until: 1 }, at)).state, "waiting");
  ran.clear();
  runs(large);
  assert.equal((await askAbout(large, at)).state, "done");
  for (const amount of DAY.slice(1)) assert.equal(await paid(paying(walletAddress(starter()), amount), { who, at }), "paid");
  assert.equal(await paid(paying(walletAddress(starter()), 1), { who, at }), "over_member_day");
});

// catches: a member's day held by a payment whose number they used to send their money out instead; given back while that payment could still run; and money brought in counted as if it were paid
test("sending out at a payment's number gives its dollars back once its yes has ended, and bringing in counts for nothing", async (t) => {
  const keep = folder(), who = newMember(), from = walletAddress(starter());
  [began, head] = [Math.floor(Date.now() / 1000) - 1000, START + 800];
  let at = await start({ keep, ahead: -200_000 });
  t.after(async () => { ran.clear(); [began, head, say] = [1_800_000_000, START, null]; await at.stop(); rmSync(keep, { recursive: true }); });
  const collecting = operation({ kind: "collect", from: BOB, amount: BigInt(ALL), validBefore: BigInt(Math.floor(Date.now() / 1000) + 1000), nonce: toHex(++next, { size: 32 }), signature: `0x${"11".repeat(64)}1b` }, walletAddress(starter()));
  assert.equal(await paid(collecting, { who, at }), "paid");
  say = twoMinutes(200);
  assert.equal(await paid(paying(from, DAY[0]), { who, at }), "paid");
  say = null; // a yes for the others that lasts all day
  for (const amount of DAY.slice(1)) assert.equal(await paid(paying(walletAddress(starter()), amount), { who, at }), "paid");
  const { body: out } = await post("/sponsor/prepare", sending(from), { at });
  runs(out);
  assert.equal((await askAbout(out, at)).state, "done");
  const room = (amount: number) => paid(paying(walletAddress(starter()), amount), { who, at });
  assert.equal(await room(1), "over_member_day");
  await at.stop();
  head += 200;
  at = await start({ keep });
  assert.equal((await askAbout(out, at)).state, "done");
  assert.deepEqual([await room(DAY[0]), await room(1)], ["paid", "over_member_day"]);
});

test("the sponsor's address stays out of the log, even when Coinbase repeats it", async () => {
  say = (m) => { if (m === "pm_getPaymasterStubData") throw new RpcError(-32001, `bad key ${SPONSOR_KEY}`); };
  await paid(sending(walletAddress(starter())));
  say = (m) => { if (m === "pm_getPaymasterStubData") throw new RpcError(-32001, "gas policy says no"); };
  await paid(sending(walletAddress(starter())));
  say = null;
  await new Promise((r) => setTimeout(r, 200));
  const log = worker.logs.join("");
  assert.match(log, /gas policy says no/); // the log does work
  assert.ok(!log.includes(SPONSOR_KEY));
});

test("nobody on the sanctions list is paid for, sending or receiving", async () => {
  const from = walletAddress(starter());
  assert.equal(await paid(sending(from, LISTED)), "recipient_listed");
  assert.equal(await paid(sending(LISTED)), "own_wallet_listed");
  assert.equal(await paid(sending(from)), "paid");
});

test("an old or missing sanctions list is never read as a clean one", async () => {
  const list = { addresses: [LISTED], checkedAt: 0 };
  assert.equal(screen(list, MAX_AGE_MS, BOB, BOB), "clear");
  assert.equal(screen(list, MAX_AGE_MS + 1, BOB, BOB), "list_unavailable");
  assert.equal(screen(null, 0, BOB, BOB), "list_unavailable");
  const file = async function* (text: string) { for (const half of [text.slice(0, 150), text.slice(150)]) yield new TextEncoder().encode(half); };
  assert.deepEqual(await readSdnFile(file(sdnFile([LISTED]))), [LISTED]);
  await assert.rejects(readSdnFile(file(sdnFile([LISTED], 2)))); // cut short: one entry, says two
});

test("the way to the chain only reads", async () => {
  const ask = (method: string, params: unknown[] = []) => post("/rpc", { jsonrpc: "2.0", id: 1, method, params });
  assert.equal((await ask("eth_call", [{ to: BOB, data: `0x70a08231${"0".repeat(64)}` }, "latest"])).status, 200);
  for (const [method, params] of [["eth_sendRawTransaction", ["0x00"]], ["eth_call", [{ to: BOB, data: "0xa9059cbb" }, "latest"]], ["debug_traceTransaction", []]] as const) {
    assert.equal((await ask(method, [...params])).body.error, "not_allowed", method);
  }
});

// catches: one stranger using up our Base node's allowance with plain reads; a member behind another connection, or an ordinary visit, held up by that; and a row written
// for every such question, until Cloudflare's day of rows is used up and no payment can be written
test("one connection can't read the chain without end, its neighbours still can, and what anybody can ask writes next to nothing", async (t) => {
  const keep = mkdtempSync(path.join(process.env.CLAUDE_JOB_DIR ? `${process.env.CLAUDE_JOB_DIR}/tmp` : tmpdir(), "book-"));
  let at = await start({ keep });
  t.after(async () => { await at.stop(); rmSync(keep, { recursive: true }); });
  /** Every count on the disk, in whichever book. */
  const written = () => readdirSync(keep, { recursive: true }).map(String).filter((f) => f.endsWith(".sqlite")).flatMap((f) => {
    const db = new DatabaseSync(path.join(keep, f), { readOnly: true });
    try { return db.prepare("SELECT name FROM sqlite_master WHERE name = 'used'").get() ? db.prepare("SELECT what, n FROM used").all() : []; } finally { db.close(); }
  });
  const read = (ip: string) => post("/rpc", { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }, { ip, at });
  // What a payment asks, and more.
  for (let i = 0; i < 25; i++) assert.equal((await read("70.1.1.1")).status, 200);
  for (let i = 0; i < 5; i++) assert.equal((await became(1, {}, at)).state, "waiting");
  await at.stop();
  assert.deepEqual(written(), []);
  at = await start({ keep });
  assert.equal((await read("70.1.1.1")).status, 200);
  // All but one of what is left of the hour.
  const count = async (n: number) => (await bookOf("reads", at)).count("reads", n, [["70.1.1.1", LIMITS.reads[0]]]);
  assert.equal(await count(LIMITS.reads[0] - 2), true);
  assert.equal((await read("70.1.1.1")).status, 200);
  chainAsked = [];
  const no = await read("70.1.1.1");
  assert.deepEqual([no.status, no.body, chainAsked], [429, { error: "limit_source" }, []]);
  assert.equal((await read("70.1.1.2")).status, 200);
  // Put away and back, as Cloudflare does after ten quiet seconds: hardly any of it is forgotten.
  await at.stop();
  assert.equal(written().length, 1);
  at = await start({ keep });
  assert.equal(await count(LIMITS.reads[0] / 50), false);
});

test("with the mainnet switch off, a mainnet sponsor is refused", () => {
  const at = (network: string) => `https://sponsor.test/rpc/v1/${network}/${SPONSOR_KEY}`;
  assert.equal(isSponsorFor(at("base-sepolia"), networkFor(false)), true);
  for (const url of [at("base"), at("8453"), at("base-sepolia").replace("https", "http"), ""]) {
    assert.equal(isSponsorFor(url, networkFor(false)), false, url);
  }
});

test("the page is served with rules that keep everything but itself out", async () => {
  const r = await reach()(`${ORIGIN}/wallet.js`);
  assert.equal(r.status, 200);
  const csp = r.headers.get("content-security-policy");
  for (const rule of ["default-src 'none'", "script-src 'self'", "connect-src 'self'", "frame-ancestors 'none'", "require-trusted-types-for 'script'"]) assert.ok(csp.includes(rule), rule);
});

const ledger = (at = worker) => bookOf("everyone", at);

// catches: one person with a block of neighbouring addresses taking a whole pot, so nobody else can get back in or send their money out
test("one block of addresses can't empty a pot, however many connections it is cut into", async (t) => {
  const at = await start();
  t.after(() => at.stop());
  const wallets: Address[] = [];
  for (let i = 0; i < 36; i++) wallets.push(await known(at));
  baseFee = 5_000_000 * 10;
  gas = Math.floor((LIMITS.gasPerOperation / 5) * 0.8);
  t.after(() => { [gas, baseFee] = [100_000, 5_000_000]; });
  const each = Math.ceil(gas * 5 * 0.122);
  const [, block, around] = LIMITS.withoutTicket.perSource;
  for (const [address, nextDoor] of [[(i: number) => `2001:db8:1:${(i * 0x100).toString(16)}::1`, "2001:db8:2::1"], [(i: number) => `203.0.113.${1 + i}`, "203.0.114.1"]] as const) {
    const said: string[] = [];
    for (let i = 0; i < 16; i++) said.push(await alone(sending(wallets.pop()!), address(i), at));
    assert.ok(said.filter((x) => x === "paid").length <= (LIMITS.total.out * block.share) / each, address(0));
    assert.notEqual(said.at(-1), "paid");
    // The block next to it still can.
    assert.equal(await alone(sending(wallets.pop()!), nextDoor, at), "paid");
  }
  // The same for the wider block around them, and for calls.
  const book = await ledger();
  const { calls: most } = LIMITS.withoutTicket.perSource[0];
  let calls = 0;
  for (let i = 0; i < 20; i++) if (await book.use("alone", most, [[`a${i}`, most], [`b${i}`, block.calls], ["c", around.calls]])) calls += most;
  assert.equal(calls, around.calls);
});

// catches: a pot kept full by people who only ask, however they stuff the book; a place given back though its money can still be, or was, or may have been, spent;
// a stranger's wallet taken for a member's because someone once asked about it; and a stranger's asks counted for an owner's day while the node leaves their own payments out
test("a place nobody used comes back by itself once the sponsor's yes has ended, and only then", async (t) => {
  const own = await start(); // a book of its own
  t.after(() => own.stop());
  const book = await ledger(own);
  let n = 0;
  const now = () => Math.floor(Date.now() / 1000);
  /** Someone new each time: a member, or, for what is asked without a ticket, another part of the internet. */
  const someone = (purpose: string) => (purpose === "recover" ? { source: [`a${++n}`, `b${n}`, `c${n}`] } : { member: `x${++n}` });
  /** `before`: what is to be so by the time the timer can look at the place, which it may as soon as the yes is written down. */
  const yes = async (wallet: Address, purpose: string, until: number, { yeses = 1, gwei = LIMITS.perOperation, by = someone(purpose) as object, before = (_: Hex) => {} } = {}) => {
    const hashes: Hex[] = [];
    for (let i = 0; i < yeses; i++) {
      const r = await book.claim({ wallet: wallet.toLowerCase(), nonce: 0, purpose, by, gwei });
      if (!("id" in r)) return r.refused as string;
      hashes.push(toHex(++next, { size: 32 }));
      before(hashes[i]);
      await book.agreed(r.id, { hash: hashes[i], block: toHex(START), until });
    }
    return hashes;
  };
  const fill = async (purpose: string, until: number, before = (_wallet: Address, _hash: Hex) => {}) => {
    for (let n = 0; ; n++) {
      const wallet = walletAddress(starter());
      if (typeof (await yes(wallet, purpose, until, { before: (hash) => before(wallet, hash) })) === "string") return n;
    }
  };
  /** How many whole places a pot has left. */
  const room = async (purpose: string) => {
    const taken: number[] = [];
    for (;;) {
      const r = await book.claim({ wallet: walletAddress(starter()).toLowerCase(), nonce: 0, purpose, by: someone(purpose), gwei: LIMITS.perOperation });
      if (!("id" in r)) break;
      taken.push(r.id);
    }
    for (const id of taken) await book.release(id);
    return taken.length;
  };
  [began, head] = [now() - 1000, START + 1000]; // the network's newest block is now

  // Asked about once, and nothing ever ran there: not a member's wallet. One that holds another place still is.
  const [once, twice] = [walletAddress(starter()), walletAddress(starter())];
  for (const w of [once, twice]) await yes(w, "move", now() - 61, { gwei: 1 });
  // A member's wallet that used all of these nonces, and the record shows nothing that did. What ran can have been what we agreed to: none of them is free.
  // Together they are just under the share of one member.
  const hidden = walletAddress(starter());
  const { recover: most } = LIMITS.withoutTicket.perMember.aDay;
  nonces.set(hidden.toLowerCase(), most);
  await yes(hidden, "move", now() + 120, { gwei: 1 });
  const again = (nonce: number, gwei = 1) => book.claim({ wallet: hidden.toLowerCase(), nonce, purpose: "recover", by: someone("recover"), gwei });
  for (let i = 0; i < most; i++) await book.agreed((await again(i, i ? 1 : LIMITS.perOperation - most)).id, { hash: toHex(++next, { size: 32 }), block: toHex(START), until: now() - 61 });
  await yes(twice, "recover", now() + 120, { gwei: 2 }); // with those, a little over one whole place

  // One wallet asked about 60 times, whose nonce then moved, and one in another pot, both there first. The pot is full behind them. Nobody asks again.
  for (const purpose of ["recover", "create"]) {
    const wallet = walletAddress(starter());
    nonces.set(wallet.toLowerCase(), 1);
    ran.set(toHex(++next, { size: 32 }), { at: START + 300, success: true, cost: 1, nonce: 0, sender: wallet }); // something else ran there
    await yes(wallet, purpose, now() - 100, { yeses: 60 });
  }
  await fill("recover", now() - 61);
  // What we agreed to did run, perhaps through another bundler: it was paid for, and counts.
  const paidFor = await fill("create", now() - 61, (wallet, hash) => {
    nonces.set(wallet.toLowerCase(), 1);
    ran.set(hash, { at: START + 500, success: true, cost: LIMITS.perOperation * 1e9, nonce: 0, sender: wallet });
  });
  // Still good, and only just over: either may yet run.
  assert.ok((await fill("move", now() + 120)) > 0);
  await new Promise((r) => setTimeout(r, 8000));
  // All of the first pot, but for the two still held; of the second, all but what ran, so the place where something else ran too; none of the third.
  // The timer runs all the while. If it gives that one place back before the pot is full, one more was paid for there.
  const all = LIMITS.total.create / LIMITS.perOperation;
  assert.ok(paidFor === all - 1 || paidFor === all, String(paidFor));
  assert.deepEqual([await room("recover"), await room("create"), await room("move")], [LIMITS.total.recover / LIMITS.perOperation - 2, all - paidFor, 0]);
  assert.ok("id" in await again(most)); // but strangers asked for them, so the wallet's own day isn't used up: its owner still gets back in
  assert.deepEqual([await book.knows(once.toLowerCase()), await book.knows(twice.toLowerCase())], [false, true]);
  [began, head] = [1_800_000_000, START];
});

// catches: the page, and the request for the 12 words on it, being served to someone who can read or change it on the way
test("plain HTTP is never answered with the page: it is sent to HTTPS", async () => {
  const get = (url: string) => reach()(url, { redirect: "manual" });
  const plain = await get("http://wallet.test/a?b=1");
  assert.deepEqual([plain.status, plain.headers.get("location")], [308, "https://wallet.test/a?b=1"]);
  const secure = await get(`${ORIGIN}/`);
  assert.equal(secure.status, 200);
  assert.match(secure.headers.get("strict-transport-security"), /^max-age=63072000; includeSubDomains; preload$/);
});

// catches: a request shown in a private page's name though that page didn't post it, or markup getting onto the page with it
test("a page that asks in the same tab is the one the browser names, and nothing it posts is more than data", async () => {
  const ask = (origin: string | null, body: string) => reach()(`${ORIGIN}/`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...(origin ? { origin } : {}) }, body });
  const read = async (r: Response) => /<meta name="ask" content="([\w-]*)">/.exec(await r.text())![1];
  const node = "http://192.168.1.20:3200";
  const good = encode({ v: VERSION, type: "open", id: "a", back: "/stablecoin" });
  const r = await ask(node, `ask=${good}`);
  assert.match(r.headers.get("content-security-policy"), /script-src 'self'/);
  assert.equal(fromTab(await read(r))?.origin, node);
  // Passed on by another site, the browser names nobody; and nobody is what is shown.
  for (const origin of ["null", null, "https://evil.example"]) assert.equal(fromTab(await read(await ask(origin, `ask=${good}`))), null);
  const nasty = '"><script>alert(1)</script>';
  assert.deepEqual(decode(await read(await ask(node, `ask=${encodeURIComponent(nasty)}`))), { origin: node, ask: nasty });
});
