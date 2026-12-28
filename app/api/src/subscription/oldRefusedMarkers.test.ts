// guards: money
// Which "payment sent" markers from older versions may go. Releasing the wrong
// one lets auto-pay pay a second time.

import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Metadata } from "@grpc/grpc-js";
import { dismissAlert, recordAutoPayFailure } from "./autoPayAlertStore";
import { releaseOldRefusedMarkers } from "./oldRefusedMarkers";
import { lndErrorDetail } from "./payFromNode";
import { listActiveMarkers, setMarkerTxid, writeMarker } from "./sendMarker";

vi.spyOn(console, "log").mockImplementation(() => {});

const PUB = "02member";
const T = 1_800_000_000; // when the marker was written
const MIGRATIONS = path.join(__dirname, "../db/migrations");
let db: Database.Database;

// The error as ln-service threw it, and the text the older version stored.
const refusal = (details: string, code = 2) =>
  lndErrorDetail([500, "UnexpectedSendCoinsError", { err: Object.assign(new Error(details), { code, details, metadata: new Metadata() }) }]);
const RESERVE = refusal(
  "reserved wallet balance invalidated: transaction would leave insufficient funds for " +
    "fee bumping anchor channel closings (see debug log for details)",
);
const NO_COINS = lndErrorDetail([503, "InsufficientBalanceToSendToChainAddress"]);

beforeEach(() => {
  db = new Database(":memory:");
  db.exec("CREATE TABLE member_profile (member_pubkey TEXT PRIMARY KEY)");
  for (const f of ["052_subscription_autopay.sql", "073_subscription_send_marker.sql"]) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS, f), "utf8"));
  }
});

function marker(origin: "auto" | "manual" = "auto"): number {
  return writeMarker(db, {
    member_pubkey: PUB, origin, amount_sats: 50_000, deposit_address: "bc1q", paid_through_at_write: 1,
    last_payment_txid_at_write: null, created_at: T,
  });
}
function alert(detail: string, updatedAt: number): number {
  recordAutoPayFailure(db, PUB, { type: "AUTOPAY_INSUFFICIENT_FUNDS", context: { detail } });
  db.prepare("UPDATE subscription_autopay_alerts SET updated_at = ?").run(updatedAt);
  return (db.prepare("SELECT MAX(id) AS id FROM subscription_autopay_alerts").get() as { id: number }).id;
}
function heldAfterRelease(): number {
  releaseOldRefusedMarkers(db, PUB, T + 9_999_999);
  return listActiveMarkers(db, PUB).length;
}

describe("a marker an older version kept", () => {
  it.each([["the reserve", RESERVE], ["no coins", NO_COINS]])("goes on LND's exact stored answer to it: %s", (_n, detail) => {
    marker();
    alert(detail, T + 1);
    expect(heldAfterRelease()).toBe(0);
  });

  it.each([
    ["the answer is older than the marker", RESERVE, T - 1],
    ["the answer is long after the marker", RESERVE, T + 601],
    ["LND's words came from a lost connection", refusal("Connection dropped", 14), T + 1],
    ["a failed broadcast mentions a shortage", refusal("insufficient fee, rejecting replacement"), T + 1],
    ["our own check stopped the try", "confirmed balance 10 sats < required 50300 sats", T + 1],
  ])("stays when %s", (_n, detail, at) => {
    marker();
    alert(detail, at);
    expect(heldAfterRelease()).toBe(1);
  });

  it("stays when the alert was dismissed: dismissing moves its time, so it proves nothing about this marker", () => {
    marker();
    const id = alert(RESERVE, T - 5000);
    dismissAlert(db, PUB, id);
    db.prepare("UPDATE subscription_autopay_alerts SET updated_at = ?").run(T + 1);
    expect(heldAfterRelease()).toBe(1);
  });

  it("stays when it was a manual send, or when its payment has a txid", () => {
    marker("manual");
    setMarkerTxid(db, marker(), "tx1");
    alert(RESERVE, T + 1);
    expect(heldAfterRelease()).toBe(2);
  });
});
