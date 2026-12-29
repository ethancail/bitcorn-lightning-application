// The process that makes one copy of the live database (safeCopy.ts starts it).
//
// Its own process, because every step here blocks the thread it runs on: made
// inside the API, a 910 MB copy stopped every answer for 16 seconds. And in
// small steps, each flushed to disk before the next, because one large flush
// holds up the API's own commits on the same disk.
//
// It writes only the file it is given. Whether that file counts as a good copy
// is safeCopy.ts's decision, from the result printed here.

import Database from "better-sqlite3";
import fs from "fs";
import os from "os";

/** Pages per step: 2 MB at SQLite's 4 KB page. */
const PAGES_PER_STEP = 512;
const MIN_PAUSE_MS = 5;

export type CopyResult =
  | { ok: true }
  /** `check_failed`: SQLite's own check found damage. `fewer_records`: fewer
   *  members or payments than the last good copy, and neither is ever deleted. */
  | { ok: false; reason: "check_failed" | "fewer_records" };

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function countRecords(db: Database.Database): { members: number; payments: number } {
  const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return { members: count("subscription"), payments: count("subscription_payment") };
}

/** Null when the last copy can't be read any more: that must not stop new ones. */
function recordsIn(file: string): { members: number; payments: number } | null {
  let db: Database.Database | null = null;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    return countRecords(db);
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/**
 * One copy, checked. Damage can also stop SQLite before or during its own
 * check; that is the same finding, not a try that failed for another reason.
 */
export async function copyAndCheck(live: string, to: string, lastGood: string | null): Promise<CopyResult> {
  try {
    return await copyThenCheck(live, to, lastGood);
  } catch (err: any) {
    if (/^SQLITE_(CORRUPT|NOTADB)/.test(err?.code ?? "")) return { ok: false, reason: "check_failed" };
    throw err;
  }
}

/**
 * Copies `live` to `to` with SQLite's backup and checks the result. The open
 * read transaction holds one moment of the database for the whole copy, so the
 * API's writes neither enter it nor start it again.
 */
async function copyThenCheck(live: string, to: string, lastGood: string | null): Promise<CopyResult> {
  const source = new Database(live, { readonly: true, fileMustExist: true });
  let fd: number | null = null;
  try {
    source.exec("BEGIN");
    source.prepare("SELECT COUNT(*) FROM sqlite_master").get();
    await source.backup(to, {
      progress: () => {
        fd ??= fs.openSync(to, "r+");
        const started = performance.now();
        fs.fdatasyncSync(fd);
        // As long again as the flush took: at most half of a slow disk's time.
        pause(Math.max(MIN_PAUSE_MS, performance.now() - started));
        return PAGES_PER_STEP;
      },
    });
  } finally {
    if (fd !== null) fs.closeSync(fd);
    source.close();
  }

  // The backup carries over the live file's WAL mode, which would put a -wal
  // and a -shm file beside the copy whenever it is opened.
  const plain = new Database(to);
  plain.pragma("journal_mode = DELETE");
  plain.close();
  const done = fs.openSync(to, "r+");
  fs.fsyncSync(done);
  fs.closeSync(done);

  const copy = new Database(to, { readonly: true });
  try {
    if (copy.pragma("integrity_check", { simple: true }) !== "ok") return { ok: false, reason: "check_failed" };
    if (lastGood === null) return { ok: true };
    const now = countRecords(copy);
    const before = recordsIn(lastGood);
    const fewer = before !== null && (now.members < before.members || now.payments < before.payments);
    return fewer ? { ok: false, reason: "fewer_records" } : { ok: true };
  } finally {
    copy.close();
  }
}

if (require.main === module) {
  // Owner-only from the first byte: SQLite creates the file under this mask.
  process.umask(0o077);
  try {
    os.setPriority(10);
  } catch {
    // Only a courtesy to the API.
  }
  const [live, to, lastGood] = process.argv.slice(2);
  copyAndCheck(live, to, lastGood || null)
    .then((result) => process.stdout.write(JSON.stringify(result)))
    .catch((err: any) => {
      console.error(err?.code ?? "", err?.message ?? String(err));
      process.exitCode = 1;
    });
}
