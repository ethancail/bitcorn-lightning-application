// guards: protocol, money
// The Coinbase adapter (coinbaseProvider.ts), kraken-autobuy P1.
//
// P0's scheduler suites already pin most of the adapter's mapping through the
// scheduler: placeWithdraw's arguments (B21), the fill fields (B39), the 400
// rule (B23), the withdrawal's tx hash (B28) and the listAccounts call counts
// (B27, B42). This file covers what the scheduler cannot reach:
//   · reading balances (absent or unreadable reads 0; no BTC account is null);
//   · the per-operation classification, in particular a 400 counts as an
//     address refusal on a withdrawal only;
//   · every status word, known and unknown;
//   · withdraw and getWithdrawal before any getBalances fail with no network call;
//   · the BTC account is remembered per session, never shared between sessions.
//
// The mock boundary is the same as P0's: ./coinbaseClient and ./credentials.

import fs from "fs";
import path from "path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stubs = vi.hoisted(() => ({
  listAccounts: vi.fn(),
  placeMarketBuy: vi.fn(),
  pollOrder: vi.fn(),
  placeWithdraw: vi.fn(),
  pollWithdraw: vi.fn(),
  decrypt: vi.fn(),
}));

vi.mock("./coinbaseClient", () => ({
  findOrderByClientId: async () => ({ ok: true as const, orderId: null }),
  listAccounts: stubs.listAccounts,
  placeMarketBuy: stubs.placeMarketBuy,
  pollOrder: stubs.pollOrder,
  placeWithdraw: stubs.placeWithdraw,
  pollWithdraw: stubs.pollWithdraw,
}));
vi.mock("./credentials", () => ({ decrypt: stubs.decrypt }));

import * as cb from "./coinbaseProvider";
import type { ExchangeSession } from "./exchangeProvider";

const PEM = "-----BEGIN EC PRIVATE KEY-----\nstub\n-----END EC PRIVATE KEY-----\n";
const CREDS = { keyName: "stub-key", privateKeyPem: PEM };

const acct = (currency: string, value: string, uuid = `${currency.toLowerCase()}-uuid`) => ({
  uuid,
  name: currency,
  currency,
  available_balance: { value, currency },
});

let db: Database.Database;

function seedCredentials(): void {
  db.prepare(
    `INSERT INTO coinbase_credentials (id, key_name, encrypted_private_key, nonce, connected_at) VALUES (1, 'stub-key', ?, ?, 0)`,
  ).run(Buffer.from("ct"), Buffer.from("nonce"));
}

function open(): ExchangeSession {
  const r = cb.openSession(db);
  if (r.kind !== "ok") throw new Error(`expected an open session, got ${r.kind}`);
  return r.session;
}

beforeEach(() => {
  db = new Database(":memory:");
  db.exec(fs.readFileSync(path.join(__dirname, "../db/migrations", "034_coinbase_autobuy.sql"), "utf8"));
  seedCredentials();
  stubs.decrypt.mockReturnValue(PEM);
  stubs.listAccounts.mockResolvedValue({
    ok: true,
    status: 200,
    data: { accounts: [acct("USD", "12.50"), acct("BTC", "0.001")] },
  });
});

afterEach(() => {
  vi.resetAllMocks();
  db.close();
});

describe("E · openSession", () => {
  it("E1 no stored row -> absent, and nothing decrypted", () => {
    db.prepare(`DELETE FROM coinbase_credentials`).run();
    expect(cb.openSession(db)).toEqual({ kind: "absent" });
    expect(stubs.decrypt).not.toHaveBeenCalled();
  });

  it("E2 decrypt throws -> corrupted (the adapter writes nothing; the scheduler records the pause)", () => {
    stubs.decrypt.mockImplementation(() => {
      throw new Error("credentials_corrupted");
    });
    expect(cb.openSession(db)).toEqual({ kind: "corrupted" });
  });

  it("E3 a stored row -> a session over the decrypted credentials, and no network call", async () => {
    const s = open();
    expect(stubs.decrypt).toHaveBeenCalledWith({ ciphertext: Buffer.from("ct"), nonce: Buffer.from("nonce") });
    expect(stubs.listAccounts).not.toHaveBeenCalled();
    stubs.placeMarketBuy.mockResolvedValue({ ok: true, order_id: "ord-1" });
    expect(await cb.buy(s, 10, "USD", "bcab-1", () => true)).toEqual({ ok: true, orderId: "ord-1" });
    expect(stubs.placeMarketBuy.mock.calls[0][0]).toEqual(CREDS);
  });
});

