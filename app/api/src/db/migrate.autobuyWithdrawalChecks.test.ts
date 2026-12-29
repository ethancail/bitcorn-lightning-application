// guards: integrity
// Migration 112. Catches: a refused key kept quiet after the update, because of a notice
// the member dismissed long before it; and withdrawals going on to an address the exchange
// refused before the update.
import fs from "fs";
import path from "path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { raiseAlert } from "../autoBuy/alertStore";

const DIR = path.join(__dirname, "migrations");
const FILE = "112_autobuy_withdrawal_checks.sql";

function updated(before: (db: Database.Database) => void): Database.Database {
  const db = new Database(":memory:");
  for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith(".sql") && x < FILE).sort()) {
    try { db.exec(fs.readFileSync(path.join(DIR, f), "utf8")); } catch (e: any) {
      if (!/duplicate column|already exists/.test(e.message)) throw e;
    }
  }
  before(db);
  db.exec(fs.readFileSync(path.join(DIR, FILE), "utf8"));
  return db;
}

it("an old dismissed 'key refused' notice doesn't silence the next one", () => {
  const db = updated((d) => d.prepare("INSERT INTO autobuy_alerts (type, severity, status, context_json, created_at, updated_at, dismissed_at) VALUES ('AUTOBUY_AUTH_FAILURE', 'critical', 'dismissed', '{}', 1, 2, 2)").run());
  raiseAlert(db, { type: "AUTOBUY_AUTH_FAILURE", latestRunId: null, context: {} });
  expect(db.prepare("SELECT status FROM autobuy_alerts ORDER BY id").all()).toEqual([{ status: "dismissed" }, { status: "active" }]);
  db.close();
});

it.each([["address_not_whitelisted", 1], ["user_paused", 0], [null, 0]])("paused as %s at the update: withdrawals wait = %s", (reason, wait) => {
  const db = updated((d) => d.prepare("UPDATE autobuy_config SET paused_reason = ?").run(reason));
  expect(db.prepare("SELECT withdrawals_wait AS w FROM autobuy_config").get()).toEqual({ w: wait });
  db.close();
});
