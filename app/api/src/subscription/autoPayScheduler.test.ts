// guards: money, trust
// The auto-pay scheduler tick against a real (temp-file) database, with LND
// and the treasury status mocked: how the pay-from-node guards surface as
// auto-pay alerts (specs/2026-11-05-pay-from-node-spec.md §3.6, §4.2, §4.3,
// with the 2026-11-05 rulings).

import fs from "fs";
import os from "os";
import path from "path";
import type Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-autopay-tick-"));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
process.env.DB_DIR = path.join(TMP, "db");
process.env.SECRETS_DIR = path.join(TMP, "secrets");

const h = vi.hoisted(() => ({
  status: null as unknown,
  /** When set, what every look at the status after the first one gets. */
  secondLook: null as unknown,
  /** When set, this node's LND can't check the treasury's signature. */
  lndSilent: false,
  /** When set, it goes silent after the next look. */
  lndSilentNext: false,
  nextTxid: 1,
  confirmed: 1_000_000,
  reserve: 0,
  sendThrows: null as unknown,
  /** LND's estimate. There is no Worker here, so its stand-in 25 means: no fee source at all. */
  rate: 2,
}));
const NO_SOURCE = 25;

vi.mock("./memberStatusClient", () => ({
  fetchLocalSubscriptionStatus: async () => {
    const status = h.status;
    if (h.lndSilent) {
      return { ok: false, code: "status_unverified", verdict: "unverifiable", verification_reason: "lnd_unavailable", detail: "14 UNAVAILABLE" };
    }
    if (h.secondLook) h.status = h.secondLook;
    h.lndSilent = h.lndSilentNext;
    return { ok: true, status };
  },
}));

// The cap is not under test here (treasury-price-trust's controls test it);
// its shipped value is owed, so inject one that bounds nothing these tests
// send. Not a proposal for SUBSCRIPTION_PRICE_CAP_SATS.
vi.mock("./priceCap", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./priceCap")>()),
  SUBSCRIPTION_PRICE_CAP_SATS: Number.MAX_SAFE_INTEGER,
}));

vi.mock("../lightning/lnd", () => ({
  getLndChainFeeRate: vi.fn(async () => ({ tokens_per_vbyte: h.rate })),
  getLndMinRelayFeeRate: vi.fn(async () => ({ tokens_per_vbyte: 1 })),
  getLndWalletFunds: vi.fn(async () => ({ confirmed_sats: h.confirmed, total_sats: h.confirmed, reserve_sats: h.reserve })),
  getLndUtxos: vi.fn(async () => ({ utxos: [{ tokens: h.confirmed, confirmation_count: 1, address_format: "p2wpkh" }] })),
  sendLndToChainAddress: vi.fn(async () => {
    if (h.sendThrows) throw h.sendThrows;
    return { id: `tx${h.nextTxid++}` };
  }),
}));

const PUB = "02member";
const ADDR = "bcrt1qdeposit";
const PRICE = 50_000;
const HOUR = 3600;

function status(over: Record<string, unknown> = {}) {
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
let tick: () => Promise<void>;
let lnd: typeof import("../lightning/lnd");
let markers: typeof import("./sendMarker");
let profile: typeof import("../profile/profileStore");
let alerts: typeof import("./autoPayAlertStore");

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const { runMigrations } = await import("../db/migrate");
  runMigrations();
  ({ db } = await import("../db"));
  db.prepare(
    `INSERT OR REPLACE INTO lnd_node_info (id, pubkey, network, node_role, updated_at)
     VALUES (1, ?, 'regtest', 'member', 0)`,
  ).run(PUB);
  ({ runOnce: tick } = await import("./autoPayScheduler"));
  lnd = await import("../lightning/lnd");
  markers = await import("./sendMarker");
  profile = await import("../profile/profileStore");
  alerts = await import("./autoPayAlertStore");
});

beforeEach(() => {
  db.prepare("DELETE FROM subscription_send_marker").run();
  db.prepare("DELETE FROM subscription_autopay_alerts").run();
  db.prepare("DELETE FROM member_profile").run();
  db.prepare("DELETE FROM subscription_deposit_address_pin").run();
  h.status = status();
  h.secondLook = null;
  h.lndSilent = false;
  h.lndSilentNext = false;
  h.nextTxid = 1;
  h.confirmed = 1_000_000;
  h.reserve = 0;
  h.sendThrows = null;
  h.rate = 2;
  vi.mocked(lnd.sendLndToChainAddress).mockClear();
  optIn(PRICE);
});