describe("E · getBalances", () => {
  it("E4 USD and BTC read; an absent USDC reads 0", async () => {
    const r = await cb.getBalances(open());
    expect(r).toEqual({ ok: true, balances: { usd: 12.5, usdc: 0, btc: 0.001 } });
  });

  it("E5 an unreadable balance reads 0; no BTC account reads null", async () => {
    stubs.listAccounts.mockResolvedValue({
      ok: true,
      status: 200,
      data: { accounts: [acct("USD", "not-a-number"), acct("USDC", "7")] },
    });
    const r = await cb.getBalances(open());
    expect(r).toEqual({ ok: true, balances: { usd: 0, usdc: 7, btc: null } });
  });
});

describe("E · classification, per operation", () => {
  const cases: Array<[status: number, cls: string]> = [
    [401, "auth"],
    [403, "auth"],
    [429, "rate_limit"],
    [500, "rate_limit"],
    [503, "rate_limit"],
    [400, "other"],
    [404, "other"],
    [0, "other"],
  ];
  for (const [status, cls] of cases) {
    it(`E6 status ${status} -> ${cls} on getBalances, buy and getOrder, with httpStatus and detail passed through`, async () => {
      const failure = { ok: false, status, error: `e-${status}`, unclear: false };
      stubs.listAccounts.mockResolvedValue(failure);
      stubs.placeMarketBuy.mockResolvedValue(failure);
      stubs.pollOrder.mockResolvedValue(failure);
      const s = open();
      const expected = { ok: false, errorClass: cls, httpStatus: status, detail: `e-${status}` };
      expect(await cb.getBalances(s)).toEqual(expected);
      expect(await cb.buy(s, 10, "USD", "bcab-1", () => true)).toEqual(expected);
      expect(await cb.getOrder(s, "ord-1")).toEqual(expected);
    });
  }

  it("E7 a 400 on a WITHDRAWAL is withdraw_address_rejected; a 401 there is still auth", async () => {
    const s = open();
    await cb.getBalances(s);
    stubs.placeWithdraw.mockResolvedValueOnce({ ok: false, status: 400, error: "not whitelisted" });
    expect(await cb.withdraw(s, "bc1qdest", 0.001, "11111111-2222-4333-8444-555555555555")).toEqual({
      ok: false, errorClass: "withdraw_address_rejected", httpStatus: 400, detail: "not whitelisted",
    });
    stubs.placeWithdraw.mockResolvedValueOnce({ ok: false, status: 401, error: "nope" });
    expect(await cb.withdraw(s, "bc1qdest", 0.001, "11111111-2222-4333-8444-555555555555")).toMatchObject({ errorClass: "auth", httpStatus: 401 });
  });

  // catches: a two-factor or identity refusal taken for the allow list, and an unknown one not taken seriously
  it("E7b an id Coinbase documents as something else isn't an address refusal; any other 400 still counts as one", async () => {
    const s = open();
    await cb.getBalances(s);
    const refused = async (error: string) => {
      stubs.placeWithdraw.mockResolvedValueOnce({ ok: false, status: 400, error });
      return cb.withdraw(s, "bc1qdest", 0.001, "idem");
    };
    const body = (id: string) => JSON.stringify({ errors: [{ id, message: "m" }] });
    for (const id of ["two_factor_required", "param_required", "personal_details_required", "identity_verification_required", "jumio_verification_required", "jumio_face_match_verification_required", "unverified_email"]) {
      expect(await refused(body(id))).toMatchObject({ errorClass: "other", refusal: id });
    }
    for (const error of [body("validation_error"), body("invalid_request"), body("something_new"), "[]", "null", "not json"]) {
      const r = await refused(error);
      expect(r).toMatchObject({ errorClass: "withdraw_address_rejected" });
      expect(r).not.toHaveProperty("refusal");
    }
  });

  it("E8 a 400 on a withdrawal POLL is other, not an address refusal", async () => {
    const s = open();
    await cb.getBalances(s);
    stubs.pollWithdraw.mockResolvedValue({ ok: false, status: 400, error: "bad" });
    expect(await cb.getWithdrawal(s, "tx-1")).toMatchObject({ errorClass: "other", httpStatus: 400 });
  });
});

