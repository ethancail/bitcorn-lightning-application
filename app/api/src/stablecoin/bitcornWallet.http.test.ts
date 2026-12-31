// guards: money, trust, integrity
// Catches: the membership token reaching a page; a ticket for a wallet the caller
// picked; the BitCorn wallet showing up on a node where it is off, or on the
// treasury, or before a treasury knows that it is one; a member not told that a
// wallet turned off since is where their money is; one payment written over
// another; a payment that may have left being taken off the list by anything but
// a certain answer to the last request for it, or by linking another wallet; a
// wrong "sent" that nothing can put right; a wallet from another network offered
// for real money; one wallet linked in place of another nobody asked about; and two
// saved names that read the same, or one that a save quietly moves to another address.
//
// Through handleRequest, with the call to the wallet's server stubbed at
// workerFetch, the only way there.

import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-wallet-"));
const TREASURY = "03" + "ee".repeat(32);
process.env.DB_DIR = path.join(TMP, "db");
process.env.SECRETS_DIR = path.join(TMP, "secrets");
process.env.TREASURY_PUBKEY = TREASURY;
process.env.BITCORN_WALLET_URL = "https://wallet.test";

const workerFetch = vi.hoisted(() => vi.fn());
vi.mock("../lib/workerFetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/workerFetch")>()),
  workerFetch,
}));

const MEMBER = "02" + "ab".repeat(32);
const LINKED = "0x" + "a1".repeat(20);
const FOREIGN = "0x" + "ee".repeat(20);
const SELLER = "0x" + "5e".repeat(20);
const TICKET = "ab".repeat(24);
const ref = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const payment = (n: number, over = {}) => ({ trade_ref: ref(n), recipient_address: SELLER, amount_units: "5000000", note: "corn", ...over });

const { handleRequest } = await import("../index");
const { ENV } = await import("../config/env");
const { runMigrations } = await import("../db/migrate");
runMigrations();
const { db } = await import("../db");
const { listActiveBaseWallets, recordSyncSuccess, upsertMemberBaseWallet, upsertSettlementEvent, upsertUsdcBalance } = await import("../base/store");
const { linkedKind, setLinkedKind } = await import("./bitcornWallet");
const { storeSanctionsList } = await import("./sanctions");
storeSanctionsList({ addresses: ["0x" + "de".repeat(20)], publishDate: "12/18/2026" }, Date.now());

/** The node's list is whole up to this block (base/sync.ts, the second reading). */
const wholeTo = (block: number, chain = 84532) => db.prepare("UPDATE base_sync_cursor SET complete_to_block = ?, chain_id = ?, router_address = ? WHERE id = 1").run(block, chain, FOREIGN);
/** The network's own node. `made`: when it made the block it is asked for, or null when it doesn't say. `is`: which network it says it is, or null for no answer. */
const network = (made: number | null) => {
  const net = { made, is: 84532 as number | null, asked: [] as string[] };
  vi.stubGlobal("fetch", async (_url: unknown, init: { body: string }) => {
    const { id, method, params } = JSON.parse(init.body);
    net.asked.push(method);
    const result = method === "eth_chainId" ? net.is && `0x${net.is.toString(16)}`
      : method === "eth_getBlockByNumber" && net.made !== null && { number: params[0], timestamp: `0x${Math.floor(net.made / 1000).toString(16)}`, transactions: [] };
    return Response.json({ jsonrpc: "2.0", id, ...(result ? { result } : { error: { code: -32000, message: "no" } }) });
  });
  return net;
};
const iAm = (pubkey: string) => db.prepare(
  `INSERT OR REPLACE INTO lnd_node_info (id, pubkey, network, node_role, updated_at) VALUES (1, ?, 'regtest', 'node', 0)`,
).run(pubkey);

afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
beforeEach(() => {
  iAm(MEMBER);
  ENV.baseChainId = 84532;
  recordSyncSuccess(0, 0);
  wholeTo(0);
  ENV.bitcornWalletUrl = "https://wallet.test";
  for (const t of ["member_base_wallet", "stablecoin_payment", "base_settlement_event", "stablecoin_name", "base_usdc_balance_cache"]) db.prepare(`DELETE FROM ${t}`).run();
  upsertMemberBaseWallet(MEMBER, LINKED, 1);
  workerFetch.mockReset().mockImplementation(async () => Response.json({ ticket: TICKET, until: 1 }));
});

