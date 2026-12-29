// guards: integrity
// powerlaw-dca, migration 090 (spec §4; rulings R10, R14).
//
// P1 a fresh DB has the five nullable REAL columns, and 090 is recorded once.
// P2 a DB at 089 holding a run: 090 applies, the row is unchanged and its five
//    new cells are NULL (history rows from before the migration stay empty,
//    spec §7 [N] 3), and a re-boot is a no-op.
// The structural rules (no transaction control, no PRAGMA/VACUUM/ATTACH) are
// migrate.transaction.test.ts's T7, which covers every file including 090.
//
// Harness: migrate.krakenAutobuy.test.ts's runner-reload technique.

import fs from "fs";
import os from "os";
import path from "path";
import type Database from "better-sqlite3";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const REAL_MIGRATIONS_DIR = path.resolve(__dirname, "migrations");
const FILE = "090_autobuy_runs_power_law.sql";
const NEW_COLUMNS = ["decision_price_usd", "model_a", "model_b", "fair_value_usd", "ratio"];

type Runner = { runMigrations: () => void; db: Database.Database };
const opened: Database.Database[] = [];
const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

async function loadRunner(dbDir: string, migrationsDir?: string): Promise<Runner> {
  vi.resetModules();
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

function migrationsAt089(): string {
  const dir = tempDir("bitcorn-migrations-089-");
  for (const f of fs.readdirSync(REAL_MIGRATIONS_DIR)) {
    if (f.endsWith(".sql") && parseInt(f.slice(0, 3), 10) <= 89) {
      fs.copyFileSync(path.join(REAL_MIGRATIONS_DIR, f), path.join(dir, f));
    }
  }
  return dir;
}

type Col = { name: string; type: string; notnull: number; dflt_value: string | null };
const tableInfo = (db: Database.Database, t: string) => db.prepare(`PRAGMA table_info(${t})`).all() as Col[];
const applied = (db: Database.Database) =>
  db.prepare("SELECT id, applied_at FROM migrations ORDER BY id").all() as Array<{ id: string; applied_at: number }>;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
});

describe("migration 090 (powerlaw-dca)", () => {
  it("P1 a fresh DB: five nullable REAL columns, no default; 090 recorded once", async () => {
    const { runMigrations, db } = await loadRunner(tempDir("bitcorn-mig-pl-fresh-"));
    runMigrations();
    const cols = tableInfo(db, "autobuy_runs");
    for (const name of NEW_COLUMNS) {
      const c = cols.find((x) => x.name === name);
      expect(c, name).toBeDefined();
      expect({ type: c!.type, notnull: c!.notnull, dflt: c!.dflt_value }, name).toEqual({ type: "REAL", notnull: 0, dflt: null });
    }
    // The tier stays in the existing column (R14); the old Z columns stay (S7).
    expect(cols.map((c) => c.name)).toEqual(expect.arrayContaining(["multiplier", "z_score", "zone"]));
    expect(applied(db).filter((r) => r.id === FILE)).toHaveLength(1);
  });

  it("P2 a DB at 089 holding a run: 090 applies, the row is unchanged and its new cells are NULL; a re-boot is a no-op", async () => {
    const dbDir = tempDir("bitcorn-mig-pl-089-");
    const at089 = await loadRunner(dbDir, migrationsAt089());
    at089.runMigrations();
    const db0 = at089.db;
    db0.prepare(
      `INSERT INTO autobuy_runs (scheduled_for, z_score, zone, multiplier, base_unit_usd, intended_buy_usd, status, created_at, updated_at)
       VALUES (1, -1.2, 'buy', 2, 50, 100, 'completed', 1, 1)`,
    ).run();
    const before = db0.prepare("SELECT * FROM autobuy_runs").all() as Array<Record<string, unknown>>;
    const appliedBefore = applied(db0);
    db0.close();

    const upgraded = await loadRunner(dbDir);
    upgraded.runMigrations();
    const db = upgraded.db;
    const after = db.prepare("SELECT * FROM autobuy_runs").all() as Array<Record<string, unknown>>;
    expect(after).toHaveLength(1);
    for (const name of NEW_COLUMNS) expect(after[0][name], name).toBeNull();
    // Later migrations (102 on) may add columns; every column the row had at 089 is unchanged.
    expect(after[0]).toMatchObject(before[0]);
    const appliedAfter = applied(db);
    expect(appliedAfter.slice(0, appliedBefore.length)).toEqual(appliedBefore);
    // 090 comes next; later migrations may follow it.
    expect(appliedAfter[appliedBefore.length].id).toBe(FILE);
    upgraded.runMigrations();
    expect(applied(db)).toEqual(appliedAfter);
  });
});
