// guards: money, integrity
// catches: the database no longer waiting for the disk, so that a power cut forgets a buy or a payment that has gone out

import fs from "fs";
import os from "os";
import path from "path";
import BetterSqlite3 from "better-sqlite3";
import { afterAll, expect, it } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-waits-for-disk-"));
process.env.DB_DIR = TMP;
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const NORMAL = 1;

it("each write is on the disk before the app goes on, on a node that has run before", async () => {
  // Not a new file: SQLite waits for the disk on that one by itself, and no longer once it is in WAL mode.
  const file = path.join(TMP, "bitcorn.sqlite");
  const first = new BetterSqlite3(file);
  first.pragma("journal_mode = WAL");
  first.close();
  const plain = new BetterSqlite3(file);
  expect(plain.pragma("synchronous", { simple: true })).toBe(NORMAL);
  plain.close();

  const { db } = await import("./index");
  expect(db.pragma("synchronous", { simple: true })).toBeGreaterThan(NORMAL);
  db.close();
});