function call(method: string, url: string, body?: unknown): Promise<{ status: number; body: any }> {
  const req: any = new PassThrough();
  Object.assign(req, { method, url, headers: { "content-type": "application/json", host: "192.168.1.5:3101", origin: "http://192.168.1.5:3200" }, socket: { remoteAddress: "127.0.0.1" } });
  req.end(body === undefined ? "" : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    let status = 0;
    const res: any = {
      setHeader() {}, getHeader() {},
      writeHead(s: number) { status = s; return res; },
      end(raw?: string) { resolve({ status, body: raw ? JSON.parse(raw) : null }); return res; },
    };
    handleRequest(req, res).catch(reject);
  });
}
const ticket = (body: unknown) => call("POST", "/api/stablecoin/wallet/ticket", body);
const asked = async () => ((await call("GET", "/api/stablecoin/payments/asked")).body.payments as { trade_ref: string; state: string }[]).map((p) => [p.trade_ref, p.state]);
const ended = (trade_ref: string, state: string, tx_hash?: string, attempt?: string) => call("POST", "/api/stablecoin/payments/ended", { trade_ref, state, tx_hash, attempt });
/** Ask the wallet for this payment, as one request by that name. */
const ask = (n: number, attempt = "a", over = {}) => ticket({ for: "payment", payment: payment(n, over), attempt });
const settled = (tradeRef: string, senderAddress = LINKED) => upsertSettlementEvent({
  blockNumber: 1, txHash: ref(900), logIndex: 0, senderAddress, recipientAddress: SELLER, amountUnits: 5_000_000n, feeUnits: 12_500n, tradeRef, settledAt: 1, discoveredAt: 1,
});

it("a ticket is for the wallet this node has linked, whatever the request names, and only the ticket comes back", async () => {
  const out = await ticket({ for: "linked_wallet", wallet: FOREIGN, wallet_address: FOREIGN });
  expect(out).toEqual({ status: 200, body: { ticket: TICKET } });
  const [where, init, worker] = workerFetch.mock.calls[0];
  expect([where, worker, JSON.parse(init.body), init.redirect]).toEqual(["/ticket", "https://wallet.test", { wallet: LINKED }, "error"]);
  // A new wallet has no address yet.
  await ticket({ for: "new_wallet", wallet: FOREIGN });
  expect(JSON.parse(workerFetch.mock.calls[1][1].body)).toEqual({ wallet: null });
});

it("a lapsed member gets no ticket, and is told apart from a wallet that can't be reached", async () => {
  workerFetch.mockImplementation(async () => Response.json({ error: "scope_insufficient" }, { status: 403 }));
  expect((await ticket({ for: "linked_wallet" })).body).toEqual({ ticket: null, why: "not_a_member" });
  workerFetch.mockRejectedValue(new Error("down"));
  expect((await ticket({ for: "linked_wallet" })).body).toEqual({ ticket: null, why: "unreachable" });
});

it("off, or on the treasury: no such routes, and the wallet status is exactly what it was", async () => {
  const before = { wallet_address: LINKED, registered_at: 1, registered_seconds_ago: expect.any(Number), is_active: true };
  const off = async (address: object) => {
    expect((await ticket({ for: "new_wallet" })).status).toBe(404);
    expect((await call("GET", "/api/stablecoin/payments/asked")).status).toBe(404);
    expect((await call("POST", "/api/stablecoin/payments/note", payment(1))).status).toBe(404);
    expect((await ended(ref(1), "not_sent")).status).toBe(404);
    for (const [method, url, body] of [["GET", ""], ["POST", "", { address: SELLER, name: "Dave" }], ["DELETE", `/${SELLER}`]] as const) expect((await call(method, `/api/stablecoin/names${url}`, body)).status).toBe(404);
    expect((await call("GET", "/api/stablecoin/wallet")).body).toEqual(address);
    expect(workerFetch).not.toHaveBeenCalled();
  };
  ENV.bitcornWalletUrl = null;
  await off(before);
  // Turned off with a BitCorn wallet linked: only that it is one, so that the page can say where the money is, also once it is unlinked. Not one of another network, and no word of it once MetaMask is linked.
  setLinkedKind(MEMBER, "bitcorn");
  await off(before);
  db.prepare("UPDATE member_base_wallet SET chain_id = 84532").run();
  await off({ ...before, wallet_kind: "bitcorn" });
  await call("DELETE", "/api/stablecoin/wallet");
  await off({ wallet_address: null, registered_at: null, registered_seconds_ago: null, is_active: false, wallet_kind: "bitcorn" });
  upsertMemberBaseWallet(MEMBER, LINKED, 1);
  setLinkedKind(MEMBER, "other");
  await off(before);
  ENV.bitcornWalletUrl = "https://wallet.test";
  iAm(TREASURY);
  await off({ wallet_address: null, registered_at: null, registered_seconds_ago: null, is_active: false });
  // A node that has just started and doesn't know who it is may be the treasury.
  db.prepare("DELETE FROM lnd_node_info").run();
  expect((await ticket({ for: "new_wallet" })).status).toBe(404);
  expect(workerFetch).not.toHaveBeenCalled();
  // On, for a member.
  iAm(MEMBER);
  expect((await call("GET", "/api/stablecoin/wallet")).body).toEqual({ ...before, bitcorn_wallet_url: "https://wallet.test", wallet_kind: "other", test_network: true });
});

