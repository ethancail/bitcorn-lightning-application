// guards: integrity, trust
// The treasury's safe copies (safeCopy.ts); the first case runs the real copy process.
// catches: a good copy lost to a bad, partial or emptied one, or to a clock
// that moved back; an empty database kept as good because the copies beside it
// can't be read; a copy other users can read; a warning that never comes.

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
/** What docs/RESTORE_TREASURY.md step 4 chooses from, oldest first. */
const copies = () => kept().filter((f) => /^bitcorn-[0-9]{6,}-.*Z\.sqlite$/.test(f));
const refusedFile = () => JSON.parse(fs.readFileSync(path.join(sc.COPY_DIR, "refused.json"), "utf8"));
const treasury = { isTreasury: true, newestCopy: null, since: null, uptimeMs: 10 * HOUR, problem: null, refused: null };

/** A copy of the live records, in this process. */
const fromLive = async () => sc.makeSafeCopy({ run: (await import("./safeCopyChild")).copyAndCheck });
async function twoCopies(): Promise<void> {
  expect(await fromLive()).toBeNull();
  expect(await fromLive()).toBeNull();
}
/** A copy of a healthy database with no members, as the app makes itself when the file is gone. */
async function fromEmptied() {
  const { copyAndCheck } = await import("./safeCopyChild");
  const emptied = path.join(TMP, "emptied.sqlite");
  db.pragma("wal_checkpoint(TRUNCATE)");
  fs.copyFileSync(path.join(process.env.DB_DIR!, "bitcorn.sqlite"), emptied);
  const e = new BetterSqlite3(emptied);
  e.exec("DELETE FROM subscription_payment; DELETE FROM subscription");
  e.close();
  return sc.makeSafeCopy({ run: (_live, to, before) => copyAndCheck(emptied, to, before) });
}
/** Rubbish over the file's first page, as a bad disk might leave it. */
function ruin(copy: string): void {
  const fd = fs.openSync(path.join(sc.COPY_DIR, copy), "r+");
  fs.writeSync(fd, Buffer.alloc(4096, 0xa5), 0, 4096, 0);
  fs.closeSync(fd);
}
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
    expect(kept()).toEqual([expect.stringMatching(/^bitcorn-000001-/), "counts.json"]); // no -wal or -shm beside it
  });

  it("replaces the oldest of two, by number, even after the clock moved back", async () => {
    const ok = { run: async (_: string, to: string) => { fs.writeFileSync(to, "x"); return { ok: true as const, records: { members: 1, payments: 1 }, unreadable: [] }; } };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (const time of ["2027-01-05T10:00:00Z", "2027-01-05T11:00:00Z", "2027-01-02T00:00:00Z"]) {
        vi.setSystemTime(new Date(time));
        expect(await sc.makeSafeCopy(ok)).toBeNull();
      }
    } finally {
      vi.useRealTimers();
    }
    expect(copies()).toEqual(["bitcorn-000002-2027-01-05T11-00-00Z.sqlite", "bitcorn-000003-2027-01-02T00-00-00Z.sqlite"]);
  });
});

describe("when a copy is due", () => {
  const now = Date.parse("2027-01-05T12:00:00Z");
  const five = { members: 5, payments: 9 };
  const due = (minutesAgo: number, s: Partial<Parameters<typeof sc.isCopyDue>[0]> = {}) =>
    sc.isCopyDue({ newestAt: now - minutesAgo * 60_000, nowMs: now, afterStart: false, live: five, last: five, ...s });

  it("every hour, and at once when the newest one's time is in the future", () => {
    expect(due(59)).toBe(false);
    expect(due(60)).toBe(true);
    expect(due(-90)).toBe(true);
  });

  it("at once when the live records are fewer or can't be read", () => {
    expect(due(1, { live: { members: 0, payments: 0 } })).toBe(true);
    expect(due(1, { live: { members: 5, payments: 8 } })).toBe(true);
    expect(due(1, { live: null })).toBe(true);
  });

  it("soon for somebody new, but never within 10 minutes of the last one, however many join", () => {
    const joined = { live: { members: 6, payments: 9 } };
    expect(due(10, joined)).toBe(true);
    expect(due(9, joined)).toBe(false);
    expect(due(10, { live: { members: 5, payments: 10 } })).toBe(false); // a payment alone: the chain still has it
    expect(due(10, { afterStart: true })).toBe(true);
  });
});