function optIn(ackPrice: number | null): void {
  profile.setAutoPayEnabled(PUB, true, 1, ackPrice);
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
function rows(type?: string) {
  return (alerts.getAlertHistory(db, PUB) as Array<{ type: string; status: string; context: any; id: number }>)
    .filter((a) => !type || a.type === type);
}

describe("C3 — a young marker holds auto-pay silently", () => {
  it("no send and no alert row", async () => {
    insertMarker(HOUR, "tx0");
    await tick();
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(0);
  });
});

describe("C18 — a status without a numeric paid_through (ruled 2026-11-09)", () => {
  it("refuses: no send, no marker, no alert row, and one warning naming status_incomplete", async () => {
    h.status = status({ paid_through: null });
    vi.mocked(console.warn).mockClear();
    await tick();
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
    expect(markers.listActiveMarkers(db, PUB)).toHaveLength(0);
    expect(rows()).toHaveLength(0);
    const warned = vi.mocked(console.warn).mock.calls.map((c) => String(c[0]));
    expect(warned.filter((w) => w.includes("status_incomplete"))).toHaveLength(1);
  });
});

describe("C4 — dismissing the success alert does not lift the guard", () => {
  it("after a success, dismissing AUTOPAY_SUCCEEDED and ticking again sends nothing", async () => {
    await tick();
    expect(lnd.sendLndToChainAddress).toHaveBeenCalledTimes(1);
    const [succeeded] = rows("AUTOPAY_SUCCEEDED");
    alerts.dismissAlert(db, PUB, succeeded!.id);
    await tick(); // still lapsed, cooldown lifted by the dismissal
    expect(lnd.sendLndToChainAddress).toHaveBeenCalledTimes(1);
  });
});

describe("C8 — no acknowledged price: auto-pay refuses and raises the price alert with its own reason", () => {
  it("one AUTOPAY_PRICE_NOT_ACKNOWLEDGED row, reason no_acknowledged_price; no send", async () => {
    optIn(null);
    await tick();
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
    const r = rows("AUTOPAY_PRICE_NOT_ACKNOWLEDGED");
    expect(r).toHaveLength(1);
    expect(r[0]!.context.reason).toBe("no_acknowledged_price");
  });
});

describe("C9 — the stale-marker alert", () => {
  it("a marker 49 hours old raises one AUTOPAY_SETTLEMENT_OVERDUE row naming it, and still no send", async () => {
    const id = insertMarker(49 * HOUR, "txstuck");
    await tick();
    await tick();
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
    const r = rows("AUTOPAY_SETTLEMENT_OVERDUE");
    expect(r).toHaveLength(1);
    expect(r[0]!.context).toMatchObject({ marker_id: id, txid: "txstuck" });
  });

  it("a marker 47 hours old raises no row", async () => {
    insertMarker(47 * HOUR, "txstuck");
    await tick();
    expect(rows("AUTOPAY_SETTLEMENT_OVERDUE")).toHaveLength(0);
  });
});

describe("C10 — the price above the acknowledged one: auto-pay refuses and alerts", () => {
  it("one AUTOPAY_PRICE_NOT_ACKNOWLEDGED row, reason price_above_acknowledged; no send", async () => {
    optIn(40_000);
    await tick();
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
    const r = rows("AUTOPAY_PRICE_NOT_ACKNOWLEDGED");
    expect(r).toHaveLength(1);
    expect(r[0]!.context).toMatchObject({ reason: "price_above_acknowledged", price_sats: PRICE, acknowledged_price_sats: 40_000 });
  });
});

describe("C14 — ruling 4: with auto-pay off, a stale marker raises no alert", () => {
  it("auto-pay off: no row", async () => {
    insertMarker(49 * HOUR, "txstuck");
    profile.setAutoPayEnabled(PUB, false, 1);
    await tick();
    expect(rows("AUTOPAY_SETTLEMENT_OVERDUE")).toHaveLength(0);
  });

  it("permitting control: auto-pay on, same marker → one row", async () => {
    insertMarker(49 * HOUR, "txstuck");
    await tick();
    expect(rows("AUTOPAY_SETTLEMENT_OVERDUE")).toHaveLength(1);
  });
});

describe("C16 — raised once per cause, through the tick", () => {
  it("a dismissed price alert is not re-raised on the next tick while its cause holds", async () => {
    optIn(40_000);
    await tick();
    const [row] = rows("AUTOPAY_PRICE_NOT_ACKNOWLEDGED");
    alerts.dismissAlert(db, PUB, row!.id);
    await tick();
    expect(rows("AUTOPAY_PRICE_NOT_ACKNOWLEDGED")).toHaveLength(1);
  });

  it("a further price rise is a new cause and raises a new row", async () => {
    optIn(40_000);
    await tick();
    h.status = status({ price_sats: 60_000 });
    await tick();
    expect(rows("AUTOPAY_PRICE_NOT_ACKNOWLEDGED")).toHaveLength(2);
  });
});

describe("C17 and C15 — each resolves when its cause clears, and then auto-pay sends", () => {
  it("the marker credited → the overdue row resolves, and the same tick sends", async () => {
    insertMarker(49 * HOUR, "txstuck");
    await tick();
    expect(rows("AUTOPAY_SETTLEMENT_OVERDUE")[0]!.status).toBe("active");
    h.status = status({ last_payment_txid: "txstuck" });
    await tick();
    expect(rows("AUTOPAY_SETTLEMENT_OVERDUE")[0]!.status).toBe("resolved");
    expect(lnd.sendLndToChainAddress).toHaveBeenCalledTimes(1);
  });

  it("the price acknowledged → the price row resolves, and the next due tick sends", async () => {
    optIn(40_000);
    await tick();
    expect(rows("AUTOPAY_PRICE_NOT_ACKNOWLEDGED")[0]!.status).toBe("active");
    profile.acknowledgePrice(PUB, PRICE, nowSec());
    await tick();
    expect(rows("AUTOPAY_PRICE_NOT_ACKNOWLEDGED")[0]!.status).toBe("resolved");
    expect(lnd.sendLndToChainAddress).toHaveBeenCalledTimes(1);
  });
});

describe("after a failed try (Ethan, 2026-12-28)", () => {
  const NEED = PRICE + 306; // the price and the fee at 2 sat/vB × 153 vB
  const REFUSED = [503, "InsufficientBalanceToSendToChainAddress"];
  /** Make the last failure `hours` old, with `count` failures behind it. */
  function age(hours: number, count: number): void {
    db.prepare(
      "UPDATE subscription_autopay_alerts SET updated_at = ?, consecutive_count = ? WHERE status = 'active'",
    ).run(nowSec() - hours * HOUR, count);
  }

  it("our own check stopped it: it sends on the first tick after enough arrives, once", async () => {
    h.reserve = 20_000;
    h.confirmed = NEED + 19_999;
    await tick();
    await tick();
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
    expect(rows("AUTOPAY_INSUFFICIENT_FUNDS")[0]!.context).toMatchObject({
      nothing_sent: true, refused_by: "check",
    });
    h.confirmed += 1;
    await tick();
    await tick();
    expect(lnd.sendLndToChainAddress).toHaveBeenCalledTimes(1);
  });

  it("LND refused although our check passed: the same bitcoin is not tried again, more is", async () => {
    h.sendThrows = REFUSED;
    await tick();
    expect(rows("AUTOPAY_INSUFFICIENT_FUNDS")[0]!.context).toMatchObject({ refused_by: "lnd", nothing_sent: true });
    h.sendThrows = null;
    await tick();
    await tick();
    expect(lnd.sendLndToChainAddress).toHaveBeenCalledTimes(1);
    h.confirmed += 1;
    await tick();
    expect(lnd.sendLndToChainAddress).toHaveBeenCalledTimes(2);
  });

  it("a member stuck since October pays on the first tick after the update when the wallet has enough", async () => {
    // As 1.18.14 stored it: three tries, LND's words, no figures.
    alerts.recordAutoPayFailure(db, PUB, {
      type: "AUTOPAY_INSUFFICIENT_FUNDS",
      context: { error_code: "insufficient_funds", detail: "500 UnexpectedSendCoinsError", balance_sats: null },
    });
    age(24 * 70, 3);
    await tick();
    expect(lnd.sendLndToChainAddress).toHaveBeenCalledTimes(1);
    expect(rows("AUTOPAY_INSUFFICIENT_FUNDS")[0]!.status).toBe("resolved");
  });

  it("an unclear send is told as one, and is never repeated, not even a day later", async () => {
    h.sendThrows = [500, "UnexpectedSendCoinsError", { err: { code: 14, details: "Connection dropped" } }];
    await tick();
    const [row] = rows();
    expect(row).toMatchObject({ type: "AUTOPAY_PAYMENT_FAILED", context: { nothing_sent: false, price_sats: PRICE } });
    h.sendThrows = null;
    age(25, 3);
    await tick();
    expect(lnd.sendLndToChainAddress).toHaveBeenCalledTimes(1);
  });

  it("paid by hand: the failure notice goes once the member is paid up, and nothing is sent", async () => {
    h.confirmed = 0;
    await tick();
    h.confirmed = 1_000_000;
    h.status = status({ current_tier: "current", paid_through: 9_000_000 });
    await tick();
    expect(rows("AUTOPAY_INSUFFICIENT_FUNDS")[0]!.status).toBe("resolved");
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
  });
});

// Catches: a wait for a fee rate taken for a failed try (the renewal then goes an hour or a day
// late), a wait of days nobody hears of, and a member asked for bitcoin at a rate that isn't so.
describe("no fee source", () => {
  const T0 = Date.now();
  const at = async (hours: number) => {
    vi.setSystemTime(T0 + hours * HOUR * 1000);
    await tick();
  };
  const waiting = () => rows("AUTOPAY_FEE_ESTIMATE_FAILED").map((a) => a.status);
  const shortage = () => rows("AUTOPAY_INSUFFICIENT_FUNDS").filter((a) => a.status === "active");
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // The last test's wait ends here: a look at a membership that is paid up.
    h.status = status({ current_tier: "current" });
    await at(0);
    h.status = status(); // due from now on
    h.rate = NO_SOURCE;
  });
  afterEach(() => vi.useRealTimers());

  it("a short wait is silent, and the renewal goes at the first look with a rate", async () => {
    for (const hours of [0.1, 0.5, 0.9]) await at(hours);
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
    expect(rows()).toEqual([]);
    h.rate = 2;
    await at(0.92);
    expect(lnd.sendLndToChainAddress).toHaveBeenCalledTimes(1);
  });

  it("one that lasts is told, once, and the notice goes with the renewal", async () => {
    for (const hours of [0.1, 25, 25.1, 50]) await at(hours);
    expect(waiting()).toEqual(["active"]);
    alerts.dismissAlert(db, PUB, rows("AUTOPAY_FEE_ESTIMATE_FAILED")[0]!.id);
    await at(51);
    expect(waiting()).toEqual(["dismissed"]);
    h.rate = 2;
    await at(51.1);
    expect(lnd.sendLndToChainAddress).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the rate is back", () => { h.rate = 2; }],
    ["the member paid another way", () => { h.status = status({ current_tier: "current" }); }],
    ["auto-pay is turned off", () => { profile.setAutoPayEnabled(PUB, false, 1); }],
    ["a payment by hand is on its way", () => {
      insertMarker(0, "txhand");
    }],
  ])("the notice goes when %s", async (_name, change) => {
    for (const hours of [0.1, 25]) await at(hours);
    expect(waiting()).toEqual(["active"]);
    change();
    await at(25.1);
    expect(waiting()).toEqual(["resolved"]);
  });

  it("a stored failure of an older version neither holds the renewal nor stays", async () => {
    alerts.recordAutoPayFailure(db, PUB, { type: "AUTOPAY_FEE_ESTIMATE_FAILED", context: { nothing_sent: true } });
    h.rate = 2;
    await at(0.1);
    expect(lnd.sendLndToChainAddress).toHaveBeenCalledTimes(1);
    expect(waiting()).toEqual(["resolved"]);
  });

  it("a lasting wait takes the place of a notice that asks for bitcoin; with a rate it asks again", async () => {
    h.confirmed = PRICE;
    h.rate = 40;
    await at(0.1);
    expect(shortage()).toHaveLength(1);
    h.rate = NO_SOURCE;
    for (const hours of [1, 25]) await at(hours);
    expect(shortage()).toHaveLength(0);
    expect(waiting()).toEqual(["active"]);
    h.rate = 2;
    await at(25.1);
    expect(waiting()).toEqual(["resolved"]);
    expect(shortage()).toHaveLength(1);
  });

  it("the amount asked for follows the rate, minute by minute, without counting as a try; adding it pays", async () => {
    h.confirmed = PRICE;
    h.rate = 40;
    await at(0.1);
    const [before] = shortage() as any[];
    h.rate = 2;
    await at(0.2);
    const [after] = shortage() as any[];
    expect(after.context.shortfall_sats).toBeLessThan(before.context.shortfall_sats / 10);
    expect(after.context.shortfall_sats).toBe(PRICE + after.context.estimated_fee_sats - h.confirmed);
    expect([after.id, after.consecutive_count, after.updated_at]).toEqual([before.id, before.consecutive_count, before.updated_at]);
    h.confirmed += after.context.shortfall_sats;
    await at(0.3);
    expect(lnd.sendLndToChainAddress).toHaveBeenCalledTimes(1);
  });
});