// Catches: a payment made once shown twice in the member's list; one that has no other row left out of it, or shown with no word that the network dropped it.
it("a payment that came back under another hash is one line in the list, and one that didn't come back stays", async () => {
  const row = (n: number, tradeRef: string) => upsertSettlementEvent({
    blockNumber: n, txHash: ref(n), logIndex: 0, senderAddress: LINKED, recipientAddress: SELLER, amountUnits: 5_000_000n, feeUnits: 12_500n, tradeRef, settledAt: 1, discoveredAt: 1,
  });
  row(1, ref(71)); row(2, ref(71)); row(3, ref(72));
  db.prepare("UPDATE base_settlement_event SET chain_id = 84532, router_address = ?").run(FOREIGN);
  db.prepare("UPDATE base_settlement_event SET missing_since = 5 WHERE block_number IN (1, 3)").run();
  const list = async () => (await call("GET", "/api/stablecoin/settlements")).body.settlements.map((s: any) => [s.block_number, s.missing_since]);
  expect(await list()).toEqual([[3, 5], [2, null]]);
});

// Catches: a payment that no page of the list has, because a stranger put more into one block than a page holds; and the member's own small one left out with the dust.
it("read page by page the list has every payment once, however many are in one block, and without dust only what came in under a cent is missing", async () => {
  const add = (block: number, log: number, units: bigint, sent = false) => upsertSettlementEvent({
    blockNumber: block, txHash: ref(block), logIndex: log, senderAddress: sent ? LINKED : SELLER, recipientAddress: sent ? SELLER : LINKED, amountUnits: units, feeUnits: 0n, tradeRef: ref(1000 * block + log), settledAt: 1, discoveredAt: 1,
  });
  add(1, 0, 5_000_000n, true);
  for (let i = 0; i < 7; i++) add(2, i, 1n);
  add(2, 7, 10_000n); add(2, 8, 9_999n); add(2, 9, 1n, true);
  const all = async (more: string) => {
    const got: string[] = [];
    for (let at = "", i = 0; i < 20; i++) {
      const { settlements, next_before_block } = (await call("GET", `/api/stablecoin/settlements?limit=2${at}${more}`)).body;
      got.push(...settlements.map((s: any) => `${s.block_number}.${s.log_index}`));
      if (next_before_block === null) break;
      const last = settlements.at(-1);
      at = `&before_block=${last.block_number + 1}&before_log_index=${last.log_index}`;
    }
    return got;
  };
  expect(await all("")).toEqual(["2.9", "2.8", "2.7", "2.6", "2.5", "2.4", "2.3", "2.2", "2.1", "2.0", "1.0"]);
  expect(await all("&without_dust=1")).toEqual(["2.9", "2.7", "1.0"]);
});

// Catches: a payment dated by when this node read it, with no word that it isn't the payment's own time; and one that a wallet linked before made, likewise.
it("a payment comes with the time of its block, and null where that isn't known", async () => {
  settled(ref(1));
  upsertSettlementEvent({ blockNumber: 7, txHash: ref(907), logIndex: 0, senderAddress: LINKED, recipientAddress: SELLER, amountUnits: 5_000_000n, feeUnits: 1n, tradeRef: ref(7), settledAt: Date.now(), discoveredAt: Date.now(), blockMadeAt: 1_798_519_708_000 });
  expect((await call("GET", "/api/stablecoin/settlements")).body.settlements.map((s: any) => [s.block_number, s.block_made_at])).toEqual([[7, 1_798_519_708_000], [1, null]]);
  upsertUsdcBalance(LINKED, 1n, 1, 1);
  upsertMemberBaseWallet(MEMBER, FOREIGN, 2);
  expect((await call("GET", "/api/stablecoin/payments/asked")).body.went.map((p: any) => [p.trade_ref, p.seen_at])).toEqual([[ref(7), 1_798_519_708_000]]);
});

