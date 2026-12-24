// guards: money, trust, protocol
// catches: BitCorn paying for something it shouldn't, more than its limits, or the sponsor's address getting out
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { encodeAbiParameters, pad, toHex, type Address, type Hex } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { networkFor, WALLET_CODE, WALLET_CONTRACT } from "../src/config.ts";
import { build, walletAddress, type Action } from "../src/policy.ts";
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
let code: Hex = WALLET_CODE;
let contract: Address = WALLET_CONTRACT;
/** The network's newest block, a block a second, and the operations that ran: in which block, and whether it worked. */
const START = 1_000_000;
let head = START;
const ran = new Map<string, { at: number; success: boolean; cost: number }>();
const block = (n: number) => ({ number: toHex(n), timestamp: toHex(1_800_000_000 + n - START), baseFeePerGas: toHex(baseFee) });
const events = ({ topics, fromBlock, toBlock }: { topics: Hex[]; fromBlock: Hex; toBlock: Hex }) => {
  if (Number(toBlock) - Number(fromBlock) >= 200 || Number(toBlock) > head) throw new RpcError(-32614, "eth_getLogs is limited to a 200 range"); // as Base's public node says
  const it = ran.get(topics[1]);
  if (!it || it.at < Number(fromBlock) || it.at > Number(toBlock)) return [];
  const data = encodeAbiParameters([{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }], [0n, it.success, BigInt(it.cost), 1n]);
  return [{ transactionHash: `0x${"22".repeat(32)}`, topics: [...topics.slice(0, 3), pad(PAYMASTER)], data }];
};

before(async () => {
  worker = await startWorker({
    listed: [LISTED],
    chain: async (method, params) => ({
      eth_getBlockByNumber: () => block(params[0] === "latest" ? head : Number(params[0])), eth_maxPriorityFeePerGas: () => toHex(1_000_000), eth_chainId: () => "0x14a34",
      eth_getCode: () => code, eth_getStorageAt: () => pad(contract), eth_call: () => toHex(nonce, { size: 32 }), eth_getLogs: () => events(params[0]),
    } as Record<string, () => unknown>)[method]?.(),
    sponsor: async (method) => {
      asked.push(method);
      const said = say?.(method);
      if (said !== undefined && said !== null) return said;
      if (method === "eth_estimateUserOperationGas") return { callGasLimit: toHex(gas), verificationGasLimit: toHex(gas), preVerificationGas: toHex(gas) };
      if (method === "eth_sendUserOperation") return `0x${"11".repeat(32)}`;
      return { paymasterAndData: PAYMASTER };
    },
  });
});
after(() => worker.stop());

let next = 0;
/** A different wallet every time. */
const starter = () => privateKeyToAddress(toHex(++next, { size: 32 }));
const operation = (action: Action, self: Address) => ({ ...build(action, self), signature: "0x00" });
const making = (s = starter()) => operation({ kind: "create", starter: s, passkey: KEY, backup: null }, walletAddress(s));
const sending = (from: Address, to: Address = BOB) => operation({ kind: "send", recipient: to, amount: 1n }, from);

async function post(path: string, body: unknown, { ip = "203.0.113.1", origin = ORIGIN } = {}) {
  const r = await worker.mf.dispatchFetch(`${ORIGIN}${path}`, { method: "POST", headers: { origin, "cf-connecting-ip": ip }, body: JSON.stringify(body) });
  const text = await r.text();
  assert.ok(!text.includes(SPONSOR_KEY) && !text.includes("sponsor.test"), "the sponsor's address got out");
  return { status: r.status as number, body: JSON.parse(text) };
}
const outcome = async (...args: Parameters<typeof post>) => { const { body } = await post(...args); return body.error ?? "paid"; };

