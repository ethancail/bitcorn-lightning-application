// guards: integrity
// powerlaw-dca R11/R20: one AUTOBUY_PRICE_UNAVAILABLE per outage episode,
// bounded by resolved_at, including across a dismissal. The other new types
// keep the store's create-after-dismissal rule.
//
// Negative controls (run by hand, each restored): empty EPISODE_TYPES → the
// dismissal case goes red (a second row); drop the dismissed-row close in
// clearAlerts → the next-outage case goes red (no fresh row).
import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import { beforeEach, describe, expect, it } from "vitest";
import { SEVERITY_BY_TYPE } from "./alerts";
import { clearAlerts, dismissAlert, getActiveAlerts, getAlertHistory, raiseAlert } from "./alertStore";

const MIGRATION_050 = fs.readFileSync(path.join(__dirname, "../db/migrations/050_autobuy_alerts.sql"), "utf8");
const PRICE = { type: "AUTOBUY_PRICE_UNAVAILABLE" as const, latestRunId: null, context: {} };

let db: Database.Database;
beforeEach(() => {
  db = new Database(":memory:");
  db.exec(MIGRATION_050);
});

const rows = () =>
  db.prepare(`SELECT id, type, status, consecutive_count, resolved_at, dismissed_at FROM autobuy_alerts ORDER BY id`).all() as Array<{
    id: number; type: string; status: string; consecutive_count: number; resolved_at: number | null; dismissed_at: number | null;
  }>;

describe("the new types' severities", () => {
  it("are warnings", () => {
    expect(SEVERITY_BY_TYPE.AUTOBUY_NOT_ENTITLED).toBe("warning");
    expect(SEVERITY_BY_TYPE.AUTOBUY_PRICE_UNAVAILABLE).toBe("warning");
    expect(SEVERITY_BY_TYPE.AUTOBUY_CAP_HIT).toBe("warning");
  });
});

describe("AUTOBUY_PRICE_UNAVAILABLE: one per outage episode (R20)", () => {
  it("three ticks of one outage leave one row", () => {
    raiseAlert(db, PRICE);
    raiseAlert(db, PRICE);
    raiseAlert(db, PRICE);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ status: "active", consecutive_count: 3 });
  });

  it("a dismissal does not reopen it: later ticks of the same outage raise nothing", () => {
    raiseAlert(db, PRICE);
    dismissAlert(db, getActiveAlerts(db)[0].id);
    raiseAlert(db, PRICE);
    raiseAlert(db, PRICE);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ status: "dismissed", resolved_at: null });
    expect(getActiveAlerts(db)).toHaveLength(0);
  });

  it("price_ok resolves the active row", () => {
    raiseAlert(db, PRICE);
    clearAlerts(db, "price_ok");
    expect(rows()[0].status).toBe("resolved");
    expect(rows()[0].resolved_at).not.toBeNull();
  });

  it("price_ok closes a dismissed episode, and the next outage opens a fresh alert", () => {
    raiseAlert(db, PRICE);
    dismissAlert(db, getActiveAlerts(db)[0].id);
    clearAlerts(db, "price_ok");
    expect(rows()[0]).toMatchObject({ status: "dismissed" });
    expect(rows()[0].resolved_at).not.toBeNull();
    raiseAlert(db, PRICE);
    expect(rows()).toHaveLength(2);
    expect(getActiveAlerts(db)).toHaveLength(1);
    expect(getAlertHistory(db)).toHaveLength(2);
  });

  it("other success kinds leave the episode open", () => {
    raiseAlert(db, PRICE);
    dismissAlert(db, getActiveAlerts(db)[0].id);
    clearAlerts(db, "buy");
    clearAlerts(db, "entitled");
    expect(rows()[0].resolved_at).toBeNull();
    raiseAlert(db, PRICE);
    expect(rows()).toHaveLength(1);
  });
});

describe("AUTOBUY_NOT_ENTITLED and AUTOBUY_CAP_HIT keep the store's rule", () => {
  it("a recurrence after dismissal opens a fresh row", () => {
    for (const type of ["AUTOBUY_NOT_ENTITLED", "AUTOBUY_CAP_HIT"] as const) {
      raiseAlert(db, { type, latestRunId: 1, context: {} });
      dismissAlert(db, getActiveAlerts(db).find((a) => a.type === type)!.id);
      raiseAlert(db, { type, latestRunId: 2, context: {} });
      expect(getActiveAlerts(db).filter((a) => a.type === type)).toHaveLength(1);
    }
    expect(rows()).toHaveLength(4);
  });

  it("entitled clears NOT_ENTITLED; buy clears CAP_HIT", () => {
    raiseAlert(db, { type: "AUTOBUY_NOT_ENTITLED", latestRunId: 1, context: {} });
    raiseAlert(db, { type: "AUTOBUY_CAP_HIT", latestRunId: 2, context: {} });
    clearAlerts(db, "entitled");
    expect(getActiveAlerts(db).map((a) => a.type)).toEqual(["AUTOBUY_CAP_HIT"]);
    clearAlerts(db, "buy");
    expect(getActiveAlerts(db)).toHaveLength(0);
  });
});
