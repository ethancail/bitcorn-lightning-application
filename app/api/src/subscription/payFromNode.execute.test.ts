// guards: money, trust
// executePayFromNode against a real (temp-file) database, with LND and the
// treasury status mocked. Covers the pay-from-node guards (specs/2026-11-05-
// pay-from-node-spec.md §2–§4, with the 2026-11-05 rulings): the echo, the
// settlement marker, the price ceiling, and what a refusal leaves behind.
//
// Each control's mutation and red line is recorded in the PR report; the
// assertions that guard a property are "no send" (the LND send spy) or the
// refusal's code, never a setup error.

import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LndFilesMissingError } from "../lightning/lndPaths";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-pfn-exec-"));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
process.env.DB_DIR = path.join(TMP, "db");
process.env.SECRETS_DIR = path.join(TMP, "secrets");

const h = vi.hoisted(() => ({
  status: null as unknown,
  statusOk: true,
  balance: 1_000_000,
  unconfirmed: 0,
  reserve: 0,
  feeThrows: null as unknown,
  balanceThrows: null as unknown,
  sendThrows: null as unknown,
  rate: 2,
  /** The wallet's coins; null: one p2wpkh coin of `balance`, one unconfirmed of `unconfirmed`. */
  coins: null as Coin[] | null,
  nextTxid: 1,
}));
type Coin = { tokens: number; confirmation_count: number; address_format: string };
const coin = (tokens: number, address_format = "p2wpkh", confirmation_count = 1): Coin =>
  ({ tokens, address_format, confirmation_count });
const coins = (): Coin[] =>
  h.coins ?? [coin(h.balance), ...(h.unconfirmed ? [coin(h.unconfirmed, "p2wpkh", 0)] : [])];
const sum = (cs: Coin[]) => cs.reduce((n, c) => n + c.tokens, 0);

/** LND's own choice of coins and its two refusals, sized as btcwallet does
 *  (txsizes.EstimateVirtualSize: p2wpkh payment, p2tr change). */
function askLnd(tokens: number): void {
  const picked: Coin[] = [];
  const left = coins().filter((c) => c.confirmation_count > 0).sort((a, b) => b.tokens - a.tokens);
  let fee = 0;
  while (picked.length === 0 || sum(picked) < tokens + fee) {
    const next = left.shift();
    if (!next) throw [503, "InsufficientBalanceToSendToChainAddress"];
    picked.push(next);
    const witness = 3 + picked.reduce((n, c) => n + (c.address_format === "p2tr" ? 67 : 109), 0);
    fee = h.rate * (8 + 2 + 41 * picked.length + 31 + 43 + Math.floor((witness + 3) / 4));
  }
  if (sum(coins()) - tokens - fee < h.reserve) throw [500, "UnexpectedSendCoinsError", { err: { code: 2, details: RESERVE } }];
}
// LND's whole text (lnwallet ErrReservedValueInvalidated), as ln-service passes it on.
const RESERVE =
  "reserved wallet balance invalidated: transaction would leave insufficient funds for " +
  "fee bumping anchor channel closings (see debug log for details)";

vi.mock("./memberStatusClient", () => ({
  fetchLocalSubscriptionStatus: async () =>
    h.statusOk
      ? { ok: true, status: h.status }
      : { ok: false, code: "treasury_unreachable", detail: "treasury down" },
}));

// The cap is not under test here (treasury-price-trust's controls test it);
// its shipped value is owed, so inject one that bounds nothing these tests
// send. Not a proposal for SUBSCRIPTION_PRICE_CAP_SATS.
vi.mock("./priceCap", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./priceCap")>()),
  SUBSCRIPTION_PRICE_CAP_SATS: Number.MAX_SAFE_INTEGER,
}));

vi.mock("../lightning/lnd", () => ({
  getLndChainFeeRate: vi.fn(async () => {
    if (h.feeThrows) throw h.feeThrows;
    return { tokens_per_vbyte: h.rate };
  }),
  getLndWalletFunds: vi.fn(async () => {
    if (h.balanceThrows) throw h.balanceThrows;
    const all = coins();
    return { confirmed_sats: sum(all.filter((c) => c.confirmation_count > 0)), total_sats: sum(all), reserve_sats: h.reserve };
  }),
  getLndUtxos: vi.fn(async () => ({ utxos: coins() })),
  sendLndToChainAddress: vi.fn(async () => {
    if (h.sendThrows) throw h.sendThrows;
    askLnd(PRICE);
    return { id: `tx${h.nextTxid++}` };
  }),
}));