// Catches: seconds and milliseconds mixed up, or the time of linking sent in place of the time since.
it("the wallet status says how many seconds ago the wallet was linked, by this node's own clock", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_090_000 });
  upsertMemberBaseWallet(MEMBER, LINKED, 1_700_000_000_000);
  expect((await call("GET", "/api/stablecoin/wallet")).body.registered_seconds_ago).toBe(90);
});

it("only a contract's signature is remembered as the BitCorn wallet's, and only where it is on", () => {
  const [contract, plain] = ["0x" + "11".repeat(300), "0x" + "11".repeat(65)];
  expect([linkedKind("bitcorn", contract), linkedKind("bitcorn", plain), linkedKind(undefined, contract)]).toEqual(["bitcorn", "other", "other"]);
  ENV.bitcornWalletUrl = null;
  expect(linkedKind("bitcorn", contract)).toBe("other");
});

it("a payment is written down before its ticket is asked for; the same one again is the same, another with its reference is refused", async () => {
  workerFetch.mockImplementation(async () => { expect(await asked()).toEqual([[ref(1), "maybe"]]); return Response.json({ ticket: TICKET }); });
  expect((await ticket({ for: "payment", payment: payment(1) })).status).toBe(200);
  expect((await ticket({ for: "payment", payment: payment(1) })).status).toBe(200);
  for (const over of [{ amount_units: "6000000" }, { recipient_address: FOREIGN }]) expect((await ticket({ for: "payment", payment: payment(1, over) })).status).toBe(409);
  for (const bad of [payment(0), payment(2, { amount_units: "0" }), payment(2, { recipient_address: "0x12" }), undefined]) expect((await ticket({ for: "payment", payment: bad })).status).toBe(400);
  expect(workerFetch).toHaveBeenCalledTimes(2);
});

it("a payment stays 'maybe' until a certain answer, or the chain, settles it", async () => {
  for (const n of [1, 2, 3, 4]) await ask(n);
  await ended(ref(1), "not_sent", undefined, "a");
  await ended(ref(2), "sent", ref(77));
  // What went is never called unsent. A "sent" with no transaction, a "no" that nobody owns, or a word that isn't an answer, changes nothing.
  await ended(ref(2), "not_sent", undefined, "a");
  expect([(await ended(ref(3), "sent")).status, (await ended(ref(3), "not_sent")).status, (await ended(ref(3), "unsure")).status]).toEqual([400, 400, 400]);
  expect(new Map(await asked() as [string, string][])).toEqual(new Map([[ref(2), "sent"], [ref(3), "maybe"], [ref(4), "maybe"]]));
  // Someone else's payment with the same reference settles nothing of ours; our own does, and carries the note.
  settled(ref(3), FOREIGN);
  expect((await asked()).length).toBe(3);
  db.prepare("DELETE FROM base_settlement_event").run();
  settled(ref(3));
  expect((await asked()).map(([r]) => r).sort()).toEqual([ref(2), ref(4)]);
  expect((await call("GET", "/api/stablecoin/settlements")).body.settlements.map((s: any) => s.note)).toEqual(["corn"]);
});

it("a 'no' closes only the last request for a payment; and the search starts at the first", async () => {
  const start = Date.now();
  vi.useFakeTimers({ now: start, toFake: ["Date"] });
  await ask(1, "first");
  vi.setSystemTime(start + 900_000);
  await ask(1, "second");
  await ended(ref(1), "not_sent", undefined, "first"); // it was slow to arrive
  const { payments } = (await call("GET", "/api/stablecoin/payments/asked")).body;
  expect(payments.map((p: any) => [p.state, p.asked_at])).toEqual([["maybe", start]]);
  await ended(ref(1), "not_sent", undefined, "second");
  expect(await asked()).toEqual([]);
});

