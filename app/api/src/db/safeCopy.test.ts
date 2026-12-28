// guards: integrity, trust
// The treasury's safe copies (safeCopy.ts); the first case runs the real copy process.
// catches: a good copy lost to a bad, partial or emptied one, or to a clock
// that moved back; a copy other users can read; a warning that never comes.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import BetterSqlite3 from "better-sqlite3";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-safe-copy-"));
process.env.DB_DIR = path.join(TMP, "db");
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

// Every step of a copy is flushed to disk, which is slow while other suites run.
vi.setConfig({ testTimeout: 30_000 });

const HOUR = 3_600_000;
const MEMBER = "02" + "cc".repeat(32);
let db: BetterSqlite3.Database;
let sc: typeof import("./safeCopy");

const kept = () => fs.readdirSync(sc.COPY_DIR).sort();
const records = (d: BetterSqlite3.Database) => ({
  members: d.prepare("SELECT member_pubkey, deposit_address, paid_through FROM subscription ORDER BY 1").all(),
  payments: d.prepare("SELECT member_pubkey, txid, vout, amount_sats FROM subscription_payment ORDER BY id").all(),
});

beforeAll(async () => {
  // The copy process is TypeScript here; in the image it is built JavaScript.
  process.execArgv.push("--import", "tsx");
  const { runMigrations } = await import("./migrate");
  runMigrations();
  ({ db } = await import("./index"));
  sc = await import("./safeCopy");
  db.prepare(
    `INSERT INTO subscription (member_pubkey, deposit_address, derivation_path, paid_through, created_at, current_tier)
     VALUES (?, 'bcrt1qmember', 'label', 1800000000000, 1, 'current')`,
  ).run(MEMBER);
  db.prepare(
    `INSERT INTO subscription_payment (member_pubkey, txid, vout, amount_sats, received_at, confirmed_at, period_extension_days, kind)
     VALUES (?, 'aa', 0, 50000, 1, 1, 30, 'onchain')`,
  ).run(MEMBER);
  // Enough pages for several steps of the copy, so writes land between them.
  db.exec("CREATE TABLE filler (id INTEGER PRIMARY KEY, b BLOB)");
  const fill = db.prepare("INSERT INTO filler (b) VALUES (randomblob(4000))");
  db.transaction(() => { for (let i = 0; i < 2000; i++) fill.run(); })();
});
beforeEach(() => fs.rmSync(sc.COPY_DIR, { recursive: true, force: true }));

describe("a good copy", () => {
  it("made while the API writes, holds the same members and payments, readable by its owner only", async () => {
    const before = process.umask(0o022);
    let writes = 0;
    const seen = new Set<number>();
    const writer = setInterval(() => {
      db.prepare("INSERT INTO filler (b) VALUES (randomblob(4000))").run();
      writes++;
      for (const f of fs.existsSync(sc.COPY_DIR) ? kept() : []) {
        const s = fs.statSync(path.join(sc.COPY_DIR, f), { throwIfNoEntry: false });
        if (s) seen.add(s.mode & 0o777);
      }
    }, 2);
    try {
      expect(await sc.makeSafeCopy()).toBeNull();
    } finally {
      clearInterval(writer);
      process.umask(before);
    }
    expect(writes).toBeGreaterThan(0);
    expect([...seen]).toEqual([0o600]); // unfinished and finished alike
    expect(fs.statSync(sc.COPY_DIR).mode & 0o777).toBe(0o700);

    const [copy] = sc.listCopies();
    const opened = new BetterSqlite3(copy.file, { readonly: true });
    expect(opened.pragma("integrity_check", { simple: true })).toBe("ok");
    expect(records(opened)).toEqual(records(db));
    expect(records(opened).members).toHaveLength(1);
    opened.close();
    expect(kept()).toHaveLength(1); // no -wal or -shm beside it
  });

  it("replaces the oldest of two, by number, even after the clock moved back", async () => {
    const ok = { run: async (_: string, to: string) => { fs.writeFileSync(to, "x"); return { ok: true as const }; } };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (const time of ["2027-01-05T10:00:00Z", "2027-01-05T11:00:00Z", "2027-01-02T00:00:00Z"]) {
        vi.setSystemTime(new Date(time));
        expect(await sc.makeSafeCopy(ok)).toBeNull();
      }
    } finally {
      vi.useRealTimers();
    }
    expect(kept()).toEqual(["bitcorn-000002-2027-01-05T11-00-00Z.sqlite", "bitcorn-000003-2027-01-02T00-00-00Z.sqlite"]);
    // The copy dated in the future says nothing about its age, so one is due now.
    expect(sc.isCopyDue(Date.parse("2027-01-05T11:00:00Z"), Date.parse("2027-01-02T00:00:00Z"))).toBe(true);
    expect(sc.isCopyDue(Date.parse("2027-01-02T00:00:00Z"), Date.parse("2027-01-02T00:30:00Z"))).toBe(false);
  });
});

