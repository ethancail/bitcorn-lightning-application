// The treasury's safe copy of its database: hourly, checked before it counts,
// the newest two good ones kept, with a treasury alert when it stops working.
// How to use one: docs/RESTORE_TREASURY.md.
//
// THE RULE: a good copy is removed only after a newer good one is in place. A
// copy is written under another name (unfinished-…), checked, flushed, and only
// then renamed. So a crash, a full disk or a failed check costs the new copy,
// never an old one.
//
// ORDER IS THE NUMBER IN THE NAME, not the time beside it: a clock that moved
// back would otherwise make the newest copy look like the oldest.
//
// ⚠ PRIVATE. A copy holds what the database holds (docs/DATABASE.md § The
// treasury's safe copies): owner-only folder and files, no route serves them,
// and log lines name the file, never its contents. `/data/secrets` is not in it.

import { spawn } from "child_process";
import fs from "fs";
import path from "path";
import { ENV } from "../config/env";
import type { TreasuryAlert } from "../api/treasury-alerts";
import type { CopyResult } from "./safeCopyChild";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GB = 1_000_000_000;

const COPY_EVERY_MS = HOUR;
const RETRY_AFTER_MS = 10 * MINUTE;
const TICK_MS = MINUTE;
const COPIES_KEPT = 2;
export const ALERT_AFTER_MS = 3 * HOUR;
/** After a start, the time a treasury that was switched off has to make a copy. */
export const START_GRACE_MS = 15 * MINUTE;
/** A time this far ahead of the clock was written before the clock moved back. */
const CLOCK_SLACK_MS = 5 * MINUTE;
/** Left free after the copy is written: the live database and LND share the disk. */
const FREE_AFTER_COPY_BYTES = 2 * GB;
/** A running copy is stopped when something else brings the disk down to this. */
const FREE_FLOOR_BYTES = 1 * GB;
const COPY_TIMEOUT_MS = 30 * MINUTE;

const DB_DIR = process.env.DB_DIR ?? "/data/db";
const LIVE = path.join(DB_DIR, "bitcorn.sqlite");
/** Beside `db`, never in it: a restore replaces `db` whole. */
export const COPY_DIR = `${DB_DIR.replace(/\/+$/, "")}-copy`;
const SINCE_FILE = path.join(COPY_DIR, "since.txt");
const UNFINISHED = "unfinished-";
const COPY_NAME = /^bitcorn-(\d{6,})-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)Z\.sqlite$/;

export type CopyProblem = "low_space" | "failed" | "check_failed" | "fewer_records";

interface GoodCopy {
  file: string;
  number: number;
  madeAt: number;
}

/** The good copies, newest first. Other files in the folder are left alone. */
export function listCopies(): GoodCopy[] {
  let names: string[];
  try {
    names = fs.readdirSync(COPY_DIR);
  } catch {
    return [];
  }
  const copies: GoodCopy[] = [];
  for (const name of names) {
    const m = COPY_NAME.exec(name);
    if (!m) continue;
    copies.push({
      file: path.join(COPY_DIR, name),
      number: Number(m[1]),
      madeAt: Date.parse(`${m[2]}T${m[3]}:${m[4]}:${m[5]}Z`),
    });
  }
  return copies.sort((a, b) => b.number - a.number || b.madeAt - a.madeAt);
}

function freeBytes(): number {
  const s = fs.statfsSync(COPY_DIR);
  return s.bavail * s.bsize;
}

function sizeOf(file: string): number {
  return fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
}

function removeUnfinished(): void {
  for (const name of fs.readdirSync(COPY_DIR)) {
    if (name.startsWith(UNFINISHED)) fs.rmSync(path.join(COPY_DIR, name), { force: true });
  }
}

type CopyRunner = (live: string, to: string, lastGood: string | null) => Promise<CopyResult | { ok: false; reason: "low_space" }>;