// Catches: a payment that went called doubtful, and so paid twice, because the node has read its block only once, seconds after it was made, and missed it there; or
// because the place it goes by, or the time, is another network's.
it("a wrong 'sent' doesn't last; a right one isn't doubted until the node's list is whole up to ten minutes later, by the network's own time", async () => {
  const start = Date.now();
  vi.useFakeTimers({ now: start, toFake: ["Date"] });
  const net = network(null);
  await ask(1, "first");
  await ended(ref(1), "sent", ref(666));
  await ended(ref(1), "sent", ref(77));
  const one = async () => (await call("GET", "/api/stablecoin/payments/asked")).body.payments.map((p: any) => [p.state, p.tx_hash]);
  expect(await one()).toEqual([["sent", ref(77)]]);
  expect(net.asked).toEqual([]); // an ordinary payment asks the network nothing
  vi.setSystemTime(start + 3_600_000);
  // All of it read once, a moment ago; and twice, but on another network.
  recordSyncSuccess(9, start + 3_600_000);
  net.made = start + 11 * 60_000;
  for (const chain of [84532, 8453]) {
    wholeTo(chain === 84532 ? 0 : 9, chain);
    expect(await one()).toEqual([["sent", ref(77)]]);
  }
  expect(net.asked).toEqual([]);
  // No answer; too early; and late enough, but from another network, or from one that doesn't say which it is.
  for (const [block, at, is] of [[4, null, 84532], [5, start - 60_000, 84532], [6, start + 9 * 60_000, 84532], [7, start + 11 * 60_000, 8453], [8, start + 11 * 60_000, null]] as const) {
    wholeTo(block);
    Object.assign(net, { made: at, is });
    expect(await one()).toEqual([["sent", ref(77)]]);
    for (const say of [["dismissed"], ["not_sent", undefined, "first"]] as const) await ended(ref(1), say[0], ...say.slice(1) as [undefined, string]);
    expect(await one()).toEqual([["sent", ref(77)]]);
  }
  expect(net.asked.length).toBe(10); // two small reads for each block
  wholeTo(9);
  net.is = 84532;
  expect(await one()).toEqual([["maybe", null]]);
  await ended(ref(1), "dismissed");
  expect(await one()).toEqual([]);
});

// Catches: a payment called missing by the time of another block, of another network's (review G, 3), or of none; and one that a member's browser never hears the end of, because it can't ask the network itself.
it("the page gets the time of the very block up to which the list is whole, once a payment has been in doubt for long enough; and none otherwise", async () => {
  const start = Date.now();
  vi.useFakeTimers({ now: start, toFake: ["Date"] });
  const net = network(start + 90 * 60_000);
  /** Asked twice, as the page does: the first time the node only begins to find out. */
  const says = async () => { await call("GET", "/api/stablecoin/sync-cursor"); await new Promise((r) => setTimeout(r, 30)); return (await call("GET", "/api/stablecoin/sync-cursor")).body.complete_to; };
  const promise = (block: number) => ({ chain_id: 84532, settlement_router_address: FOREIGN, block_number: block });
  await ask(1, "first");
  wholeTo(21);
  expect(await says()).toEqual(promise(21));
  expect(net.asked).toEqual([]); // too soon to be of use
  vi.setSystemTime(start + 125 * 60_000);
  const inSeconds = Math.floor(net.made! / 1000) * 1000;
  expect(await says()).toEqual({ ...promise(21), made_at: inSeconds });
  // The list goes on, and nobody can say when that block was made: the time of the one before isn't passed off as its own.
  net.made = null;
  wholeTo(22);
  expect(await says()).toEqual(promise(22));
  // Nor is another network's, or one's that doesn't say which it is: BASE_RPC_URL can have been set for the network this node was on before.
  net.made = start + 90 * 60_000;
  for (const [block, is] of [[23, 8453], [24, null]] as const) {
    net.is = is;
    wholeTo(block);
    expect(await says()).toEqual(promise(block));
  }
  expect(net.asked.length).toBe(8); // two small reads for each block
  ENV.bitcornWalletUrl = null;
  wholeTo(21);
  expect(await says()).toEqual(promise(21));
});

it("linking another wallet hides no payment that may have been sent, and that one gets no ticket any more", async () => {
  await ask(1);
  await ask(2);
  await ended(ref(2), "sent", ref(77));
  upsertMemberBaseWallet(MEMBER, FOREIGN, 2);
  expect((await call("GET", "/api/stablecoin/payments/asked")).body.payments.map((p: any) => [p.trade_ref, p.wallet_address])).toEqual([[ref(1), LINKED]]);
  workerFetch.mockClear();
  // Asked again, that wallet can say what became of it. BitCorn pays for nothing there.
  expect((await ask(1, "b")).body).toEqual({ ticket: null, why: "other_wallet" });
  expect(workerFetch).not.toHaveBeenCalled();
  await ended(ref(1), "not_sent", undefined, "b");
  expect(await asked()).toEqual([]);
});