test("pays for a wallet's five actions, and asks Coinbase about nothing else", async () => {
  const from = walletAddress(starter());
  for (const op of [
    making(), sending(from),
    operation({ kind: "pay", recipient: BOB, amount: 1n, tradeRef: `0x${"00".repeat(32)}` }, from),
    operation({ kind: "recover", passkey: KEY, removed: [] }, from),
  ]) assert.equal(await outcome("/sponsor/prepare", op, { ip: "203.0.113.2" }), "paid");
  // Any other contract could take our call and burn gas with it.
  code = "0x6001";
  assert.equal(await outcome("/sponsor/prepare", sending(from)), "not_allowed");
  code = WALLET_CODE;
  contract = BOB;
  assert.equal(await outcome("/sponsor/prepare", sending(from)), "not_allowed");
  contract = WALLET_CONTRACT;
  asked = [];
  const op = sending(from);
  for (const bad of [{ ...op, callData: `${op.callData}00` }, { ...op, initCode: making().initCode }]) assert.equal(await outcome("/sponsor/prepare", bad), "not_allowed");
  assert.equal(await outcome("/sponsor/prepare", { ...op, paymasterAndData: "0x" }), "bad_request");
  assert.equal(await outcome("/sponsor/prepare", op, { origin: "https://attacker.example" }), "own_page_only");
  assert.deepEqual(asked, []);
});

test("sends on only an operation it agreed to pay for, exactly as agreed", async () => {
  const { body: { op } } = await post("/sponsor/prepare", making(), { ip: "203.0.113.3" });
  assert.match((await post("/sponsor/send", { ...op, signature: "0x1234" })).body.hash, /^0x[0-9a-f]{64}$/);
  assert.equal(await outcome("/sponsor/send", { ...op, callGasLimit: "0xffffff", signature: "0x1234" }), "not_allowed");
});

