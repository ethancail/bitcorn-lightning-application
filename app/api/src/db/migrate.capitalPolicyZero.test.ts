// guards: money, integrity
// Migration 107: after the update no stored zero leaves the treasury without its
// waiting time or its wallet reserve, and a value it chose itself stays.
import fs from "fs";
import path from "path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";

const read = (file: string) => fs.readFileSync(path.join(__dirname, "migrations", file), "utf8");

it("a stored zero becomes the standard value; the treasury's own values stay", () => {
  const db = new Database(":memory:");
  db.exec(read("013_treasury_capital_policy.sql"));
  const after = (cooldown: number, reserve: number) => {
    db.prepare("UPDATE treasury_capital_policy SET peer_cooldown_minutes = ?, min_onchain_reserve_sats = ?").run(cooldown, reserve);
    db.exec(read("107_capital_policy_no_zero_protection.sql"));
    return db.prepare("SELECT peer_cooldown_minutes, min_onchain_reserve_sats FROM treasury_capital_policy").raw().get();
  };
  expect(after(0, 100_000)).toEqual([720, 100_000]);
  expect(after(60, 0)).toEqual([60, 300_000]);
  expect(after(0, 0)).toEqual([720, 300_000]);
  expect(after(1, 1)).toEqual([1, 1]);
  db.close();
});
