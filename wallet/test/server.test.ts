// guards: money, trust, protocol
// catches: BitCorn paying for something it shouldn't, more than its limits, or the sponsor's address getting out
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { encodeAbiParameters, pad, toFunctionSelector, toHex, type Address, type Hex } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { networkFor, WALLET_CODE, WALLET_CONTRACT } from "../src/config.ts";
import { build, walletAddress, type Action } from "../src/policy.ts";
import { decode, encode, fromTab, VERSION } from "../src/conversation.ts";
import { LIMITS } from "../server/limits.ts";
import { readSdnFile, screen, MAX_AGE_MS } from "../server/sanctions-list.ts";
import { isSponsorFor } from "../server/upstream.ts";
import { RpcError, sdnFile, SPONSOR_KEY, SPONSOR_URL, startWorker } from "../local/worker.ts";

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
/** How many keys a wallet has ever had, and every question the Base node was asked. */
let keysEver = 1;
let chainAsked: string[] = [];
let code: Hex = WALLET_CODE;
let contract: Address = WALLET_CONTRACT;
/** The network's newest block, a block a second, and the operations that ran: in which block, and whether it worked. */
const START = 1_000_000;
let head = START;
/** When that first block was made, in seconds. */
let began = 1_800_000_000;
const ran = new Map<string, { at: number; success: boolean; cost: number; nonce?: number; sender?: Address }>();
const block = (n: number) => ({ number: toHex(n), timestamp: toHex(began + n - START), baseFeePerGas: toHex(baseFee) });
const events = ({ topics, fromBlock, toBlock }: { topics: Hex[]; fromBlock: Hex; toBlock: Hex }) => {
  if (Number(toBlock) - Number(fromBlock) >= 200 || Number(toBlock) > head) throw new RpcError(-32614, "eth_getLogs is limited to a 200 range"); // as Base's public node says
  return [...ran].filter(([hash, it]) => (topics[1] ? topics[1] === hash : pad(it.sender ?? "0x").toLowerCase() === topics[2].toLowerCase()) && it.at >= Number(fromBlock) && it.at <= Number(toBlock)).map(([hash, it]) => ({
    transactionHash: `0x${"22".repeat(32)}`, topics: [topics[0], hash, topics[2], pad(PAYMASTER)],
    data: encodeAbiParameters([{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }], [BigInt(it.nonce ?? 0), it.success, BigInt(it.cost), 1n]),
  }));
};