// catches: a bill paid a second time with the wallet that was linked since, because the node stopped speaking of the first payment once it knew that it went; and another member's payment, which this node has too, told of as this member's;
// or a payment that somebody on the network only says went passed off as one the node has read
it("a payment that went from a wallet that isn't linked any more is still told of, for four weeks; nobody else's is, and the linked wallet's own isn't twice", async () => {
  const start = Date.now(), DAY = 86_400_000, NEXT = "0x" + "b2".repeat(20), METAMASK = "0x" + "c3".repeat(20);
  vi.useFakeTimers({ now: start, toFake: ["Date"] });
  const went = async () => ((await call("GET", "/api/stablecoin/payments/asked")).body.went as any[]).map((p) => [p.trade_ref, p.by, p.asked_at, p.tx_hash, p.indexed]);
  await ask(1);
  await ask(2);
  await ended(ref(2), "sent", ref(77)); // the wallet's word; the node hasn't read it yet
  settled(ref(1));
  settled(ref(8), FOREIGN); // another member's, to the same seller
  expect(await went()).toEqual([]); // the linked one's are in its own list
  // MetaMask was linked before the wallet was offered here, so nothing of its payment was written down.
  upsertUsdcBalance(METAMASK, 1n, 1, 1);
  upsertSettlementEvent({ blockNumber: 2, txHash: ref(901), logIndex: 0, senderAddress: METAMASK, recipientAddress: SELLER, amountUnits: 5_000_000n, feeUnits: 1n, tradeRef: ref(9), settledAt: start, discoveredAt: start });
  upsertMemberBaseWallet(MEMBER, NEXT, 2);
  expect(await went()).toEqual([[ref(9), "other", null, ref(901), true], [ref(1), "bitcorn", start, ref(900), true], [ref(2), "bitcorn", start, ref(77), false]]);
  expect(await asked()).toEqual([]);
  vi.setSystemTime(start + 27 * DAY);
  expect((await went()).length).toBe(3);
  vi.setSystemTime(start + 28 * DAY);
  expect(await went()).toEqual([]);
});

// catches: a bill paid a second time because its first payment was in doubt for more than four weeks before it went
it("the four weeks count from when it went, and not from the first time it was asked for", async () => {
  const start = Date.now(), DAY = 86_400_000;
  vi.useFakeTimers({ now: start, toFake: ["Date"] });
  const told = async () => ((await call("GET", "/api/stablecoin/payments/asked")).body.went as any[]).map((p) => [p.trade_ref, p.asked_at, p.seen_at]);
  await ask(1);
  await ask(2);
  const now = start + 29 * DAY;
  vi.setSystemTime(now);
  await ask(1, "b");
  await ask(2, "b");
  await ended(ref(2), "sent", ref(77));
  upsertSettlementEvent({ blockNumber: 1, txHash: ref(900), logIndex: 0, senderAddress: LINKED, recipientAddress: SELLER, amountUnits: 5_000_000n, feeUnits: 1n, tradeRef: ref(1), settledAt: now, discoveredAt: now });
  upsertMemberBaseWallet(MEMBER, FOREIGN, 2);
  expect(await told()).toEqual([[ref(1), start, now], [ref(2), start, null]]);
  vi.setSystemTime(now + 28 * DAY);
  expect(await told()).toEqual([]);
});

it("the note is the last one given before the payment was indexed, and shows only while the wallet is on", async () => {
  const note = (n: string | null | undefined) => call("POST", "/api/stablecoin/payments/note", payment(3, { note: n }));
  for (const n of ["invoice 12", "invoice 13"]) await note(n);
  settled(ref(3));
  await note("too late");
  const notes = async () => (await call("GET", "/api/stablecoin/settlements")).body.settlements.map((s: any) => s.note);
  expect(await notes()).toEqual(["invoice 13"]);
  ENV.bitcornWalletUrl = null;
  expect(await notes()).toEqual([undefined]);
  ENV.bitcornWalletUrl = "https://wallet.test";
  // Asked again after the page was loaded anew, it says nothing about the note; an emptied one goes.
  const kept = () => (db.prepare("SELECT note FROM stablecoin_payment WHERE trade_ref = ?").get(ref(4)) as { note: string | null }).note;
  await ask(4);
  await ask(4, "b", { note: undefined });
  expect(kept()).toBe("corn");
  await ask(4, "c", { note: "" });
  expect(kept()).toBeNull();
  // Anyone on the member's network can post a note. It takes no payment in doubt off the list.
  await call("POST", "/api/stablecoin/payments/note", payment(4));
  expect(await asked()).toEqual([[ref(4), "maybe"]]);
});