const PUB = "02member";
const ADDR = "bcrt1qdeposit";
const PRICE = 50_000;

function applicable(over: Record<string, unknown> = {}) {
  return {
    applicable: true,
    current_tier: "worker_lapsed",
    price_sats: PRICE,
    deposit_address: ADDR,
    paid_through: 1_000_000,
    last_payment_txid: null,
    ...over,
  };
}

let db: Database.Database;
let execute: typeof import("./payFromNode").executePayFromNode;
let errorHttpStatus: typeof import("./payFromNode").errorHttpStatus;
let lnd: typeof import("../lightning/lnd");
let markers: typeof import("./sendMarker");
let profile: typeof import("../profile/profileStore");
let ENV: typeof import("../config/env").ENV;

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const { runMigrations } = await import("../db/migrate");
  runMigrations();
  ({ db } = await import("../db"));
  ({ executePayFromNode: execute, errorHttpStatus } = await import("./payFromNode"));
  lnd = await import("../lightning/lnd");
  markers = await import("./sendMarker");
  profile = await import("../profile/profileStore");
  ({ ENV } = await import("../config/env"));
});

beforeEach(() => {
  db.prepare("DELETE FROM subscription_send_marker").run();
  db.prepare("DELETE FROM member_profile").run();
  db.prepare("DELETE FROM subscription_deposit_address_pin").run();
  h.status = applicable();
  h.statusOk = true;
  h.balance = 1_000_000;
  h.unconfirmed = 0;
  h.reserve = 0;
  h.feeThrows = null;
  h.balanceThrows = null;
  h.sendThrows = null;
  h.rate = 2;
  h.coins = null;
  h.nextTxid = 1;
  vi.mocked(lnd.sendLndToChainAddress).mockClear();
  // Default: the member has acknowledged the current price.
  setAcknowledged(PRICE);
});

function setAcknowledged(price: number | null): void {
  db.prepare("DELETE FROM member_profile").run();
  if (price != null) profile.acknowledgePrice(PUB, price, 1);
}
function acknowledged(): number | null {
  return profile.getMemberProfile(PUB)?.last_acknowledged_price ?? null;
}
function active() {
  return markers.listActiveMarkers(db, PUB);
}
function manual(o: {
  amount_sats?: number;
  deposit_address?: string;
  repeatAcknowledged?: boolean;
  priceAcknowledged?: boolean;
} = {}) {
  return execute({
    origin: "manual",
    memberPubkey: PUB,
    expected: { amount_sats: o.amount_sats ?? PRICE, deposit_address: o.deposit_address ?? ADDR },
    repeatAcknowledged: o.repeatAcknowledged ?? false,
    priceAcknowledged: o.priceAcknowledged ?? false,
  });
}
function auto() {
  return execute({ origin: "auto", memberPubkey: PUB });
}
function nowSec() {
  return Math.floor(Date.now() / 1000);
}
function insertMarker(ageSec: number, txid: string | null = null): number {
  const id = markers.writeMarker(db, {
    member_pubkey: PUB,
    origin: "manual",
    amount_sats: PRICE,
    deposit_address: ADDR,
    paid_through_at_write: 1_000_000,
    last_payment_txid_at_write: null,
    created_at: nowSec() - ageSec,
  });
  if (txid) markers.setMarkerTxid(db, id, txid);
  return id;
}

describe("permitting control: an ordinary manual send", () => {
  it("sends the SERVER-derived amount to the SERVER-derived address and writes one marker with the txid", async () => {
    const r = await manual();
    expect(r).toMatchObject({ ok: true, txid: "tx1" });
    expect(lnd.sendLndToChainAddress).toHaveBeenCalledWith(ADDR, PRICE, 6);
    expect(active()).toHaveLength(1);
    expect(active()[0]).toMatchObject({ origin: "manual", amount_sats: PRICE, txid: "tx1" });
  });
});