const NEXT_OWNER = toFunctionSelector("function nextOwnerIndex()");
const called = ({ data }: { data: Hex }) => toHex(data.startsWith(NEXT_OWNER) ? keysEver : nonces.get(`0x${data.slice(34, 74)}`) ?? nonce, { size: 32 });
const outside: Parameters<typeof startWorker>[0] = {
    listed: [LISTED],
    chain: async (method, params) => (chainAsked.push(method), {
      eth_getBlockByNumber: () => block(params[0] === "latest" ? head : Number(params[0])), eth_maxPriorityFeePerGas: () => toHex(1_000_000), eth_chainId: () => "0x14a34",
      eth_getCode: () => code, eth_getStorageAt: () => pad(contract), eth_call: () => called(params[0]), eth_getLogs: () => events(params[0]),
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
before(async () => { worker = await startWorker(outside); });
after(() => worker.stop());

let next = 0;
/** A different wallet every time. */
const starter = () => privateKeyToAddress(toHex(++next, { size: 32 }));
const operation = (action: Action, self: Address) => ({ ...build(action, self), signature: "0x00" });
const making = (s = starter()) => operation({ kind: "create", starter: s, passkey: KEY, backup: null }, walletAddress(s));
const sending = (from: Address, to: Address = BOB) => operation({ kind: "send", recipient: to, amount: 1n }, from);

async function post(path: string, body: unknown, { ip = "1.0.113.1", origin = ORIGIN, at = worker } = {}) {
  const r = await at.mf.dispatchFetch(`${ORIGIN}${path}`, { method: "POST", headers: { origin, "cf-connecting-ip": ip }, body: JSON.stringify(body) });
  const text = await r.text();
  assert.ok(!text.includes(SPONSOR_KEY) && !text.includes("sponsor.test"), "the sponsor's address got out");
  return { status: r.status as number, body: JSON.parse(text) };
}
const outcome = async (...args: Parameters<typeof post>) => { const { body } = await post(...args); return body.error ?? "paid"; };

test("pays for a wallet's five actions, and asks Coinbase about nothing else", async () => {
  const first = starter();
  const from = walletAddress(first);
  for (const op of [
    making(), sending(from),
    operation({ kind: "pay", recipient: BOB, amount: 1n, tradeRef: `0x${"00".repeat(32)}` }, from),
    operation({ kind: "recover", passkey: KEY, removed: [] }, from),
  ]) assert.equal(await outcome("/sponsor/prepare", op, { ip: "2.0.113.1" }), "paid");
  // Any other contract could take our call and burn gas with it.
  code = "0x6001";
  assert.equal(await outcome("/sponsor/prepare", sending(from)), "not_allowed");
  code = WALLET_CODE;
  contract = BOB;
  assert.equal(await outcome("/sponsor/prepare", sending(from)), "not_allowed");
  contract = WALLET_CONTRACT;
  // Finishing takes the starting key off. Where other keys were ever added, that key can be a member's recovery words.
  const finishing = operation({ kind: "finish", starter: first, passkey: KEY, backup: `0x${"bb".repeat(64)}` }, from);
  keysEver = 2;
  assert.equal(await outcome("/sponsor/prepare", finishing), "not_allowed");
  keysEver = 1;
  assert.equal(await outcome("/sponsor/prepare", finishing), "paid");
  asked = [];
  const op = sending(from);
  for (const bad of [{ ...op, callData: `${op.callData}00` }, { ...op, initCode: making().initCode }]) assert.equal(await outcome("/sponsor/prepare", bad), "not_allowed");
  assert.equal(await outcome("/sponsor/prepare", { ...op, paymasterAndData: "0x" }), "bad_request");
  assert.equal(await outcome("/sponsor/prepare", op, { origin: "https://attacker.example" }), "own_page_only");
  assert.deepEqual(asked, []);
});

test("sends on only an operation it agreed to pay for, exactly as agreed", async () => {
  const { body: { op } } = await post("/sponsor/prepare", making(), { ip: "3.0.113.1" });
  assert.match((await post("/sponsor/send", { ...op, signature: "0x1234" })).body.hash, /^0x[0-9a-f]{64}$/);
  assert.equal(await outcome("/sponsor/send", { ...op, callGasLimit: "0xffffff", signature: "0x1234" }), "not_allowed");
  // The wallet was pointed at another contract after we agreed: the same bytes would now do something else.
  const { body: { op: later } } = await post("/sponsor/prepare", sending(walletAddress(starter())), { ip: "3.1.113.1" });
  contract = BOB;
  asked = [];
  assert.equal(await outcome("/sponsor/send", { ...later, signature: "0x1234" }), "not_allowed");
  assert.deepEqual(asked, []);
  contract = WALLET_CONTRACT;
  assert.equal(await outcome("/sponsor/send", { ...later, signature: "0x1234" }), "paid");
});

test("only a no about the operation itself counts as not sent; anything else is not known", async () => {
  const answers = async (error: Error) => {
    const { body: { op } } = await post("/sponsor/prepare", making(), { ip: `${++next % 200}.7.113.1` });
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

test("what became of an operation comes from the network's record, however old, and never from Coinbase", async () => {
  const hash = (n: number) => toHex(n, { size: 32 });
  const ask = async (n: number, over = {}) => (await post("/sponsor/status", { hash: hash(n), sender: BOB, nonce: "0x5", block: toHex(START), until: 1_800_000_120, ...over })).body.state;
  asked = [];
  nonce = 5;
  ran.set(hash(1), { at: START + 90, success: true, cost: 1 });
  head = START + 100;
  assert.deepEqual([await ask(1), await ask(2)], ["done", "waiting"]); // the second can still run
  nonce = 6;
  assert.equal(await ask(2), "waiting"); // another one used its nonce, but only just: a node a little behind would say the same
  head = START + 160;
  assert.equal(await ask(2, { until: 0 }), "never");
  nonce = 5;
  assert.equal(await ask(2, { until: 0 }), "waiting"); // its nonce is still free
  head = START + 121;
  assert.equal(await ask(2), "waiting"); // the sponsor's yes ran out, but only just
  head = START + 151;
  assert.equal(await ask(2), "never");
  // A month later. With no end to the yes, and too much to search, it isn't guessed at.
  head = START + 30 * 86_400;
  assert.deepEqual([await ask(1), await ask(2), await ask(2, { until: 0 })], ["done", "never", "waiting"]);
  assert.deepEqual(asked, []);
  // However much there is to search, one question is a few calls. Asking again goes on from where that one stopped, and gets there.
  ran.set(hash(3), { at: START + 900, success: true, cost: 1 });
  let said = { state: "waiting", block: toHex(START) };
  let questions = 0;
  for (; said.state === "waiting" && questions < 10; questions++) {
    chainAsked = [];
    said = (await post("/sponsor/status", { hash: hash(3), sender: BOB, nonce: "0x5", block: said.block, until: 0 })).body;
    assert.ok(chainAsked.length <= 4, chainAsked.join());
  }
  assert.deepEqual([said.state, questions], ["done", 5]);
  // But not past blocks so new that a node may not have them yet.
  head = START + 250;
  assert.equal((await post("/sponsor/status", { hash: hash(4), sender: BOB, nonce: "0x5", block: toHex(START), until: 0 })).body.block, toHex(START + 100));
  head = START;
  nonce = 0;
});

test("two requests at once can't both take the last new-wallet place from one connection", async () => {
  const from = { ip: "4.0.113.1" };
  const all = await Promise.all(Array.from({ length: LIMITS.perSource[0].newWallets + 3 }, () => outcome("/sponsor/prepare", making(), from)));
  assert.equal(all.filter((x) => x === "paid").length, LIMITS.perSource[0].newWallets);
  assert.equal(all.filter((x) => x === "limit_new_wallets").length, 3);
  assert.equal(await outcome("/sponsor/prepare", making(), { ip: "5.0.113.1" }), "paid"); // someone else still can
});

const recovering = (from: Address) => operation({ kind: "recover", passkey: KEY, removed: [] }, from);

test("one wallet can't go past its own day, and keeps places for a recovery", async () => {
  const from = walletAddress(starter());
  const all: string[] = [];
  for (nonce = 0; nonce <= LIMITS.perWallet.move; nonce++) all.push(await outcome("/sponsor/prepare", sending(from), { ip: `${100 + (nonce % 4)}.0.113.1` }));
  assert.deepEqual(all, [...Array(LIMITS.perWallet.move).fill("paid"), "limit_wallet"]);
  assert.equal(await outcome("/sponsor/prepare", recovering(from), { ip: "6.0.113.1" }), "paid");
  nonce = 0;
});

test("a stranger asking about your wallet can't use up your day", async () => {
  // What a stranger can't do is move your nonce: only your key does.
  const victim = walletAddress(starter());
  for (let i = 0; i < LIMITS.perWallet.recover + 2; i++) assert.equal(await outcome("/sponsor/prepare", recovering(victim), { ip: `${50 + (i % 4)}.9.113.1` }), "paid");
  assert.equal(await outcome("/sponsor/prepare", recovering(victim), { ip: "21.0.113.1" }), "paid");
});

// catches: a stranger behind a shared address keeping its other members from getting back in, or from sending what was agreed
test("one connection can't ask without end, or hold more than its share; its neighbours can still recover and send", async (t) => {
  const keep = mkdtempSync(path.join(process.env.CLAUDE_JOB_DIR ? `${process.env.CLAUDE_JOB_DIR}/tmp` : tmpdir(), "book-"));
  let at = await startWorker(outside, { keep });
  t.after(async () => { await at.stop(); rmSync(keep, { recursive: true }); });
  const from = { ip: "22.0.113.1", at };
  const op = sending(walletAddress(starter()));
  const { body: agreed } = await post("/sponsor/prepare", op, from);
  const member = starter();
  assert.equal(await outcome("/sponsor/prepare", making(member), { ip: "22.1.113.1", at }), "paid");
  asked = [];
  const most = Math.floor(LIMITS.perSource[0].calls / 3);
  const all = await Promise.all(Array.from({ length: most + 2 }, () => outcome("/sponsor/prepare", op, from)));
  assert.deepEqual([all.filter((x) => x === "paid").length, all.filter((x) => x === "limit_source").length], [most - 1, 3]);
  assert.equal(asked.length, (most - 1) * 3); // every call to Coinbase was counted, and what was refused made none
  // The neighbour with an offer in hand, and the one who lost a phone.
  const sends: string[] = [];
  for (let i = 0; i <= LIMITS.sendsPerOperation; i++) sends.push(await outcome("/sponsor/send", { ...agreed.op, signature: "0x1234" }, from));
  assert.deepEqual(sends, [...Array(LIMITS.sendsPerOperation).fill("paid"), "send_unsure"]);
  const lost = recovering(walletAddress(starter()));
  assert.equal(await outcome("/sponsor/prepare", lost, from), "paid");
  // Even when the stranger uses up the room for recoveries too, a wallet made here has some of its own.
  for (let i = 0; i < LIMITS.perSource[0].recoveries / 3 + LIMITS.ownRecoveries / 3; i++) await outcome("/sponsor/prepare", lost, from);
  assert.equal(await outcome("/sponsor/prepare", lost, from), "limit_source");
  assert.equal(await outcome("/sponsor/prepare", recovering(walletAddress(member)), from), "paid");
  // And the calls come back on the hour for the rest too.
  await at.stop();
  at = await startWorker(outside, { keep, ahead: 60 * 60 * 1000 });
  assert.equal(await outcome("/sponsor/prepare", op, { ...from, at }), "paid");
  baseFee = 5_000_000 * 10; // a dearer day: a few fill the share
  gas = Math.floor((LIMITS.gasPerOperation / 5) * 0.4);
  const others: string[] = [];
  for (let i = 0; i < LIMITS.perSource[0].newWallets; i++) others.push(await outcome("/sponsor/prepare", recovering(walletAddress(starter())), { ip: "23.0.113.1" }));
  assert.deepEqual([others[0], others.at(-1)], ["paid", "limit_source"]);
  baseFee = 5_000_000;
  gas = 100_000;
});

// catches: a wallet's own room for a recovery passing its connection's share, so that one connection could fill the whole pot by naming wallets
test("wallets BitCorn knows are held to their connection's share of the recovery pot too; from elsewhere they aren't", async (t) => {
  const at = await startWorker(outside);
  t.after(() => at.stop());
  [gas, baseFee] = [Math.floor((LIMITS.gasPerOperation / 5) * 0.4), 5_000_000 * 10]; // a dearer day: a few fill the share
  t.after(() => { [gas, baseFee] = [100_000, 5_000_000]; });
  const known: Address[] = [];
  for (let i = 0; i < 6; i++) {
    const s = starter();
    assert.equal(await outcome("/sponsor/prepare", making(s), { ip: `${60 + i}.0.0.1`, at }), "paid");
    known.push(walletAddress(s));
  }
  const [member, ...others] = known;
  const shared = { ip: "100.1.1.1", at };
  const said: string[] = [];
  for (const w of others) said.push(await outcome("/sponsor/prepare", recovering(w), shared));
  assert.deepEqual([said[0], said.at(-1)], ["paid", "limit_source"]);
  // With the connection's calls gone as well, it is the wallet's own room that is used.
  for (let i = 0; i < LIMITS.perSource[0].recoveries / 3; i++) await outcome("/sponsor/prepare", recovering(others[0]), shared);
  assert.equal(await outcome("/sponsor/prepare", recovering(member), shared), "limit_source");
  assert.equal(await outcome("/sponsor/prepare", recovering(member), { ip: "120.0.0.1", at }), "paid");
});

test("everyone together can't go past the day's total, and one pot can't empty another", async () => {
  // Each at nearly the most one operation may be counted at. 0.014 gwei: the price the server works out from the mock chain.
  gas = Math.floor((LIMITS.gasPerOperation / 5) * 0.99);
  gas = Math.floor(gas * 0.8);
  baseFee = 5_000_000 * 10; // a dearer day, so it takes tens of wallets and not hundreds
  const all: string[] = [];
  while (all.at(-1) !== "limit_total" && all.length < 60) all.push(await outcome("/sponsor/prepare", making(), { ip: `${10 + all.length}.51.100.1` }));
  const each = Math.ceil(gas * 5 * 0.122);
  const taken = all.filter((x) => x === "paid").length;
  assert.equal(all.at(-1), "limit_total");
  assert.ok(taken > 0 && taken * each <= LIMITS.total.create, `${taken} at ${each}`);
  assert.equal(await outcome("/sponsor/prepare", sending(walletAddress(starter())), { ip: "200.51.100.1" }), "paid");
  baseFee *= 10;
  assert.equal(await outcome("/sponsor/prepare", sending(walletAddress(starter())), { ip: "201.51.100.1" }), "network_busy");
  baseFee = 5_000_000;
  gas *= 2;
  assert.equal(await outcome("/sponsor/prepare", sending(walletAddress(starter())), { ip: "202.51.100.1" }), "sponsor_refused");
  gas = 100_000;
});

test("a clear no doesn't free a place that another request is still using", async () => {
  // Two at once about the same new wallet: one is refused, the other agreed. The agreed one must still be counted.
  const from = { ip: "30.0.113.1" };
  let n = 0;
  say = (m) => { if (m === "pm_getPaymasterData" && n++ === 0) throw new RpcError(-32001, "no"); };
  for (let i = 0; i < LIMITS.perSource[0].newWallets; i++) {
    n = 0;
    const op = sending(walletAddress(starter()));
    const both = await Promise.all([outcome("/sponsor/prepare", op, from), outcome("/sponsor/prepare", op, from)]);
    assert.deepEqual(both.sort(), ["paid", "sponsor_refused"]);
  }
  say = null;
  assert.equal(await outcome("/sponsor/prepare", sending(walletAddress(starter())), from), "limit_new_wallets");
});

test("a clear no from Coinbase gives the place back; silence doesn't", async () => {
  const from = { ip: "7.0.113.1" };
  const tries = LIMITS.perSource[0].newWallets + 1;
  say = (m) => { if (m === "pm_getPaymasterData") throw new RpcError(-32001, "called address not in allowlist"); };
  for (let i = 0; i < tries; i++) assert.equal(await outcome("/sponsor/prepare", sending(walletAddress(starter())), from), "sponsor_refused");
  say = (m) => { if (m === "pm_getPaymasterData") throw new Error("no answer"); };
  for (let i = 0; i < tries - 1; i++) assert.equal(await outcome("/sponsor/prepare", sending(walletAddress(starter())), from), "sponsor_down");
  say = null;
  assert.equal(await outcome("/sponsor/prepare", sending(walletAddress(starter())), from), "limit_new_wallets");
});

test("the sponsor's address stays out of the log, even when Coinbase repeats it", async () => {
  say = (m) => { if (m === "pm_getPaymasterStubData") throw new RpcError(-32001, `bad key ${SPONSOR_KEY}`); };
  await outcome("/sponsor/prepare", sending(walletAddress(starter())), { ip: "8.0.113.1" });
  say = (m) => { if (m === "pm_getPaymasterStubData") throw new RpcError(-32001, "gas policy says no"); };
  await outcome("/sponsor/prepare", sending(walletAddress(starter())), { ip: "8.0.113.1" });
  say = null;
  await new Promise((r) => setTimeout(r, 200));
  const log = worker.logs.join("");
  assert.match(log, /gas policy says no/); // the log does work
  assert.ok(!log.includes(SPONSOR_KEY));
});

test("nobody on the sanctions list is paid for, sending or receiving", async () => {
  const from = walletAddress(starter());
  const via = { ip: "9.0.113.1" };
  assert.equal(await outcome("/sponsor/prepare", sending(from, LISTED), via), "recipient_listed");
  assert.equal(await outcome("/sponsor/prepare", sending(LISTED), via), "own_wallet_listed");
  assert.equal(await outcome("/sponsor/prepare", sending(from), via), "paid");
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

test("with the mainnet switch off, a mainnet sponsor is refused", () => {
  assert.equal(isSponsorFor(SPONSOR_URL, networkFor(false)), true);
  for (const url of [SPONSOR_URL.replace("base-sepolia", "base"), SPONSOR_URL.replace("base-sepolia", "8453"), SPONSOR_URL.replace("https", "http"), ""]) {
    assert.equal(isSponsorFor(url, networkFor(false)), false, url);
  }
});

test("the page is served with rules that keep everything but itself out", async () => {
  const r = await worker.mf.dispatchFetch(`${ORIGIN}/wallet.js`);
  assert.equal(r.status, 200);
  const csp = r.headers.get("content-security-policy");
  for (const rule of ["default-src 'none'", "script-src 'self'", "connect-src 'self'", "frame-ancestors 'none'", "require-trusted-types-for 'script'"]) assert.ok(csp.includes(rule), rule);
});

const ledger = async (at = worker) => { const all = await at.mf.getDurableObjectNamespace("LEDGER"); return all.get(all.idFromName("everyone")); };

// catches: one person with a block of neighbouring addresses taking a whole pot, so nobody else can pay, join or recover
test("one block of addresses can't empty a pot, however many connections it is cut into", async () => {
  baseFee = 5_000_000 * 10;
  gas = Math.floor((LIMITS.gasPerOperation / 5) * 0.8);
  const each = Math.ceil(gas * 5 * 0.122);
  const [, block, around] = LIMITS.perSource;
  for (const [address, nextDoor] of [[(i: number) => `2001:db8:1:${(i * 0x100).toString(16)}::1`, "2001:db8:2::1"], [(i: number) => `203.0.113.${1 + i}`, "203.0.114.1"]] as const) {
    const said: string[] = [];
    for (let i = 0; i < 16; i++) said.push(await outcome("/sponsor/prepare", sending(walletAddress(starter())), { ip: address(i) }));
    assert.ok(said.filter((x) => x === "paid").length <= Math.min(block.newWallets, (LIMITS.total.move * block.share) / each), address(0));
    assert.notEqual(said.at(-1), "paid");
    // The block next to it still can, and so can everyone else.
    assert.equal(await outcome("/sponsor/prepare", sending(walletAddress(starter())), { ip: nextDoor }), "paid");
  }
  assert.equal(await outcome("/sponsor/prepare", sending(walletAddress(starter())), { ip: "210.51.100.1" }), "paid");
  baseFee = 5_000_000;
  gas = 100_000;
  // The same for the wider block around them, and for calls.
  const book = await ledger();
  const from = (n: number) => [`a${n}`, `b${n}`, "c"];
  let calls = 0;
  for (let i = 0; i < 20; i++) if (await book.use(from(i), "calls", LIMITS.perSource[0].calls)) calls += LIMITS.perSource[0].calls;
  assert.equal(calls, around.calls);
});

// catches: a pot kept full by people who only ask, however they stuff the book; a place given back though its money can still be, or was, spent;
// and a way round the new-wallet limit, by letting one of a wallet's places run out
test("a place nobody used comes back by itself once the sponsor's yes has ended, and only then", async (t) => {
  const own = await startWorker(outside); // a book of its own
  t.after(() => own.stop());
  const book = await ledger(own);
  let n = 0;
  const now = () => Math.floor(Date.now() / 1000);
  const yes = async (wallet: Address, purpose: string, until: number, { yeses = 1, gwei = LIMITS.perOperation, source = [`x${++n}`, `y${n}`, `z${n}`] } = {}) => {
    const hashes: Hex[] = [];
    for (let i = 0; i < yeses; i++) {
      const r = await book.claim({ wallet: wallet.toLowerCase(), nonce: 0, purpose, source, gwei });
      if (!("id" in r)) return r.refused as string;
      hashes.push(toHex(++next, { size: 32 }));
      await book.agreed(r.id, { hash: hashes[i], block: toHex(START), until });
    }
    return hashes;
  };
  const fill = async (purpose: string, until: number) => {
    const all: { wallet: Address; hash: Hex }[] = [];
    for (;;) {
      const wallet = walletAddress(starter());
      const hashes = await yes(wallet, purpose, until);
      if (typeof hashes === "string") return all;
      all.push({ wallet, hash: hashes[0] });
    }
  };
  /** How many whole places a pot has left. */
  const room = async (purpose: string) => {
    const taken: number[] = [];
    for (;;) {
      const r = await book.claim({ wallet: walletAddress(starter()).toLowerCase(), nonce: 0, purpose, source: [`r${++n}`, `r${n}`, `r${n}`], gwei: LIMITS.perOperation });
      if (!("id" in r)) break;
      taken.push(r.id);
    }
    for (const id of taken) await book.release(id);
    return taken.length;
  };
  [began, head] = [now() - 1000, START + 1000]; // the network's newest block is now

  // One wallet asked about 60 times, whose nonce then moved, and one in another pot, both there first. The pot is full behind them. Nobody asks again.
  for (const purpose of ["recover", "create"]) {
    const wallet = walletAddress(starter());
    await yes(wallet, purpose, now() - 100, { yeses: 60 });
    nonces.set(wallet.toLowerCase(), 1);
    ran.set(toHex(++next, { size: 32 }), { at: START + 300, success: true, cost: 1, nonce: 0, sender: wallet }); // something else ran there
  }
  await fill("recover", now() - 61);
  // What we agreed to did run, perhaps through another bundler: it was paid for, and counts.
  for (const { wallet, hash } of await fill("create", now() - 61)) {
    nonces.set(wallet.toLowerCase(), 1);
    ran.set(hash, { at: START + 500, success: true, cost: LIMITS.perOperation * 1e9, nonce: 0, sender: wallet });
  }
  // Still good, and only just over: either may yet run.
  const good = await fill("move", now() + 120);
  assert.ok(good.length > 0);
  const source = (x: string) => ({ source: [x, x, x], gwei: 1 });
  for (let i = 0; i < LIMITS.perSource[0].newWallets; i++) {
    const wallet = walletAddress(starter());
    await yes(wallet, "recover", now() - 61, source("q"));
  }
  await new Promise((r) => setTimeout(r, 8000));
  // All of the first pot; of the second, only the place where something else ran; none of the third.
  assert.deepEqual([await room("recover"), await room("create"), await room("move")], [LIMITS.total.recover / LIMITS.perOperation, 1, 0]);
  assert.equal(typeof await yes(walletAddress(starter()), "recover", now() + 120, source("q")), "object"); // the wallets only met there are forgotten
  // A wallet that holds another place is not, when one of its places runs out.
  for (let i = 0; i < LIMITS.perSource[0].newWallets; i++) {
    const wallet = walletAddress(starter());
    await yes(wallet, "recover", now() - 61, source("p"));
    await yes(wallet, "create", now() + 120, source("p"));
  }
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(await yes(walletAddress(starter()), "recover", now(), source("p")), "limit_new_wallets");
  [began, head] = [1_800_000_000, START];
});

// catches: the page, and the request for the 12 words on it, being served to someone who can read or change it on the way
test("plain HTTP is never answered with the page: it is sent to HTTPS", async () => {
  const get = (url: string) => worker.mf.dispatchFetch(url, { redirect: "manual" });
  const plain = await get("http://wallet.test/a?b=1");
  assert.deepEqual([plain.status, plain.headers.get("location")], [308, "https://wallet.test/a?b=1"]);
  const secure = await get(`${ORIGIN}/`);
  assert.equal(secure.status, 200);
  assert.match(secure.headers.get("strict-transport-security"), /^max-age=63072000; includeSubDomains; preload$/);
});

// catches: a request shown in a private page's name though that page didn't post it, or markup getting onto the page with it
test("a page that asks in the same tab is the one the browser names, and nothing it posts is more than data", async () => {
  const ask = (origin: string | null, body: string) => worker.mf.dispatchFetch(`${ORIGIN}/`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...(origin ? { origin } : {}) }, body });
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
