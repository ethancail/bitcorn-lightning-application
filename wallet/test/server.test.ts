// guards: money, trust, protocol
// catches: BitCorn paying for something it shouldn't, more than its limits, or the sponsor's address getting out
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { pad, toHex, type Address, type Hex } from "viem";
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

before(async () => {
  worker = await startWorker({
    listed: [LISTED],
    chain: async (method) => ({
      eth_getBlockByNumber: { baseFeePerGas: toHex(baseFee) }, eth_maxPriorityFeePerGas: toHex(1_000_000), eth_chainId: "0x14a34",
      eth_getCode: code, eth_getStorageAt: pad(contract), eth_call: toHex(nonce, { size: 32 }),
    })[method],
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
    operation({ kind: "recover", passkey: KEY, removed: null }, from),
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
  const { body: op } = await post("/sponsor/prepare", making(), { ip: "203.0.113.3" });
  assert.match((await post("/sponsor/send", { ...op, signature: "0x1234" })).body.hash, /^0x[0-9a-f]{64}$/);
  assert.equal(await outcome("/sponsor/send", { ...op, callGasLimit: "0xffffff", signature: "0x1234" }), "not_allowed");
});

test("two requests at once can't both take the last new-wallet place from one connection", async () => {
  const from = { ip: "203.0.113.4" };
  const all = await Promise.all(Array.from({ length: LIMITS.newWalletsPerSource + 3 }, () => outcome("/sponsor/prepare", making(), from)));
  assert.equal(all.filter((x) => x === "paid").length, LIMITS.newWalletsPerSource);
  assert.equal(all.filter((x) => x === "limit_new_wallets").length, 3);
  assert.equal(await outcome("/sponsor/prepare", making(), { ip: "203.0.113.5" }), "paid"); // someone else still can
});

const recovering = (from: Address) => operation({ kind: "recover", passkey: KEY, removed: null }, from);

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
  const all = await Promise.all(Array.from({ length: LIMITS.requestsPerSource + 2 }, () => outcome("/sponsor/prepare", op, from)));
  assert.equal(all.filter((x) => x === "limit_source").length, 2);
  baseFee = 5_000_000 * 10; // a dearer day: a few fill the share
  gas = Math.floor((LIMITS.gasPerOperation / 5) * 0.4);
  const others: string[] = [];
  for (let i = 0; i < LIMITS.newWalletsPerSource; i++) others.push(await outcome("/sponsor/prepare", recovering(walletAddress(starter())), { ip: "203.0.113.23" }));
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
  for (let i = 0; i < LIMITS.newWalletsPerSource; i++) {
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
  const tries = LIMITS.newWalletsPerSource + 1;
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

// catches: the page, and the request for the 12 words on it, being served to someone who can read or change it on the way
test("plain HTTP is never answered with the page: it is sent to HTTPS", async () => {
  const get = (url: string) => worker.mf.dispatchFetch(url, { redirect: "manual" });
  const plain = await get("http://wallet.test/a?b=1");
  assert.deepEqual([plain.status, plain.headers.get("location")], [308, "https://wallet.test/a?b=1"]);
  const secure = await get(`${ORIGIN}/`);
  assert.equal(secure.status, 200);
  assert.match(secure.headers.get("strict-transport-security"), /^max-age=63072000; includeSubDomains; preload$/);
});