describe("C1 — the echo (D1): a mismatch refuses before anything else happens", () => {
  it("amount alone moved → 409 pay_target_changed, no send, no marker", async () => {
    const r = await manual({ amount_sats: PRICE - 1 });
    expect(r).toMatchObject({ ok: false, code: "pay_target_changed" });
    expect(r.ok === false && r.detail).toContain("amount_sats");
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
    expect(active()).toHaveLength(0);
  });

  it("address alone moved → 409 pay_target_changed, no send, no marker", async () => {
    const r = await manual({ deposit_address: "bcrt1qsomeoneelse" });
    expect(r).toMatchObject({ ok: false, code: "pay_target_changed" });
    expect(r.ok === false && r.detail).toContain("deposit_address");
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
    expect(active()).toHaveLength(0);
  });

  it("ruling D: the echo is checked BEFORE the marker — a moved target with an active marker is pay_target_changed, not repeat_unacknowledged", async () => {
    insertMarker(60, "tx0");
    const r = await manual({ amount_sats: PRICE + 1 });
    expect(r).toMatchObject({ ok: false, code: "pay_target_changed" });
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
  });
});

describe("C2 — a manual repeat needs the deliberate acknowledgement (D2)", () => {
  it("second send without repeat_acknowledged → 409 repeat_unacknowledged naming the earlier payment; one send only", async () => {
    expect(await manual()).toMatchObject({ ok: true });
    const r = await manual();
    expect(r).toMatchObject({
      ok: false,
      code: "repeat_unacknowledged",
      marker: { amount_sats: PRICE, txid: "tx1" },
    });
    expect(lnd.sendLndToChainAddress).toHaveBeenCalledTimes(1);
  });

  it("permitting control: with repeat_acknowledged the second send goes, and writes its own marker", async () => {
    expect(await manual()).toMatchObject({ ok: true });
    expect(await manual({ repeatAcknowledged: true })).toMatchObject({ ok: true, txid: "tx2" });
    expect(lnd.sendLndToChainAddress).toHaveBeenCalledTimes(2);
    expect(active()).toHaveLength(2);
  });
});

describe("C3 — auto-pay with an active marker defers (D2)", () => {
  it("→ settlement_pending, no send", async () => {
    insertMarker(60, "tx0");
    const r = await auto();
    expect(r).toMatchObject({ ok: false, code: "settlement_pending" });
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
  });
});

describe("C5 — the marker is committed before the send is called", () => {
  it("a failure at the send call leaves an active marker that a fresh connection to the same file reads, and the next auto tick holds", async () => {
    h.sendThrows = new Error("the process died mid-send");
    const r = await manual();
    expect(r.ok).toBe(false);
    const reopened = new Database(path.join(process.env.DB_DIR!, "bitcorn.sqlite"), { readonly: true });
    const n = (reopened
      .prepare("SELECT COUNT(*) AS n FROM subscription_send_marker WHERE member_pubkey = ? AND cleared_at IS NULL")
      .get(PUB) as { n: number }).n;
    reopened.close();
    expect(n).toBe(1);
    h.sendThrows = null;
    vi.mocked(lnd.sendLndToChainAddress).mockClear();
    expect(await auto()).toMatchObject({ ok: false, code: "settlement_pending" });
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
  });
});

describe("C6 — the manual price ceiling (D3, ruling 1)", () => {
  it("C6a: price above the acknowledged one, no price_acknowledged → 409 price_above_acknowledged with both prices; no send; nothing recorded", async () => {
    setAcknowledged(40_000);
    const r = await manual();
    expect(r).toMatchObject({
      ok: false,
      code: "price_above_acknowledged",
      price_sats: PRICE,
      acknowledged_price_sats: 40_000,
    });
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
    expect(acknowledged()).toBe(40_000);
  });

  it("C6b permitting: with price_acknowledged it sends and records the new price", async () => {
    setAcknowledged(40_000);
    expect(await manual({ priceAcknowledged: true })).toMatchObject({ ok: true });
    expect(lnd.sendLndToChainAddress).toHaveBeenCalledTimes(1);
    expect(acknowledged()).toBe(PRICE);
  });

  it("ruling 6: at or below the ceiling the flag is ignored — the ceiling is never lowered", async () => {
    setAcknowledged(60_000);
    expect(await manual({ priceAcknowledged: true })).toMatchObject({ ok: true });
    expect(acknowledged()).toBe(60_000);
  });

  it("ruling 5: a flagged send refused before broadcast records nothing", async () => {
    setAcknowledged(40_000);
    h.balance = 0;
    const r = await manual({ priceAcknowledged: true });
    expect(r).toMatchObject({ ok: false, code: "insufficient_funds" });
    expect(acknowledged()).toBe(40_000);
    expect(active()).toHaveLength(0);
  });

  it("ruling A: a price recorded with a marker stays when a send-call error keeps that marker", async () => {
    setAcknowledged(40_000);
    h.sendThrows = new Error("connection reset by peer mid-call");
    const r = await manual({ priceAcknowledged: true });
    expect(r.ok).toBe(false);
    expect(active()).toHaveLength(1);
    expect(acknowledged()).toBe(PRICE);
  });

  it("§6 Q2: a confirmed manual send with NO acknowledged price sends, and records the echoed price", async () => {
    setAcknowledged(null);
    expect(await manual()).toMatchObject({ ok: true });
    expect(acknowledged()).toBe(PRICE);
  });
});