describe("a payment by hand is credited between auto-pay's two looks at the status", () => {
  const paidUp = () => status({ current_tier: "current", paid_through: Date.now() + 30 * 24 * HOUR * 1000, last_payment_txid: "txhand" });

  // An old marker, past the hold time, or none (paid from another wallet).
  it.each([["from this node", "txhand"], ["from another wallet", null]])("paid %s: auto-pay sends nothing, then or later", async (_name, txid) => {
    if (txid) insertMarker(HOUR, txid);
    h.secondLook = paidUp();
    await tick();
    await tick();
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
    expect(markers.listActiveMarkers(db, PUB)).toHaveLength(0);
    expect(rows()).toHaveLength(0);
  });
});

describe("a new price or address right after an automatic payment is told at the next look", () => {
  const paid = async () => {
    await tick();
    expect(lnd.sendLndToChainAddress).toHaveBeenCalledTimes(1);
  };

  it.each([
    ["not credited yet", "worker_lapsed", 1],
    ["credited (a new price has its own banner then)", "current", 0],
  ])("%s: one warning each, and nothing more is sent", async (_name, current_tier, priceWarnings) => {
    await paid();
    h.status = status({ current_tier, price_sats: 60_000 });
    await tick();
    await tick();
    expect(rows("AUTOPAY_PRICE_NOT_ACKNOWLEDGED")).toHaveLength(priceWarnings);
    h.status = status({ current_tier, deposit_address: "bcrt1qsomeoneelse" });
    await tick();
    await tick();
    expect(rows("AUTOPAY_PAY_TARGET_REFUSED")).toHaveLength(1);
    expect(rows("AUTOPAY_PAY_TARGET_REFUSED")[0]!.context).toMatchObject({
      reason: "deposit_address_changed", pinned_address: ADDR, stated_address: "bcrt1qsomeoneelse", renewal_sent: true,
    });
    expect(lnd.sendLndToChainAddress).toHaveBeenCalledTimes(1);
  });

  it("with auto-pay off there is no warning", async () => {
    await paid();
    profile.setAutoPayEnabled(PUB, false, 1);
    h.status = status({ price_sats: 60_000, deposit_address: "bcrt1qsomeoneelse" });
    await tick();
    expect(rows().filter((r) => r.type !== "AUTOPAY_SUCCEEDED")).toHaveLength(0);
  });
});

