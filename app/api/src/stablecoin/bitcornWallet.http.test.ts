// guards: money, trust, integrity
// Catches: the membership token reaching a page; a ticket for a wallet the caller
// picked; the BitCorn wallet showing up on a node where it is off, or on the
// treasury; one payment written over another; and a payment that may have left
// being taken off the list by anything but a certain answer.
//
// Through handleRequest, with the call to the wallet's server stubbed at
// workerFetch, the only way there.

import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";
import { afterAll, beforeEach, expect, it, vi } from "vitest";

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
const { upsertMemberBaseWallet, upsertSettlementEvent } = await import("../base/store");
const { linkedKind } = await import("./bitcornWallet");

const iAm = (pubkey: string) => db.prepare(
  `INSERT OR REPLACE INTO lnd_node_info (id, pubkey, network, node_role, updated_at) VALUES (1, ?, 'regtest', 'node', 0)`,
).run(pubkey);

afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
beforeEach(() => {
  iAm(MEMBER);
  ENV.bitcornWalletUrl = "https://wallet.test";
  for (const t of ["member_base_wallet", "stablecoin_payment", "base_settlement_event"]) db.prepare(`DELETE FROM ${t}`).run();
  upsertMemberBaseWallet(MEMBER, LINKED, 1);
  workerFetch.mockReset().mockImplementation(async () => Response.json({ ticket: TICKET, until: 1 }));
});

function call(method: string, url: string, body?: unknown): Promise<{ status: number; body: any }> {
  const req: any = new PassThrough();
  Object.assign(req, { method, url, headers: { "content-type": "application/json" }, socket: { remoteAddress: "127.0.0.1" } });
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
const ended = (trade_ref: string, state: string, tx_hash?: string) => call("POST", "/api/stablecoin/payments/ended", { trade_ref, state, tx_hash });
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
  const before = { wallet_address: LINKED, registered_at: 1, is_active: true };
  const off = async (address: object) => {
    expect((await ticket({ for: "new_wallet" })).status).toBe(404);
    expect((await call("GET", "/api/stablecoin/payments/asked")).status).toBe(404);
    expect((await call("POST", "/api/stablecoin/payments/note", payment(1))).status).toBe(404);
    expect((await ended(ref(1), "not_sent")).status).toBe(404);
    expect((await call("GET", "/api/stablecoin/wallet")).body).toEqual(address);
    expect(workerFetch).not.toHaveBeenCalled();
  };
  ENV.bitcornWalletUrl = null;
  await off(before);
  ENV.bitcornWalletUrl = "https://wallet.test";
  iAm(TREASURY);
  await off({ wallet_address: null, registered_at: null, is_active: false });
  // On, for a member.
  iAm(MEMBER);
  expect((await call("GET", "/api/stablecoin/wallet")).body).toEqual({ ...before, bitcorn_wallet_url: "https://wallet.test", wallet_kind: "other" });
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
  for (const n of [1, 2, 3, 4]) await ticket({ for: "payment", payment: payment(n) });
  await ended(ref(1), "not_sent");
  await ended(ref(2), "sent", ref(77));
  // What went is never called unsent. A "sent" with no transaction, or a word that isn't an answer, changes nothing.
  await ended(ref(2), "not_sent");
  expect([(await ended(ref(3), "sent")).status, (await ended(ref(3), "unsure")).status]).toEqual([400, 400]);
  expect(new Map(await asked() as [string, string][])).toEqual(new Map([[ref(2), "sent"], [ref(3), "maybe"], [ref(4), "maybe"]]));
  // Someone else's payment with the same reference settles nothing of ours; our own does, and carries the note.
  settled(ref(3), FOREIGN);
  expect((await asked()).length).toBe(3);
  db.prepare("DELETE FROM base_settlement_event").run();
  settled(ref(3));
  expect((await asked()).map(([r]) => r).sort()).toEqual([ref(2), ref(4)]);
  expect((await call("GET", "/api/stablecoin/settlements")).body.settlements.map((s: any) => s.note)).toEqual(["corn"]);
});