describe("C7, C8 — the auto-pay price ceiling (D3)", () => {
  it("C7: auto, price above the acknowledged one → price_above_acknowledged, no send", async () => {
    setAcknowledged(40_000);
    const r = await auto();
    expect(r).toMatchObject({ ok: false, code: "price_above_acknowledged", acknowledged_price_sats: 40_000 });
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
  });

  it("C8: auto, NO acknowledged price → price_unacknowledged, no send", async () => {
    setAcknowledged(null);
    const r = await auto();
    expect(r).toMatchObject({ ok: false, code: "price_unacknowledged", acknowledged_price_sats: null });
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
  });

  it("permitting control: auto at the acknowledged price sends", async () => {
    expect(await auto()).toMatchObject({ ok: true });
  });
});

describe("C9 — the hold time (ruling 2: 48 hours, an env setting)", () => {
  it("defaults to 172800000 ms", () => {
    expect(ENV.autoPaySettlementAlertMs).toBe(172_800_000);
  });

  it("an active marker 49 hours old → settlement_overdue naming it; 47 hours old → settlement_pending", async () => {
    const old = insertMarker(49 * 3600);
    expect(await auto()).toMatchObject({ ok: false, code: "settlement_overdue", marker: { id: old } });
    db.prepare("DELETE FROM subscription_send_marker").run();
    insertMarker(47 * 3600);
    expect(await auto()).toMatchObject({ ok: false, code: "settlement_pending" });
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
  });
});

describe("C13 — a refusal before the send leaves no marker; an unclear send keeps it", () => {
  // One case per refusal, each asserting no marker directly: a marker left by
  // one refusal must not be able to show up as a different refusal later.
  it("status unavailable → no active marker", async () => {
    h.statusOk = false;
    expect(await manual()).toMatchObject({ code: "status_unavailable" });
    expect(active()).toHaveLength(0);
  });
  it("fee estimate failed → no active marker", async () => {
    h.feeThrows = new Error("unable to estimate fee");
    expect(await manual()).toMatchObject({ code: "fee_estimate_failed" });
    expect(active()).toHaveLength(0);
  });
  it("balance read failed → no active marker", async () => {
    h.balanceThrows = new Error("wallet locked");
    expect(await manual()).toMatchObject({ code: "send_failed" });
    expect(active()).toHaveLength(0);
  });
  it("balance below price + fee → no active marker, and the send is never called", async () => {
    h.balance = 0;
    expect(await manual()).toMatchObject({ code: "insufficient_funds" });
    expect(active()).toHaveLength(0);
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
  });

  const lndAnswer = (code: number, details: string) => [500, "UnexpectedSendCoinsError", { err: { code, details } }];

  it.each([
    ["LND has no coins to pay with", [503, "InsufficientBalanceToSendToChainAddress"], "refused_by_lnd"],
    ["LND would go under its reserve", lndAnswer(2, RESERVE), "refused_by_lnd"],
    ["LND's files are missing, so no call was made", new LndFilesMissingError(), "not_called"],
  ])("proof that nothing was sent releases the marker, and auto-pay may try again: %s", async (_name, thrown, reason) => {
    h.sendThrows = thrown;
    const r = await auto();
    expect(r.ok).toBe(false);
    expect(r).not.toHaveProperty("may_have_been_sent");
    expect(db.prepare("SELECT cleared_reason, txid FROM subscription_send_marker").all()).toEqual([
      { cleared_reason: reason, txid: null },
    ]);
    h.sendThrows = null;
    expect(await auto()).toMatchObject({ ok: true });
  });

  it.each([
    ["LND's words without LND's answer", new Error("insufficient funds available to construct transaction")],
    ["LND's reserve words from a lost connection", lndAnswer(14, RESERVE)],
    ["the reserve words with more behind them", lndAnswer(2, `${RESERVE}: rpc error`)],
    ["a broadcast that failed for want of a fee", lndAnswer(2, "insufficient fee, rejecting replacement")],
    ["a dropped connection", lndAnswer(14, "Connection dropped")],
    ["a connection never made, as far as we can tell", lndAnswer(14, "No connection established")],
    ["an answer without a txid", [500, "ExpectedTransactionIdForSendCoinsTransaction"]],
    ["an unknown error", new Error("rpc error: something unexpected")],
  ])("anything less keeps the marker, and the next auto try sends nothing: %s", async (_name, thrown) => {
    h.sendThrows = thrown;
    expect(await auto()).toMatchObject({ ok: false, may_have_been_sent: true });
    expect(active()).toHaveLength(1);
    h.sendThrows = null;
    vi.mocked(lnd.sendLndToChainAddress).mockClear();
    expect(await auto()).toMatchObject({ code: "settlement_pending" });
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
  });
});

