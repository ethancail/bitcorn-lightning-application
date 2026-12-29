// guards: integrity, money
// Migration 103: after the update every failed withdrawal has one notice, with its own
// amount, date and exchange, also those an older version overwrote or took away. A
// notice the member dismissed stays dismissed, and a broken one never stops the start.
import fs from "fs";
import path from "path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";

const DIR = path.join(__dirname, "migrations");
const FILE = "103_autobuy_failed_withdrawal_notices.sql";

it("gives back what was lost, corrects what was overwritten, and leaves the rest alone", () => {
  const db = new Database(":memory:");
  const files = fs.readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();
  for (const f of files.filter((x) => x < FILE)) {
    try { db.exec(fs.readFileSync(path.join(DIR, f), "utf8")); } catch (e: any) {
      if (!/duplicate column|already exists/.test(e.message)) throw e;
    }
  }
  const sweep = db.prepare("INSERT INTO autobuy_sweeps (id, swept_at, btc_amount, status, error_code, provider) VALUES (?, ?, ?, ?, 'http_500', ?)");
  sweep.run(1, 100, 0.05, "failed", "kraken"); //   overwritten by sweep 2's notice
  sweep.run(2, 200, 0.002, "failed", "coinbase"); // its notice still says Kraken
  sweep.run(3, 300, 0.003, "failed", "coinbase"); // its notice was taken away by a later success
  sweep.run(4, 400, 0.004, "confirmed", "coinbase");
  sweep.run(5, 500, 0.005, "failed", "coinbase"); // dismissed by the member
  const alert = db.prepare("INSERT INTO autobuy_alerts (type, severity, status, context_json, created_at, updated_at) VALUES (?, 'critical', ?, ?, 1, 1)");
  alert.run("AUTOBUY_SWEEP_FAILED", "active", JSON.stringify({ sweep_id: 2, btc_amount: 0.002, provider: "kraken" }));
  alert.run("AUTOBUY_SWEEP_FAILED", "resolved", JSON.stringify({ sweep_id: 3, btc_amount: 0.003 }));
  alert.run("AUTOBUY_SWEEP_FAILED", "dismissed", JSON.stringify({ sweep_id: 5, btc_amount: 0.005 }));
  alert.run("AUTOBUY_SWEEP_FAILED", "active", "not json");

  db.exec(fs.readFileSync(path.join(DIR, FILE), "utf8"));

  const open = db.prepare("SELECT context_json AS c FROM autobuy_alerts WHERE status = 'active' AND json_valid(context_json)").all() as { c: string }[];
  expect(open.map(({ c }) => JSON.parse(c)).map((c) => [c.sweep_id, c.btc_amount, c.sent_at, c.provider ?? "coinbase"]).sort()).toEqual([
    [1, 0.05, 100, "kraken"], [2, 0.002, 200, "coinbase"], [3, 0.003, 300, "coinbase"],
  ]);
  expect(db.prepare("SELECT status FROM autobuy_alerts WHERE id = 3").get()).toEqual({ status: "dismissed" });
  db.close();
});