test("only a no about the operation itself counts as not sent; anything else is not known", async () => {
  const { body: { op } } = await post("/sponsor/prepare", making(), { ip: "203.0.113.40" });
  const answers = async (error: Error) => {
    say = (m) => { if (m === "eth_sendUserOperation") throw error; };
    const said = await outcome("/sponsor/send", { ...op, signature: "0x1234" }, { ip: "203.0.113.40" });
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
  head = START;
  nonce = 0;
});

test("two requests at once can't both take the last new-wallet place from one connection", async () => {
  const from = { ip: "203.0.113.4" };
  const all = await Promise.all(Array.from({ length: LIMITS.perSource[0].newWallets + 3 }, () => outcome("/sponsor/prepare", making(), from)));
  assert.equal(all.filter((x) => x === "paid").length, LIMITS.perSource[0].newWallets);
  assert.equal(all.filter((x) => x === "limit_new_wallets").length, 3);
  assert.equal(await outcome("/sponsor/prepare", making(), { ip: "203.0.113.5" }), "paid"); // someone else still can
});

const recovering = (from: Address) => operation({ kind: "recover", passkey: KEY, removed: [] }, from);

test("one wallet can't go past its own day, and keeps places for a recovery", async () => {
  const from = walletAddress(starter());
  const all: string[] = [];
  for (nonce = 0; nonce <= LIMITS.perWallet.move; nonce++) all.push(await outcome("/sponsor/prepare", sending(from), { ip: `203.0.113.${100 + (nonce % 4)}` }));
  assert.deepEqual(all, [...Array(LIMITS.perWallet.move).fill("paid"), "limit_wallet"]);
  assert.equal(await outcome("/sponsor/prepare", recovering(from), { ip: "203.0.113.6" }), "paid");
  nonce = 0;
});

test("a stranger asking about your wallet can't use up your day", async () => {
  // What a stranger can't do is move your nonce: only your key does.
  const victim = walletAddress(starter());
  for (let i = 0; i < LIMITS.perWallet.recover + 2; i++) assert.equal(await outcome("/sponsor/prepare", recovering(victim), { ip: "203.0.113.20" }), "paid");
  assert.equal(await outcome("/sponsor/prepare", recovering(victim), { ip: "203.0.113.21" }), "paid");
});

test("one connection can't ask without end, or hold more than its share of a pot", async () => {
  const from = { ip: "203.0.113.22" };
  const op = sending(walletAddress(starter()));
  const { body } = await post("/sponsor/prepare", op, from);
  asked = [];
  const most = LIMITS.perSource[0].calls;
  const all = await Promise.all(Array.from({ length: Math.floor(most / 3) + 2 }, () => outcome("/sponsor/prepare", op, from)));
  while ((await outcome("/sponsor/send", { ...body.op, signature: "0x1234" }, from)) !== "limit_source") all.push("sent");
  assert.ok(all.includes("limit_source") && all.includes("sent"));
  assert.equal(asked.length, most - 3); // every call to Coinbase was counted, and what was refused made none
  baseFee = 5_000_000 * 10; // a dearer day: a few fill the share
  gas = Math.floor((LIMITS.gasPerOperation / 5) * 0.4);
  const others: string[] = [];
  for (let i = 0; i < LIMITS.perSource[0].newWallets; i++) others.push(await outcome("/sponsor/prepare", recovering(walletAddress(starter())), { ip: "203.0.113.23" }));
  assert.deepEqual([others[0], others.at(-1)], ["paid", "limit_source"]);
  baseFee = 5_000_000;
  gas = 100_000;
});

test("everyone together can't go past the day's total, and one pot can't empty another", async () => {
  // Each at nearly the most one operation may be counted at. 0.014 gwei: the price the server works out from the mock chain.
  gas = Math.floor((LIMITS.gasPerOperation / 5) * 0.99);
  gas = Math.floor(gas * 0.8);
  baseFee = 5_000_000 * 10; // a dearer day, so it takes tens of wallets and not hundreds
  const all: string[] = [];
  while (all.at(-1) !== "limit_total" && all.length < 60) all.push(await outcome("/sponsor/prepare", making(), { ip: `198.51.100.${all.length}` }));
  const each = Math.ceil(gas * 5 * 0.122);
  const taken = all.filter((x) => x === "paid").length;
  assert.equal(all.at(-1), "limit_total");
  assert.ok(taken > 0 && taken * each <= LIMITS.total.create, `${taken} at ${each}`);
  assert.equal(await outcome("/sponsor/prepare", sending(walletAddress(starter())), { ip: "198.51.100.200" }), "paid");
  baseFee *= 10;
  assert.equal(await outcome("/sponsor/prepare", sending(walletAddress(starter())), { ip: "198.51.100.201" }), "network_busy");
  baseFee = 5_000_000;
  gas *= 2;
  assert.equal(await outcome("/sponsor/prepare", sending(walletAddress(starter())), { ip: "198.51.100.202" }), "sponsor_refused");
  gas = 100_000;
});

test("a clear no doesn't free a place that another request is still using", async () => {
  // Two at once about the same new wallet: one is refused, the other agreed. The agreed one must still be counted.
  const from = { ip: "203.0.113.30" };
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
  const from = { ip: "203.0.113.7" };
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
  await outcome("/sponsor/prepare", sending(walletAddress(starter())), { ip: "203.0.113.8" });
  say = (m) => { if (m === "pm_getPaymasterStubData") throw new RpcError(-32001, "gas policy says no"); };
  await outcome("/sponsor/prepare", sending(walletAddress(starter())), { ip: "203.0.113.8" });
  say = null;
  await new Promise((r) => setTimeout(r, 200));
  const log = worker.logs.join("");
  assert.match(log, /gas policy says no/); // the log does work
  assert.ok(!log.includes(SPONSOR_KEY));
});

test("nobody on the sanctions list is paid for, sending or receiving", async () => {
  const from = walletAddress(starter());
  const via = { ip: "203.0.113.9" };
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

const ledger = async () => { const all = await worker.mf.getDurableObjectNamespace("LEDGER"); return all.get(all.idFromName("everyone")); };

// catches: one person with a free block of IPv6 addresses taking a whole pot, so nobody else can pay, join or recover
test("one IPv6 block can't empty a pot, however many connections it is cut into", async () => {
  baseFee = 5_000_000 * 10;
  gas = Math.floor((LIMITS.gasPerOperation / 5) * 0.8);
  const said: string[] = [];
  for (let i = 0; i < 16; i++) said.push(await outcome("/sponsor/prepare", sending(walletAddress(starter())), { ip: `2001:db8:1:${(i * 0x100).toString(16)}::1` }));
  const each = Math.ceil(gas * 5 * 0.122);
  const [, block48, block32] = LIMITS.perSource;
  assert.ok(said.filter((x) => x === "paid").length <= Math.min(block48.newWallets, (LIMITS.total.move * block48.share) / each));
  assert.notEqual(said.at(-1), "paid");
  // The /48 next to it still can, and so can everyone else.
  assert.equal(await outcome("/sponsor/prepare", sending(walletAddress(starter())), { ip: "2001:db8:2::1" }), "paid");
  assert.equal(await outcome("/sponsor/prepare", sending(walletAddress(starter())), { ip: "198.51.100.210" }), "paid");
  baseFee = 5_000_000;
  gas = 100_000;
  // The same for the /32 around them, and for calls.
  const book = await ledger();
  const from = (n: number) => [`a${n}`, `b${n}`, "c"];
  let calls = 0;
  for (let i = 0; i < 20; i++) if (await book.use(from(i), "calls", LIMITS.perSource[0].calls)) calls += LIMITS.perSource[0].calls;
  assert.equal(calls, block32.calls);
});

// catches: a pot kept full by people who only ask; and one given back though the money can still be, or was, spent
test("a place nobody used is given back once the sponsor's yes has ended, and only then", async () => {
  const book = await ledger();
  let n = 0;
  const hashes: Hex[] = [];
  const fillOne = async (until: number, gwei = LIMITS.perOperation) => {
    n++;
    const r = await book.claim({ wallet: walletAddress(starter()), nonce: 0, purpose: "recover", source: [`x${n}`, `y${n}`, `z${n}`], gwei });
    if (!("id" in r)) return false;
    hashes.push(toHex(n, { size: 32 }));
    await book.agreed(r.id, { hash: hashes.at(-1), block: toHex(START), until });
    return true;
  };
  const fill = async (until: number) => { for (const gwei of [LIMITS.perOperation, 50_000]) while (await fillOne(until, gwei)); };
  const honest = () => outcome("/sponsor/prepare", recovering(walletAddress(starter())), { ip: `198.51.101.${++n}` });
  const now = Math.floor(Date.now() / 1000);
  baseFee = 5_000_000 * 10; // so that the honest one needs nearly a whole place
  gas = Math.floor((LIMITS.gasPerOperation / 5) * 0.8);
  await fill(now - 61);
  assert.equal(await honest(), "paid"); // over, and the chain says none of them ran
  // One that is still good may yet run, and one just over may be running.
  for (const until of [now + 120, now - 5]) await fillOne(until);
  assert.deepEqual(await book.ended(["", "", ""]), []);
  // Over, and the wallets' nonces have moved. If what ran there was something else, as in any wallet in daily use, the place is free.
  await fill(now - 61);
  nonce = 1;
  assert.equal(await honest(), "paid");
  // If it was what we agreed to, perhaps sent through another bundler, it was paid for, and counts.
  await book.neverRan(hashes.splice(0));
  await fill(now - 61);
  for (const hash of hashes) ran.set(hash, { at: START, success: true, cost: LIMITS.perOperation * 1e9 });
  assert.equal(await honest(), "limit_total");
  nonce = 0;
  baseFee = 5_000_000;
  gas = 100_000;
});

// catches: a way round the new-wallet limit, by letting one of a wallet's places run out
test("giving a place back doesn't forget a wallet that holds another", async () => {
  const book = await ledger();
  const source = ["q0", "q1", "q2"];
  const until = Math.floor(Date.now() / 1000) - 61;
  const take = async (wallet: string, purpose: string, hash: Hex) => {
    const r = await book.claim({ wallet, nonce: 0, purpose, source, gwei: 1 });
    if ("id" in r) await book.agreed(r.id, { hash, block: toHex(START), until });
    return r.refused ?? "taken";
  };
  const wallets = Array.from({ length: LIMITS.perSource[0].newWallets }, () => walletAddress(starter()));
  const hash = (i: number, what: string) => `${what}-${i}` as Hex;
  for (const [i, w] of wallets.entries()) for (const purpose of ["move", "recover"]) assert.equal(await take(w, purpose, hash(i, purpose)), "taken");
  await book.neverRan(wallets.map((_, i) => hash(i, "move")));
  assert.equal(await take(walletAddress(starter()), "move", "0xa"), "limit_new_wallets");
  await book.neverRan(wallets.map((_, i) => hash(i, "recover")));
  assert.equal(await take(walletAddress(starter()), "move", "0xb"), "taken");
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