// Catches: "your node's Lightning service isn't responding" after every restart,
// a real outage that is never told, and a payment on a status nobody checked.
describe("LND can't check the treasury's signature", () => {
  const T0 = Date.now();
  const at = async (minutes: number) => {
    vi.setSystemTime(T0 + minutes * 60_000);
    await tick();
  };
  const shown = () => rows("AUTOPAY_STATUS_UNVERIFIED").map((a) => a.status);
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    h.status = status({ current_tier: "current" });
    await at(0);
    h.status = status(); // due from now on
    h.lndSilent = true;
  });
  afterEach(() => vi.useRealTimers());

  it("a restart is not told; its end starts the wait anew", async () => {
    await at(1);
    await at(8);
    h.lndSilent = false;
    h.status = status({ current_tier: "current" });
    await at(9);
    h.lndSilent = true;
    await at(10);
    await at(15);
    expect(shown()).toEqual([]);
  });

  it("nor is LND going away between the look and the payment, which then isn't made", async () => {
    h.lndSilent = false;
    h.lndSilentNext = true;
    await at(1);
    expect(shown()).toEqual([]);
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
  });

  it("an outage is told, once, and ends when LND answers; nothing is paid meanwhile", async () => {
    for (const minute of [1, 6, 12, 13]) await at(minute);
    expect(shown()).toEqual(["active"]);
    expect(lnd.sendLndToChainAddress).not.toHaveBeenCalled();
    h.lndSilent = false;
    await at(14);
    expect(shown()).toEqual(["resolved"]);
    expect(lnd.sendLndToChainAddress).toHaveBeenCalledTimes(1);
  });
});