describe("a bad copy never costs a good one", () => {
  it("refuses a damaged copy, one with fewer records, and one the disk has no room for", async () => {
    const { copyAndCheck } = await import("./safeCopyChild");
    expect(await sc.makeSafeCopy({ run: copyAndCheck })).toBeNull();
    expect(await sc.makeSafeCopy({ run: copyAndCheck })).toBeNull();
    const good = kept();
    expect(good).toHaveLength(2);

    // Damaged: a page of the live file overwritten, on a copy of it.
    const damaged = path.join(TMP, "damaged.sqlite");
    db.pragma("wal_checkpoint(TRUNCATE)");
    fs.copyFileSync(path.join(process.env.DB_DIR!, "bitcorn.sqlite"), damaged);
    const page = (db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'subscription_payment'").get() as any).rootpage;
    const fd = fs.openSync(damaged, "r+");
    fs.writeSync(fd, Buffer.alloc(4096, 0xff), 0, 4096, (page - 1) * 4096);
    fs.closeSync(fd);
    expect(await sc.makeSafeCopy({ run: (_live, to, last) => copyAndCheck(damaged, to, last) })).toBe("check_failed");

    // Emptied: a healthy new database, as after a file cut to nothing.
    const emptied = path.join(TMP, "emptied.sqlite");
    fs.copyFileSync(path.join(process.env.DB_DIR!, "bitcorn.sqlite"), emptied);
    const e = new BetterSqlite3(emptied);
    e.exec("DELETE FROM subscription_payment; DELETE FROM subscription");
    e.close();
    expect(await sc.makeSafeCopy({ run: (_live, to, last) => copyAndCheck(emptied, to, last) })).toBe("fewer_records");

    // No room: nothing is even started.
    const run = vi.fn();
    expect(await sc.makeSafeCopy({ run, free: () => 2_000_000_000 })).toBe("low_space");
    expect(run).not.toHaveBeenCalled();

    expect(kept()).toEqual(good);
  });
});

describe("the warning", () => {
  const now = Date.parse("2027-01-05T12:00:00Z");
  const state = { isTreasury: true, newestCopyAt: null, since: null, uptimeMs: 10 * HOUR, problem: null };
  const fires = (s: Partial<import("./safeCopy").SafeCopyState>) => sc.safeCopyAlert({ ...state, ...s }, now) !== null;

  it("comes when the last copy is over 3 hours old, and when none was ever made", () => {
    expect(fires({ newestCopyAt: now - 3.1 * HOUR, since: now - 90 * HOUR })).toBe(true);
    expect(fires({ since: now - 3.1 * HOUR })).toBe(true);
    expect(fires({ since: now - 3.1 * HOUR, uptimeMs: HOUR })).toBe(true); // restarts don't start the 3 hours again
    expect(fires({ newestCopyAt: now + 50 * HOUR, since: now - 90 * HOUR })).toBe(true); // clock moved back
  });

  it("stays quiet with a fresh copy, on a member's node, and in the first hours after an update", () => {
    expect(fires({ newestCopyAt: now - 2.9 * HOUR, since: now - 90 * HOUR })).toBe(false);
    expect(fires({ isTreasury: false, since: now - 90 * HOUR })).toBe(false);
    expect(fires({ since: now - 2.9 * HOUR })).toBe(false);
    expect(fires({ newestCopyAt: now - 48 * HOUR, since: now - 90 * HOUR, uptimeMs: 60_000 })).toBe(false); // was switched off
  });
});