describe("E · status words", () => {
  const orderStates: Array<[raw: string, state: string]> = [
    ["FILLED", "filled"],
    ["CANCELLED", "cancelled"],
    ["EXPIRED", "expired"],
    ["FAILED", "failed"],
    ["OPEN", "pending"],
    ["PENDING", "pending"],
    ["SOMETHING_NEW", "pending"],
  ];
  for (const [raw, state] of orderStates) {
    it(`E9 order ${raw} -> ${state}, rawStatus kept`, async () => {
      stubs.pollOrder.mockResolvedValue({
        ok: true,
        order: { order_id: "ord-1", status: raw, filled_size: state === "filled" ? "0.002" : "0", filled_value: state === "filled" ? "150" : "0", filled_at: "2026-09-17T12:00:00Z" },
      });
      const r = await cb.getOrder(open(), "ord-1");
      expect(r).toEqual({
        ok: true,
        order: { state, rawStatus: raw, filledBtc: state === "filled" ? 0.002 : 0, filledUsd: state === "filled" ? 150 : 0, filledAt: Date.parse("2026-09-17T12:00:00Z") / 1000 },
      });
    });
  }

  it("E9b filled in part, then cancelled: a fill of that part, as on Kraken, so its bitcoin is withdrawn and counted", async () => {
    stubs.pollOrder.mockResolvedValue({ ok: true, order: { order_id: "ord-1", status: "CANCELLED", filled_size: "0.0012", filled_value: "60" } });
    expect(await cb.getOrder(open(), "ord-1")).toMatchObject({ ok: true, order: { state: "filled", filledBtc: 0.0012, filledUsd: 60 } });
  });

  // catches: the limits counting less than left the account; a fill lost because its fee can't be read
  it.each([["0.60", 50], [undefined, 49.4], ["", 49.4], ["x", 49.4]])("E9c what a buy cost includes the fee Coinbase took (total_fees %s)", async (total_fees, cost) => {
    stubs.pollOrder.mockResolvedValue({ ok: true, order: { order_id: "ord-1", status: "FILLED", filled_size: "0.001", filled_value: "49.40", total_fees } });
    const r = await cb.getOrder(open(), "ord-1");
    if (!r.ok) throw new Error("expected ok");
    expect(r.order.filledUsd).toBeCloseTo(cost as number, 9);
  });

  it("E10 no fill time -> filledAt null; unparseable figures -> NaN, left for the scheduler", async () => {
    stubs.pollOrder.mockResolvedValue({
      ok: true,
      order: { order_id: "ord-1", status: "FILLED", filled_size: "x", filled_value: "y" },
    });
    const r = await cb.getOrder(open(), "ord-1");
    if (!r.ok) throw new Error("expected ok");
    expect(r.order.filledAt).toBeNull();
    expect(r.order.filledBtc).toBeNaN();
    expect(r.order.filledUsd).toBeNaN();
  });

  const withdrawalStates: Array<[raw: string, state: string]> = [
    ["completed", "completed"],
    ["failed", "failed"],
    ["cancelled", "cancelled"],
    ["pending", "pending"],
    ["on_hold", "pending"],
  ];
  for (const [raw, state] of withdrawalStates) {
    it(`E11 withdrawal ${raw} -> ${state}`, async () => {
      const s = open();
      await cb.getBalances(s);
      stubs.pollWithdraw.mockResolvedValue({ ok: true, withdraw: { transaction_id: "tx-1", status: raw, network_tx_hash: "h" } });
      expect(await cb.getWithdrawal(s, "tx-1")).toEqual({ ok: true, withdrawal: { state, txHash: "h" } });
    });
  }

  it("E12 a completed withdrawal with no network hash -> txHash null", async () => {
    const s = open();
    await cb.getBalances(s);
    stubs.pollWithdraw.mockResolvedValue({ ok: true, withdraw: { transaction_id: "tx-1", status: "completed" } });
    expect(await cb.getWithdrawal(s, "tx-1")).toEqual({ ok: true, withdrawal: { state: "completed", txHash: null } });
  });
});

