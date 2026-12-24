// guards: integrity
// Drive-mode P3, migrations 074–079: member_transfer_settings, one column per
// file (R40(9)).
//
// Why one per file: db/migrate.ts marks a WHOLE file applied when it hits a
// "duplicate column"/"already exists" error, so in a multi-ALTER file whose
// first ALTER is swallowed every later statement is skipped for good (055's
// header). migrate.memberProfileName.test.ts (d) shows that loss with a
// two-statement fixture; a rerun's no-op is migrate.transaction.test.ts T6.
//
// Harness: migrate.memberProfileName.test.ts's fresh-runner technique.

import fs from "fs";
import os from "os";
import path from "path";
import type Database from "better-sqlite3";
import { afterAll, describe, expect, it, vi } from "vitest";

const REAL_MIGRATIONS_DIR = path.resolve(__dirname, "migrations");
const P3_FILES = [
  "074_member_transfer_settings.sql",
  "075_member_transfer_settings_strategy.sql",
  "076_member_transfer_settings_fee_limit_pct.sql",
  "077_member_transfer_settings_fee_limit_usd.sql",
  "078_member_transfer_settings_daily_fee_budget.sql",
  "079_member_transfer_settings_max_moved_per_day.sql",
];
const COLUMNS = ["id", "updated_at", "strategy", "fee_limit_pct_bps", "fee_limit_usd_cents", "daily_fee_budget_usd_cents", "max_moved_per_day_usd_cents"];

type Runner = { runMigrations: () => void; db: Database.Database };
const opened: Database.Database[] = [];
const tempDirs: string[] = [];

async function loadRunner(migrationsDir?: string): Promise<Runner> {
  vi.resetModules();
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-migrate-transfer-"));
  tempDirs.push(dbDir);
  process.env.DB_DIR = dbDir;
  if (migrationsDir) {
    vi.doMock("fs", async () => {
      const actual = await vi.importActual<typeof import("fs")>("fs");
      const redirect = (p: any) =>
        typeof p === "string" && p.startsWith(REAL_MIGRATIONS_DIR) ? migrationsDir + p.slice(REAL_MIGRATIONS_DIR.length) : p;
      const patched = {
        ...actual,
        existsSync: (p: any) => actual.existsSync(redirect(p)),
        readdirSync: (p: any, ...rest: any[]) => (actual.readdirSync as any)(redirect(p), ...rest),
        readFileSync: (p: any, ...rest: any[]) => (actual.readFileSync as any)(redirect(p), ...rest),
      };
      return { ...patched, default: patched };
    });
  } else {
    vi.doUnmock("fs");
  }
  const { runMigrations } = await import("./migrate");
  const { db } = await import("./index");
  opened.push(db);
  return { runMigrations, db };
}

const columns = (db: Database.Database) =>
  (db.prepare("PRAGMA table_info(member_transfer_settings)").all() as Array<{ name: string }>).map((c) => c.name);

/** Statements in a migration file: semicolons outside `--` comment lines. */
const statements = (file: string) =>
  fs.readFileSync(path.join(REAL_MIGRATIONS_DIR, file), "utf8")
    .split("\n").filter((l) => !l.trim().startsWith("--")).join("\n")
    .split(";").filter((s) => s.trim().length > 0).length;

afterAll(() => {
  for (const db of opened) db.close();
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("migrations 074–079", () => {
  it("each file holds exactly one statement", () => {
    for (const f of P3_FILES) expect(statements(f), f).toBe(1);
  });

  it("a fresh node gets the table and every column, and no row (missing row = defaults)", async () => {
    const { runMigrations, db } = await loadRunner();
    runMigrations();
    expect(columns(db).sort()).toEqual([...COLUMNS].sort());
    expect((db.prepare("SELECT COUNT(*) AS n FROM member_transfer_settings").get() as { n: number }).n).toBe(0);
  });

  it("with one column already present (a partial earlier run), the others still arrive", async () => {
    const { runMigrations, db } = await loadRunner();
    db.exec("CREATE TABLE member_transfer_settings (id INTEGER PRIMARY KEY CHECK (id = 1), updated_at INTEGER NOT NULL DEFAULT 0, strategy TEXT)");
    runMigrations();
    expect(columns(db).sort()).toEqual([...COLUMNS].sort());
  });
});