describe("the wallet must cover the price, the fee and what LND keeps back", () => {
  const FEE = 306; // 2 sat/vB × 153 vB, one p2wpkh coin

  it("one sat short of all three refuses before any marker; the exact sum sends", async () => {
    h.reserve = 20_000;
    h.balance = PRICE + FEE + 20_000 - 1;
    expect(await auto()).toMatchObject({ code: "insufficient_funds", reserve_sats: 20_000 });
    expect(active()).toHaveLength(0);
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
    h.balance += 1;
    expect(await auto()).toMatchObject({ ok: true });
  });

  it("unconfirmed bitcoin counts toward the reserve, as LND counts it, but can't pay", async () => {
    h.reserve = 20_000;
    h.balance = PRICE + FEE;
    h.unconfirmed = 20_000;
    expect(await auto()).toMatchObject({ ok: true });
    db.prepare("DELETE FROM subscription_send_marker").run();
    h.balance -= 1;
    h.unconfirmed += 200;
    expect(await auto()).toMatchObject({ code: "insufficient_funds", shortfall_sats: 0 });
  });

  // The gate of 2026-12-28: a member added exactly what the notice named, twice, and LND refused.
  it.each([
    ["one coin, 4 sat/vB", 4, [coin(52_636)]],
    ["one coin, 25 sat/vB", 25, [coin(52_636)]],
    ["the change of an earlier payment beside it", 25, [coin(30_000, "p2tr"), coin(22_000)]],
    ["many small coins", 25, Array.from({ length: 9 }, () => coin(6_000))],
  ])("adding exactly the amount named pays, whatever kind of coin arrives: %s", async (_name, rate, held) => {
    h.reserve = 20_000;
    h.rate = rate;
    for (const kind of ["p2wpkh", "p2tr"]) {
      db.prepare("DELETE FROM subscription_send_marker").run();
      h.coins = held;
      const r = await auto();
      expect(r).toMatchObject({ code: "insufficient_funds" });
      const f = r as { shortfall_sats: number; estimated_fee_sats: number };
      expect(f.shortfall_sats).toBe(PRICE + f.estimated_fee_sats + 20_000 - sum(held));
      h.coins = [...held, coin(f.shortfall_sats, kind)];
      expect(await auto()).toMatchObject({ ok: true });
    }
  });

  it("LND refuses although our check passed: an amount is still named, and it is LND's refusal", async () => {
    h.reserve = 20_000;
    h.balance = PRICE + FEE + 20_000;
    h.sendThrows = [500, "UnexpectedSendCoinsError", { err: { code: 2, details: RESERVE } }];
    const r = await auto();
    expect(r).toMatchObject({ code: "insufficient_funds", refused_by_lnd: true });
    expect((r as { shortfall_sats: number }).shortfall_sats).toBeGreaterThan(0);
  });
});