/** Runs safeCopyChild in its own process, with an empty environment (the API's holds secrets). */
const runChild: CopyRunner = (live, to, lastGood) =>
  new Promise((resolve, reject) => {
    const script = path.join(__dirname, `safeCopyChild${path.extname(__filename)}`);
    const child = spawn(process.execPath, [...process.execArgv, script, live, to, lastGood ?? ""], {
      env: {},
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let errors = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (errors = (errors + d).slice(-500)));

    let stopped: "low_space" | "timeout" | "unwatched" | null = null;
    const started = performance.now();
    const watch = setInterval(() => {
      try {
        if (performance.now() - started > COPY_TIMEOUT_MS) stopped = "timeout";
        else if (freeBytes() < FREE_FLOOR_BYTES) stopped = "low_space";
      } catch {
        // A throw in a timer would end the API. No copy without the watch.
        stopped = "unwatched";
      }
      if (stopped) child.kill("SIGKILL");
    }, 1000);

    child.on("error", (err) => {
      clearInterval(watch);
      reject(err);
    });
    child.on("close", (code) => {
      clearInterval(watch);
      if (stopped === "low_space") return resolve({ ok: false, reason: "low_space" });
      if (stopped === "timeout") return reject(new Error("took longer than 30 minutes"));
      if (stopped === "unwatched") return reject(new Error("the free disk space could not be read"));
      if (code !== 0) return reject(new Error(errors.trim() || `the copy process ended with ${code}`));
      try {
        resolve(JSON.parse(out) as CopyResult);
      } catch {
        reject(new Error("the copy process gave no result"));
      }
    });
  });

/** Makes one copy now. Null when it is good and in place; else why not. Never throws. */
export async function makeSafeCopy(
  deps: { run?: CopyRunner; free?: () => number } = {},
): Promise<CopyProblem | null> {
  const started = performance.now();
  let unfinished: string | null = null;
  try {
    fs.mkdirSync(COPY_DIR, { recursive: true, mode: 0o700 });
    fs.chmodSync(COPY_DIR, 0o700);
    removeUnfinished();

    const needed = sizeOf(LIVE) + sizeOf(`${LIVE}-wal`) + FREE_AFTER_COPY_BYTES;
    const free = (deps.free ?? freeBytes)();
    if (free < needed) {
      console.warn(`[safe-copy] not made: ${toMb(free)} MB free, ${toMb(needed)} MB needed`);
      return "low_space";
    }

    const [newest] = listCopies();
    const number = (newest?.number ?? 0) + 1;
    const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, "-");
    const name = `bitcorn-${String(number).padStart(6, "0")}-${stamp}Z.sqlite`;
    unfinished = path.join(COPY_DIR, `${UNFINISHED}${process.pid}-${name}`);

    const result = await (deps.run ?? runChild)(LIVE, unfinished, newest?.file ?? null);
    if (!result.ok) {
      console.warn(`[safe-copy] not kept: ${result.reason}`);
      return result.reason;
    }

    fs.renameSync(unfinished, path.join(COPY_DIR, name));
    unfinished = null;
    const dir = fs.openSync(COPY_DIR, "r");
    fs.fsyncSync(dir);
    fs.closeSync(dir);
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    console.log(`[safe-copy] made ${name} (${toMb(sizeOf(path.join(COPY_DIR, name)))} MB in ${seconds} s)`);

    for (const old of listCopies().slice(COPIES_KEPT)) fs.rmSync(old.file, { force: true });
    return null;
  } catch (err: any) {
    console.warn("[safe-copy] failed:", err?.message ?? String(err));
    return "failed";
  } finally {
    if (unfinished) {
      try {
        removeUnfinished();
      } catch {
        // The next try starts by removing it.
      }
    }
  }
}

function toMb(bytes: number): number {
  return Math.round(bytes / 1_000_000);
}

// ─── The schedule ───────────────────────────────────────────────────────────

let isTreasury = false;
let running = false;
let problem: CopyProblem | null = null;
let failedAt: number | null = null;

const uptimeMs = () => process.uptime() * 1000;
const knownPast = (t: number | null, nowMs: number): number | null =>
  t !== null && t <= nowMs + CLOCK_SLACK_MS ? t : null;