describe("E · the BTC account, per session", () => {
  it("E13 withdraw and getWithdrawal before any getBalances fail, and make no network call", async () => {
    const s = open();
    const unknown = { ok: false, errorClass: "other", httpStatus: 0, detail: "btc_account_unknown" };
    expect(await cb.withdraw(s, "bc1qdest", 0.001, "11111111-2222-4333-8444-555555555555")).toEqual(unknown);
    expect(await cb.getWithdrawal(s, "tx-1")).toEqual(unknown);
    expect(stubs.listAccounts).not.toHaveBeenCalled();
    expect(stubs.placeWithdraw).not.toHaveBeenCalled();
    expect(stubs.pollWithdraw).not.toHaveBeenCalled();
  });

  it("E14 after getBalances, withdraw and getWithdrawal use that session's BTC UUID with no further listAccounts", async () => {
    const s = open();
    await cb.getBalances(s);
    stubs.placeWithdraw.mockResolvedValue({ ok: true, transaction_id: "tx-1" });
    stubs.pollWithdraw.mockResolvedValue({ ok: true, withdraw: { transaction_id: "tx-1", status: "pending" } });
    expect(await cb.withdraw(s, "bc1qdest", 0.001, "idem-1")).toEqual({ ok: true, withdrawalId: "tx-1" });
    await cb.getWithdrawal(s, "tx-1");
    expect(stubs.listAccounts).toHaveBeenCalledTimes(1);
    expect(stubs.placeWithdraw).toHaveBeenCalledWith(CREDS, "btc-uuid", "bc1qdest", 0.001, "idem-1");
    expect(stubs.pollWithdraw).toHaveBeenCalledWith(CREDS, "btc-uuid", "tx-1");
  });

  it("E14b a vault listed first is never the account; a withdrawal an older version asked of it is still found there", async () => {
    const acct = (uuid: string, type: string) => ({ uuid, name: uuid, currency: "BTC", type, available_balance: { value: "1", currency: "BTC" } });
    stubs.listAccounts.mockResolvedValue({ ok: true, status: 200, data: { accounts: [acct("vault", "ACCOUNT_TYPE_VAULT"), acct("main", "ACCOUNT_TYPE_CRYPTO")] } });
    stubs.placeWithdraw.mockResolvedValue({ ok: true, transaction_id: "tx-1" });
    stubs.pollWithdraw.mockImplementation(async (_c: unknown, id: string) =>
      id === "vault" ? { ok: true, withdraw: { transaction_id: "tx-0", status: "canceled" } } : { ok: false, status: 404, error: "not_found" });
    const s = open();
    await cb.getBalances(s);
    await cb.withdraw(s, "bc1qdest", 0.001, "idem-1");
    expect(stubs.placeWithdraw.mock.calls[0][1]).toBe("main");
    expect(await cb.getWithdrawal(s, "tx-0")).toMatchObject({ ok: true, withdrawal: { state: "cancelled" } });
  });

  it("E15 a second session learns nothing from the first", async () => {
    await cb.getBalances(open());
    const second = open();
    expect(await cb.withdraw(second, "bc1qdest", 0.001, "11111111-2222-4333-8444-555555555555")).toMatchObject({ detail: "btc_account_unknown" });
  });

  it("E16 a getBalances with no BTC account leaves withdraw failing as unknown", async () => {
    stubs.listAccounts.mockResolvedValue({ ok: true, status: 200, data: { accounts: [acct("USD", "1")] } });
    const s = open();
    await cb.getBalances(s);
    expect(await cb.withdraw(s, "bc1qdest", 0.001, "11111111-2222-4333-8444-555555555555")).toMatchObject({ detail: "btc_account_unknown" });
    expect(stubs.placeWithdraw).not.toHaveBeenCalled();
  });
});

describe("E · a withdrawal whose answer was unclear", () => {
  it("E17 is reported unknown, never as refused, so the scheduler never sends it again", async () => {
    const s = open();
    await cb.getBalances(s);
    stubs.placeWithdraw.mockResolvedValueOnce({ ok: false, status: 200, error: "no_transaction_id_in_response", unclear: true });
    expect(await cb.withdraw(s, "bc1qdest", 0.001, "11111111-2222-4333-8444-555555555555")).toMatchObject({ ok: false, delivery: "unknown" });
  });
});