describe("C18 — a status without a numeric paid_through is refused before any marker (ruled 2026-11-09)", () => {
  // One assertion over three facts, so the control's red line shows them all:
  // the refusal's code, whether the send was called, and whether a marker is
  // still active after a LATER payment is credited (paid_through moves, and
  // last_payment_txid names that later payment, not this one). A marker
  // written with paid_through_at_write NULL survives that credit: the
  // paid_through clause needs a non-NULL value, and the txid clause needs
  // this payment's own txid.
  async function attemptThenLaterCredit(send: () => ReturnType<typeof execute>) {
    const r = await send();
    const sends = vi.mocked(lnd.sendLndToChainAddress).mock.calls.length;
    markers.clearMarkersOnCredit(db, PUB, { paid_through: 9_000_000, last_payment_txid: "txlater" }, nowSec());
    return { code: r.ok ? "sent" : r.code, sends, activeAfterLaterCredit: active().length };
  }
  const REFUSED = { code: "status_incomplete", sends: 0, activeAfterLaterCredit: 0 };

  it("manual, paid_through missing → status_incomplete, no send, no marker", async () => {
    const { paid_through: _omit, ...rest } = applicable();
    h.status = rest;
    expect(await attemptThenLaterCredit(() => manual())).toEqual(REFUSED);
  });

  it("manual, paid_through null → status_incomplete, no send, no marker", async () => {
    h.status = applicable({ paid_through: null });
    expect(await attemptThenLaterCredit(() => manual())).toEqual(REFUSED);
  });

  it("manual, paid_through not a number → status_incomplete, no send, no marker", async () => {
    h.status = applicable({ paid_through: "1000000" });
    expect(await attemptThenLaterCredit(() => manual())).toEqual(REFUSED);
  });

  it("auto, paid_through null → status_incomplete, no send, no marker", async () => {
    h.status = applicable({ paid_through: null });
    expect(await attemptThenLaterCredit(() => auto())).toEqual(REFUSED);
  });

  it("the refusal maps to HTTP 503 and carries the price for context", async () => {
    h.status = applicable({ paid_through: null });
    const r = await manual();
    expect(r).toMatchObject({ ok: false, code: "status_incomplete", price_sats: PRICE });
    expect(errorHttpStatus("status_incomplete")).toBe(503);
  });

  it("permitting control: the same send with a numeric paid_through goes, and its marker clears on the later credit", async () => {
    expect(await attemptThenLaterCredit(() => manual())).toEqual({
      code: "sent",
      sends: 1,
      activeAfterLaterCredit: 0,
    });
  });
});

describe("clearing on credit (§6 Q1(a)) — runs before the marker check", () => {
  it("a marker whose txid the status now shows as last_payment_txid clears; auto-pay stops there, and decides afresh at its next try", async () => {
    insertMarker(60, "txpaid");
    h.status = applicable({ last_payment_txid: "txpaid" });
    expect(await auto()).toMatchObject({ code: "nothing_due" });
    expect(active()).toHaveLength(0);
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
    expect(await auto()).toMatchObject({ ok: true });
  });

  it("a txid-less marker clears once paid_through moves past the one it recorded", async () => {
    insertMarker(60, null);
    h.status = applicable({ paid_through: 2_000_000 });
    expect(await auto()).toMatchObject({ code: "nothing_due" });
    expect(await auto()).toMatchObject({ ok: true });
  });

  it("no credit → the marker holds", async () => {
    insertMarker(60, "txpending");
    expect(await auto()).toMatchObject({ ok: false, code: "settlement_pending" });
  });
});

describe("an automatic payment needs a status that still says it is due", () => {
  const DAY = 86_400_000;

  it.each([
    ["paid up", { current_tier: "current", paid_through: Date.now() + 30 * DAY }],
    ["the date has moved but the tier not yet, as in the middle of a treasury scan", { paid_through: Date.now() + 30 * DAY }],
    ["never paid", { current_tier: "prepay" }],
    ["no tier", { current_tier: undefined }],
  ])("%s → nothing sent, no marker", async (_name, over) => {
    h.status = applicable(over);
    expect(await auto()).toMatchObject({ code: "nothing_due" });
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
    expect(active()).toHaveLength(0);
  });

  it("a member paying by hand, early and on purpose, still can", async () => {
    h.status = applicable({ current_tier: "current", paid_through: Date.now() + 5 * DAY });
    expect(await manual()).toMatchObject({ ok: true });
    expect(lnd.sendLndToChainAddress).toHaveBeenCalledTimes(1);
  });
});