/** Due an hour after the newest good copy, and at once if that copy's time is in the future. */
export function isCopyDue(newestAt: number | null, nowMs: number): boolean {
  const at = knownPast(newestAt, nowMs);
  return at === null || nowMs - at >= COPY_EVERY_MS;
}

/** When this treasury first ran a version that makes copies; written once. */
function readSince(): number | null {
  try {
    const t = Date.parse(fs.readFileSync(SINCE_FILE, "utf8").trim());
    return Number.isFinite(t) ? t : null;
  } catch {
    return null;
  }
}

async function tick(ownPubkey: () => string | null): Promise<void> {
  if (running) return;
  running = true;
  try {
    const own = ownPubkey();
    isTreasury = !!own && !!ENV.treasuryPubkey && own.toLowerCase() === ENV.treasuryPubkey;
    if (!isTreasury) return;
    fs.mkdirSync(COPY_DIR, { recursive: true, mode: 0o700 });
    if (readSince() === null) fs.writeFileSync(SINCE_FILE, `${new Date().toISOString()}\n`, { mode: 0o600 });
    if (failedAt !== null && uptimeMs() - failedAt < RETRY_AFTER_MS) return;
    if (!isCopyDue(listCopies()[0]?.madeAt ?? null, Date.now())) return;
    problem = await makeSafeCopy();
    failedAt = problem ? uptimeMs() : null;
  } catch (err: any) {
    problem = "failed";
    failedAt = uptimeMs();
    console.warn("[safe-copy] failed:", err?.message ?? String(err));
  } finally {
    running = false;
  }
}

/** Boot entry (index.ts main()). Every node runs it; only the treasury copies. */
export function startSafeCopies(ownPubkey: () => string | null): void {
  setInterval(() => void tick(ownPubkey), TICK_MS).unref();
}

// ─── The alert ──────────────────────────────────────────────────────────────

export interface SafeCopyState {
  isTreasury: boolean;
  newestCopyAt: number | null;
  since: number | null;
  uptimeMs: number;
  problem: CopyProblem | null;
}

export function getSafeCopyState(): SafeCopyState {
  if (!isTreasury) return { isTreasury, newestCopyAt: null, since: null, uptimeMs: 0, problem: null };
  return {
    isTreasury,
    newestCopyAt: listCopies()[0]?.madeAt ?? null,
    since: readSince(),
    uptimeMs: uptimeMs(),
    problem,
  };
}

const PROBLEM_WORDS: Record<CopyProblem, string> = {
  low_space: " There is too little free disk space for a new one.",
  failed: " The last try failed; the API log says why.",
  check_failed: " The last try didn't pass its check, so the database may be damaged. Don't uninstall the app.",
  fewer_records:
    " The database now has fewer members or payments than the last copy, so records may be lost. " +
    "Don't uninstall the app.",
};

/**
 * Raised when the last good copy is more than 3 hours old, or when none was
 * made in the 3 hours since this treasury first could. A time ahead of the
 * clock says nothing, so the next known one is used, at worst this start.
 */
export function safeCopyAlert(state: SafeCopyState, nowMs: number): TreasuryAlert | null {
  if (!state.isTreasury || state.uptimeMs < START_GRACE_MS) return null;
  const from =
    knownPast(state.newestCopyAt, nowMs) ?? knownPast(state.since, nowMs) ?? nowMs - state.uptimeMs;
  if (nowMs - from <= ALERT_AFTER_MS) return null;
  const hours = Math.floor((nowMs - from) / HOUR);
  return {
    type: "SAFE_COPY_OLD",
    heading: "No recent safe copy of the member records",
    severity: "warning",
    message:
      (state.newestCopyAt === null
        ? "The treasury has no safe copy of its member records."
        : knownPast(state.newestCopyAt, nowMs) === null
          ? "The treasury can't tell how old its last safe copy is."
          : `The last safe copy is ${hours} hours old.`) + (state.problem ? PROBLEM_WORDS[state.problem] : ""),
    data: { last_copy_at: state.newestCopyAt, problem: state.problem },
    at: nowMs,
  };
}
