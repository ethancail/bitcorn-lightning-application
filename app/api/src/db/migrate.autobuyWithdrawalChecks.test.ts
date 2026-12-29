// guards: integrity
// Migration 112. Catches: a refused key kept quiet after the update, because of a notice
// the member dismissed long before it.
import fs from "fs";
import path from "path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { raiseAlert } from "../autoBuy/alertStore";

const DIR = path.join(__dirname, "migrations");
const FILE = "112_autobuy_withdrawal_checks.sql";

it("an old dismissed 'key refused' notice doesn't silence the next one", () => {
  const db = new Database(":memory:");
  for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith(".sql") && x < FILE).sort()) {
    try { db.exec(fs.readFileSync(path.join(DIR, f), "utf8")); } catch (e: any) {
      if (!/duplicate column|already exists/.test(e.message)) throw e;
    }
  }
  db.prepare("INSERT INTO autobuy_alerts (type, severity, status, context_json, created_at, updated_at, dismissed_at) VALUES ('AUTOBUY_AUTH_FAILURE', 'critical', 'dismissed', '{}', 1, 2, 2)").run();

  db.exec(fs.readFileSync(path.join(DIR, FILE), "utf8"));

  raiseAlert(db, { type: "AUTOBUY_AUTH_FAILURE", latestRunId: null, context: {} });
  expect(db.prepare("SELECT status FROM autobuy_alerts ORDER BY id").all()).toEqual([{ status: "dismissed" }, { status: "active" }]);
  db.close();
});
