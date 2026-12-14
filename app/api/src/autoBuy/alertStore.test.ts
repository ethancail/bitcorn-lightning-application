// guards: integrity
import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import {
  raiseAlert,
  clearAlerts,
  dismissAlert,
  getActiveAlerts,
  getAlertHistory,
} from "./alertStore";

// Store-level integration tests against a real in-memory better-sqlite3 DB
// using the actual migration-050 schema. These exercise the SQL the pure
// alerts.test.ts cannot reach (column names, CHECK constraints, dedup
// increment + context merge, resolve/dismiss state flips, read shapes).

const MIGRATION_050 = fs.readFileSync(
  path.join(__dirname, "../db/migrations/050_autobuy_alerts.sql"),
  "utf8",
);

let db: Database.Database;

beforeEach(() => {
  db = new Database(":memory:");
  db.exec(MIGRATION_050);
});

describe("raiseAlert — create + dedup", () => {
  it("creates a new active row with consecutive_count=1 and parsed context", () => {
    raiseAlert(db, {
      type: "AUTOBUY_INSUFFICIENT_FUNDS",
      latestRunId: 7,
      context: { intended_buy_usd: 25, currencies_checked: "USD,USDC" },
    });
    const active = getActiveAlerts(db);
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({
      type: "AUTOBUY_INSUFFICIENT_FUNDS",
      severity: "warning",
      status: "active",
      consecutive_count: 1,
      latest_run_id: 7,
    });
    expect(active[0].context).toEqual({ intended_buy_usd: 25, currencies_checked: "USD,USDC" });
  });

  it("increments consecutive_count and merges context on recurrence (no new row)", () => {
    raiseAlert(db, { type: "AUTOBUY_ORDER_FAILED", latestRunId: 1, context: { error_message: "first", a: 1 } });
    raiseAlert(db, { type: "AUTOBUY_ORDER_FAILED", latestRunId: 2, context: { error_message: "second", b: 2 } });
    const active = getActiveAlerts(db);
    expect(active).toHaveLength(1);
    expect(active[0].consecutive_count).toBe(2);
    expect(active[0].latest_run_id).toBe(2); // refreshed
    expect(active[0].context).toEqual({ error_message: "second", a: 1, b: 2 }); // shallow merge
  });

  it("a null signal writes nothing", () => {
    raiseAlert(db, null);
    expect(getActiveAlerts(db)).toHaveLength(0);
  });
});

describe("clearAlerts — auto-clear (spec §3)", () => {
  it("buy resolves insufficient-funds + order-failed; sweep/auth untouched", () => {
    raiseAlert(db, { type: "AUTOBUY_INSUFFICIENT_FUNDS", latestRunId: null, context: {} });
    raiseAlert(db, { type: "AUTOBUY_ORDER_FAILED", latestRunId: null, context: {} });
    raiseAlert(db, { type: "AUTOBUY_SWEEP_FAILED", latestRunId: null, context: {} });
    clearAlerts(db, "buy");
    const active = getActiveAlerts(db).map((a) => a.type);
    expect(active).toEqual(["AUTOBUY_SWEEP_FAILED"]);
    // resolved rows retained with resolved_at stamped
    const resolved = getAlertHistory(db).filter((a) => a.status === "resolved");
    expect(resolved).toHaveLength(2);
    expect(resolved.every((a) => typeof a.resolved_at === "number")).toBe(true);
  });
});

describe("dismissAlert — idempotent terminal transition", () => {
  it("flips active → dismissed with dismissed_at; returns the row", () => {
    raiseAlert(db, { type: "AUTOBUY_ORDER_FAILED", latestRunId: null, context: {} });
    const id = getActiveAlerts(db)[0].id;
    const updated = dismissAlert(db, id);
    expect(updated?.status).toBe("dismissed");
    expect(typeof updated?.dismissed_at).toBe("number");
    expect(getActiveAlerts(db)).toHaveLength(0);
  });

  it("dismissing an already-dismissed alert returns it unchanged (idempotent)", () => {
    raiseAlert(db, { type: "AUTOBUY_ORDER_FAILED", latestRunId: null, context: {} });
    const id = getActiveAlerts(db)[0].id;
    const first = dismissAlert(db, id);
    const second = dismissAlert(db, id);
    expect(second?.status).toBe("dismissed");
    expect(second?.dismissed_at).toBe(first?.dismissed_at); // not re-stamped
  });

  it("returns null for an absent id", () => {
    expect(dismissAlert(db, 9999)).toBeNull();
  });
});