it("a saved name belongs to one address on one network, and none can be mistaken for another", async () => {
  const save = (address: string, name: unknown, place?: boolean) => call("POST", "/api/stablecoin/names", { address, name, place });
  const names = async () => (await call("GET", "/api/stablecoin/names")).body.names;
  expect((await save(SELLER.toUpperCase().replace("0X", "0x"), "Dave's Elevator")).body).toEqual({ address: SELLER, name: "Dave's Elevator", place: false });
  // Another address can't take it, however it is written; the same address can be renamed.
  for (const name of ["Dave's Elevator", "daves e1evator"]) expect(await save(FOREIGN, name)).toMatchObject({ status: 409, body: { error: "name_taken", address: SELLER } });
  for (const bad of ["", "D\u0430ve", "0x5e5e", "a".repeat(41), null, 7]) expect((await save(FOREIGN, bad)).status).toBe(400);
  expect((await save("0x5e", "Bob")).status).toBe(400);
  await save(FOREIGN, "My Coinbase account", true);
  await save(SELLER, "Dave");
  expect(await names()).toEqual([{ address: SELLER, name: "Dave", place: false }, { address: FOREIGN, name: "My Coinbase account", place: true }]);
  ENV.baseChainId = 8453;
  expect(await names()).toEqual([]);
  ENV.baseChainId = 84532;
  expect((await call("DELETE", `/api/stablecoin/names/${SELLER}`)).status).toBe(204);
  expect((await save(FOREIGN, "Dave", true)).status).toBe(200);
});

it("a wallet linked on another network counts as not linked, wherever its address could be used", async () => {
  setLinkedKind(MEMBER, "bitcorn");
  await ask(1);
  ENV.baseChainId = 8453;
  expect((await call("GET", "/api/stablecoin/wallet")).body).toMatchObject({ wallet_address: null, is_active: false, wallet_kind: null, test_network: false });
  expect((await call("POST", "/api/stablecoin/onramp-session", { asset: "USDC" })).body.error).toBe("no_wallet");
  expect((await ticket({ for: "linked_wallet" })).status).toBe(404);
  expect([listActiveBaseWallets(), await asked()]).toEqual([[], []]);
  // Linked while the BitCorn wallet was off, or before it: no network is known, and it stays linked as it always did.
  ENV.bitcornWalletUrl = null;
  setLinkedKind(MEMBER, "other");
  ENV.baseChainId = 84532;
  expect((await call("GET", "/api/stablecoin/wallet")).body.wallet_address).toBe(LINKED);
});

it("a link from the wallet's window never takes the place of a wallet its member wasn't asked about", async () => {
  const [mine, since] = [1n, 2n].map((k) => privateKeyToAccount(`0x${k.toString(16).padStart(64, "0")}`));
  const link = async (who: typeof mine, extra: object, before = async () => {}) => {
    const { message } = (await call("POST", "/api/stablecoin/wallet/challenge", { wallet_address: who.address.toLowerCase() })).body;
    await before();
    return call("POST", "/api/stablecoin/wallet", { message, signature: await who.signMessage({ message }), ...extra });
  };
  const linked = async () => (await call("GET", "/api/stablecoin/wallet")).body.wallet_address;
  db.prepare("DELETE FROM member_base_wallet").run();
  // The window opened when nothing was linked. MetaMask was linked before the member came back to it.
  const late = await link(mine, { kind: "bitcorn", replaces: null }, async () => { expect((await link(since, {})).status).toBe(200); });
  expect([late.status, late.body.error, await linked()]).toEqual([409, "linked_changed", since.address.toLowerCase()]);
  // Asked about that one, by its address, they say yes. Linking the same one again needs no question.
  for (const replaces of [since.address, null]) expect((await link(mine, { kind: "bitcorn", replaces })).status).toBe(200);
  expect(await linked()).toBe(mine.address.toLowerCase());
});
