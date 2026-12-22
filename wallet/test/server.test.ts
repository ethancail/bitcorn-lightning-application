// guards: money, trust, protocol
// catches: BitCorn paying for something it shouldn't, more than its limits, or the sponsor's address getting out
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { toHex, type Address, type Hex } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { networkFor } from "../src/config.ts";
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
let say: ((method: string) => unknown) | null = null;

before(async () => {
  worker = await startWorker({
    listed: [LISTED],
    chain: async (method) => (method === "eth_getBlockByNumber" ? { baseFeePerGas: toHex(5_000_000) } : method === "eth_chainId" ? "0x14a34" : toHex(1_000_000)),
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
const operation = (action: Action, self: Address) => ({ ...build(action, self), nonce: "0x0", signature: "0x00" });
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

test("one wallet can't go past its own day", async () => {
  const from = walletAddress(starter());
  const op = operation({ kind: "recover", passkey: KEY, removed: null }, from);
  const all = await Promise.all(Array.from({ length: LIMITS.perWallet.recover + 2 }, () => outcome("/sponsor/prepare", op, { ip: "203.0.113.6" })));
  assert.equal(all.filter((x) => x === "paid").length, LIMITS.perWallet.recover);
  assert.equal(all.filter((x) => x === "limit_wallet").length, 2);
});

test("everyone together can't go past the day's total, and one pot can't empty another", async () => {
  // Each at nearly the most one operation may cost.
  const perGas = 0.014; // gwei: twice (1.2 x base fee + tip), as the server works it out
  gas = Math.floor(LIMITS.perOperation / perGas / 5 * 0.95);
  const cost = Math.ceil(gas * 5 * perGas);
  const fits = Math.floor((LIMITS.total.create - 10 * 7_000) / cost); // earlier tests used a little
  const all: string[] = [];
  for (let i = 0; i < fits + 3; i++) all.push(await outcome("/sponsor/prepare", making(), { ip: `198.51.100.${i}` }));
  assert.ok(all.includes("paid"));
  assert.equal(all.at(-1), "limit_total");
  assert.equal(await outcome("/sponsor/prepare", sending(walletAddress(starter())), { ip: "198.51.100.200" }), "paid");
  gas *= 2;
  assert.equal(await outcome("/sponsor/prepare", sending(walletAddress(starter())), { ip: "198.51.100.201" }), "network_busy");
  gas = 100_000;
});

test("a clear no from Coinbase gives the place back; silence doesn't", async () => {
  const from = { ip: "203.0.113.7" };
  const tries = LIMITS.newWalletsPerSource + 1;
  say = (m) => { if (m === "pm_getPaymasterData") throw new RpcError(-32001, "called address not in allowlist"); };
  for (let i = 0; i < tries; i++) assert.equal(await outcome("/sponsor/prepare", making(), from), "sponsor_refused");
  say = (m) => { if (m === "pm_getPaymasterData") throw new Error("no answer"); };
  for (let i = 0; i < tries - 1; i++) assert.equal(await outcome("/sponsor/prepare", making(), from), "sponsor_down");
  say = null;
  assert.equal(await outcome("/sponsor/prepare", making(), from), "limit_new_wallets");
});

test("the sponsor's address stays out of the log, even when Coinbase repeats it", async () => {
  say = (m) => { if (m === "pm_getPaymasterStubData") throw new RpcError(-32001, `bad key ${SPONSOR_KEY}`); };
  await outcome("/sponsor/prepare", making(), { ip: "203.0.113.8" });
  say = (m) => { if (m === "pm_getPaymasterStubData") throw new RpcError(-32001, "gas policy says no"); };
  await outcome("/sponsor/prepare", making(), { ip: "203.0.113.8" });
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
