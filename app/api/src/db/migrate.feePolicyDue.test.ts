// guards: money, integrity
// Migration 115: the update leaves the fee of every channel that is open already alone,
// and a channel stored after it is due the treasury's fee.
import fs from "fs";
import path from "path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";

const read = (file: string) => fs.readFileSync(path.join(__dirname, "migrations", file), "utf8");

it("a channel from before the update isn't due, one from after it is", () => {
  const db = new Database(":memory:");
  db.exec(read("002_channels.sql"));
  const add = (id: string) =>
    db.prepare("INSERT INTO lnd_channels (channel_id, peer_pubkey, capacity_sat, local_balance_sat, remote_balance_sat, active, private, updated_at) VALUES (?, 'p', 1, 1, 0, 1, 0, 1)").run(id);
  add("before");
  db.exec(read("115_channel_fee_policy_due.sql"));
  add("after");
  expect(db.prepare("SELECT channel_id, fee_policy_due FROM lnd_channels ORDER BY fee_policy_due").raw().all()).toEqual([["before", 0], ["after", 1]]);
  db.close();
});