describe("a bad copy never costs a good one", () => {
  it("refuses a damaged copy, one with fewer records, and one the disk has no room for", async () => {
    const { copyAndCheck, countRecords } = await import("./safeCopyChild");
    expect(await sc.makeSafeCopy({ run: copyAndCheck })).toBeNull();
    expect(await sc.makeSafeCopy({ run: copyAndCheck })).toBeNull();
    const good = kept();
    expect(copies()).toHaveLength(2);

    // Damaged: part of the live file overwritten, on a copy of it. One table's
    // page, which SQLite's check reports, and the first page, which stops it.
    const damaged = path.join(TMP, "damaged.sqlite");
    db.pragma("wal_checkpoint(TRUNCATE)");
    fs.copyFileSync(path.join(process.env.DB_DIR!, "bitcorn.sqlite"), damaged);
    const page = (db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'subscription_payment'").get() as any).rootpage;
    for (const at of [(page - 1) * 4096, 100]) {
      const fd = fs.openSync(damaged, "r+");
      fs.writeSync(fd, Buffer.alloc(3000, 0xff), 0, 3000, at);
      fs.closeSync(fd);
      // The look the API takes at its own records every minute sees it as well.
      const d = new BetterSqlite3(damaged);
      expect(() => countRecords(d)).toThrow();
      d.close();
      expect(await sc.makeSafeCopy({ run: (_live, to, last) => copyAndCheck(damaged, to, last) })).toBe("check_failed");
    }

    expect(await fromEmptied()).toBe("fewer_records");

    // No room: nothing is even started.
    const run = vi.fn();
    expect(await sc.makeSafeCopy({ run, free: () => 2_000_000_000 })).toBe("low_space");
    expect(run).not.toHaveBeenCalled();

    expect(kept()).toEqual([...good, "refused.json"]);
  });

  // The rehearsal of 2026-12-29: records gone, newest copy unreadable, app left running.
  it("never keeps an empty database as good, nor deletes a copy for it, when one copy or both can't be read", async () => {
    await twoCopies();
    ruin(copies()[1]);
    expect(await fromEmptied()).toBe("fewer_records"); // the older one is still compared
    expect(copies()).toEqual([expect.stringMatching(/^bitcorn-000001-/)]); // what the guide's step 4 now finds
    expect(kept()).toContainEqual(expect.stringMatching(/^unreadable-bitcorn-000002-/));

    ruin(copies()[0]);
    expect(await fromEmptied()).toBe("fewer_records"); // the remembered counts are
    fs.rmSync(path.join(sc.COPY_DIR, "counts.json"));
    expect(await fromEmptied()).toBe("copies_unreadable"); // nothing is: not a new treasury
    expect(await fromLive()).toBe("copies_unreadable");
    expect(copies()).toEqual([]);
    expect(kept().filter((f) => f.startsWith("unreadable-"))).toHaveLength(2); // both still there
  });

  it("goes on with good records beside an unreadable copy, and lets that go only after two newer good ones", async () => {
    await twoCopies();
    ruin(copies()[1]);
    expect(await fromLive()).toBeNull();
    expect(copies().map((f) => f.slice(0, 14))).toEqual(["bitcorn-000001", "bitcorn-000003"]);
    expect(kept()).toContainEqual(expect.stringMatching(/^unreadable-bitcorn-000002-/));
    expect(sc.safeCopyAlerts({ ...treasury, newestCopy: sc.listCopies()[0], refused: refusedFile() }, Date.now())).toMatchObject([
      { data: { problem: "copies_unreadable", put_right: true } }, // the disk may be failing: told, though all is well
    ]);
    expect(await fromLive()).toBeNull();
    expect(kept().filter((f) => f.includes("bitcorn-")).map((f) => f.slice(0, 14))).toEqual(["bitcorn-000003", "bitcorn-000004"]);
  });

  it("takes a new treasury's first copy, members or none", async () => {
    expect(await fromEmptied()).toBeNull();
    expect(await fromLive()).toBeNull();
  });
});

describe("the warnings", () => {
  const now = Date.parse("2027-01-05T12:00:00Z");
  const quiet = treasury;
  const copy = (hoursAgo: number, number = 9) => ({ number, madeAt: now - hoursAgo * HOUR });
  const types = (s: Partial<import("./safeCopy").SafeCopyState>) =>
    sc.safeCopyAlerts({ ...quiet, ...s }, now).map((a) => (a.data.put_right ? `${a.type}, put right` : a.type));

  it("an old copy: over 3 hours, or none ever made", () => {
    expect(types({ newestCopy: copy(3.1), since: now - 90 * HOUR })).toEqual(["SAFE_COPY_OLD"]);
    expect(types({ since: now - 3.1 * HOUR })).toEqual(["SAFE_COPY_OLD"]);
    expect(types({ since: now - 3.1 * HOUR, uptimeMs: HOUR })).toEqual(["SAFE_COPY_OLD"]); // restarts don't start the 3 hours again
    expect(types({ newestCopy: copy(-50), since: now - 90 * HOUR })).toEqual(["SAFE_COPY_OLD"]); // clock moved back
  });

  it("an old copy: quiet with a fresh one, on a member's node, and in the first hours after an update", () => {
    expect(types({ newestCopy: copy(2.9), since: now - 90 * HOUR })).toEqual([]);
    expect(types({ isTreasury: false, since: now - 90 * HOUR })).toEqual([]);
    expect(types({ since: now - 2.9 * HOUR })).toEqual([]);
    expect(types({ newestCopy: copy(48), since: now - 90 * HOUR, uptimeMs: 60_000 })).toEqual([]); // was switched off
  });

  it("a refused copy: at once, alone, until a newer good copy, then as past for a day", () => {
    const refused = (hoursAgo: number) => ({ problem: "check_failed" as const, at: now - hoursAgo * HOUR, after: 9 });
    // Standing: a recent good copy, right after a start, an old one, none.
    expect(types({ newestCopy: copy(1.1), refused: refused(0) })).toEqual(["SAFE_COPY_REFUSED"]);
    expect(types({ newestCopy: copy(1.1), refused: refused(0), uptimeMs: 60_000 })).toEqual(["SAFE_COPY_REFUSED"]);
    expect(types({ newestCopy: copy(90), refused: refused(80) })).toEqual(["SAFE_COPY_REFUSED"]);
    expect(types({ refused: { ...refused(80), after: 0 } })).toEqual(["SAFE_COPY_REFUSED"]);
    // Put right by copy 10.
    expect(types({ newestCopy: copy(0.5, 10), refused: refused(1) })).toEqual(["SAFE_COPY_REFUSED, put right"]);
    expect(types({ newestCopy: copy(0.5, 10), refused: refused(25) })).toEqual([]);
    expect(types({ newestCopy: copy(4, 10), refused: refused(5) })).toEqual(["SAFE_COPY_REFUSED, put right", "SAFE_COPY_OLD"]);
  });

  it("a refused copy is remembered across a restart, with the last good copy's number", async () => {
    const good = { run: async (_: string, to: string) => { fs.writeFileSync(to, "x"); return { ok: true as const, records: { members: 1, payments: 1 }, unreadable: [] }; } };
    const bad = { run: async () => ({ ok: false as const, reason: "fewer_records" as const, unreadable: [] }) };
    expect(await sc.makeSafeCopy(good)).toBeNull();
    expect(await sc.makeSafeCopy(bad)).toBe("fewer_records");
    const stored = JSON.parse(fs.readFileSync(path.join(sc.COPY_DIR, "refused.json"), "utf8"));
    expect(stored).toMatchObject({ problem: "fewer_records", after: sc.listCopies()[0].number });
  });
});
