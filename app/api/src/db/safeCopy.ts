// The treasury's safe copy of its database: hourly, and soon after somebody new
// gets a deposit address; checked before it counts, the newest two good ones kept,
// with a treasury alert when it stops working.
// How to use one: docs/RESTORE_TREASURY.md.
//
// THE RULE: a good copy is removed only after a newer good one is in place. A
// copy is written under another name (unfinished-…), checked, flushed, and only
// then renamed. So a crash, a full disk or a failed check costs the new copy,
// never an old one.
//
// ⚠ A COPY THAT CAN'T BE READ proves nothing and counts for nothing. It is renamed
// (unreadable-…), so that nobody, the restore guide included, takes it for a good
// one, and the new copy is measured against the other copies and against what the
// last good one held (counts.json). It goes once two newer good ones are there.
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
import { db } from "./index";
import { countRecords, isFewer, type Before, type CopyResult, type Records } from "./safeCopyChild";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GB = 1_000_000_000;

const COPY_EVERY_MS = HOUR;
/** Between two tries, whatever asks for them: many new members can't make a loop. */
const TRY_AGAIN_MS = 10 * MINUTE;
const TICK_MS = MINUTE;
const COPIES_KEPT = 2;
export const ALERT_AFTER_MS = 3 * HOUR;
/** How long a refused copy is still told after a newer good one has put it right. */
export const REFUSED_SHOWN_MS = 24 * HOUR;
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
const REFUSED_FILE = path.join(COPY_DIR, "refused.json");
const COUNTS_FILE = path.join(COPY_DIR, "counts.json");
const UNFINISHED = "unfinished-";
const UNREADABLE = "unreadable-";
const COPY_NAME = /^bitcorn-(\d{6,})-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)Z\.sqlite$/;

/** What a refused copy says about the records themselves, not about the copying. */
type RefusedFor = "check_failed" | "fewer_records" | "copies_unreadable";
export type CopyProblem = "low_space" | "failed" | RefusedFor;

/** The last copy that was refused, or an older one found unreadable. In a file, so
 *  that a restart doesn't hide it. */
export interface RefusedCopy {
  problem: RefusedFor;
  at: number;
  /** The highest number of a copy then (0: none). A good one above it has put it right. */
  after: number;
}

interface GoodCopy {
  file: string;
  number: number;
  madeAt: number;
}

/** The good copies, newest first. Other files in the folder are left alone. */
export function listCopies(): GoodCopy[] {
  return listNamed("");
}

function listNamed(prefix: string): GoodCopy[] {
  let names: string[];
  try {
    names = fs.readdirSync(COPY_DIR);
  } catch {
    return [];
  }
  const copies: GoodCopy[] = [];
  for (const name of names) {
    const m = name.startsWith(prefix) ? COPY_NAME.exec(name.slice(prefix.length)) : null;
    if (!m) continue;
    copies.push({
      file: path.join(COPY_DIR, name),
      number: Number(m[1]),
      madeAt: Date.parse(`${m[2]}T${m[3]}:${m[4]}:${m[5]}Z`),
    });
  }
  return copies.sort((a, b) => b.number - a.number || b.madeAt - a.madeAt);
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Whole or not at all: a crash can't leave half of it. */
function writeJson(file: string, value: unknown): void {
  const part = path.join(COPY_DIR, `${UNFINISHED}${path.basename(file)}`);
  fs.writeFileSync(part, JSON.stringify(value), { mode: 0o600, flush: true });
  fs.renameSync(part, file);
}

/** What the last good copy held. Null before the first copy by a version that writes it, or when it is damaged. */
function readCounts(): Records | null {
  const c = readJson<Records>(COUNTS_FILE);
  return Number.isInteger(c?.members) && Number.isInteger(c?.payments) ? c : null;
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

type CopyRunner = (
  live: string,
  to: string,
  before: Before,
) => Promise<CopyResult | { ok: false; reason: "low_space"; unreadable: string[] }>;

/** Runs safeCopyChild in its own process, with an empty environment (the API's holds secrets). */
const runChild: CopyRunner = (live, to, before) =>
  new Promise((resolve, reject) => {
    const script = path.join(__dirname, `safeCopyChild${path.extname(__filename)}`);
    const child = spawn(process.execPath, [...process.execArgv, script, live, to, JSON.stringify(before)], {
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
      if (stopped === "low_space") return resolve({ ok: false, reason: "low_space", unreadable: [] });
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

    const good = listCopies();
    const aside = listNamed(UNREADABLE);
    const number = Math.max(0, ...[...good, ...aside].map((c) => c.number)) + 1;
    const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, "-");
    const name = `bitcorn-${String(number).padStart(6, "0")}-${stamp}Z.sqlite`;
    unfinished = path.join(COPY_DIR, `${UNFINISHED}${process.pid}-${name}`);

    const before = { copies: [...good, ...aside].map((c) => c.file), counts: readCounts() };
    const result = await (deps.run ?? runChild)(LIVE, unfinished, before);
    const bad = good.filter((c) => result.unreadable.includes(c.file));
    for (const c of bad) {
      console.warn(`[safe-copy] can't be read, set aside: ${path.basename(c.file)}`);
      fs.renameSync(c.file, path.join(COPY_DIR, `${UNREADABLE}${path.basename(c.file)}`));
    }
    const tell = (problem: RefusedFor) =>
      writeJson(REFUSED_FILE, { problem, at: Date.now(), after: number - 1 } satisfies RefusedCopy);
    if (!result.ok) {
      console.warn(`[safe-copy] not kept: ${result.reason}`);
      if (result.reason !== "low_space") tell(result.reason);
      return result.reason;
    }

    fs.renameSync(unfinished, path.join(COPY_DIR, name));
    unfinished = null;
    const dir = fs.openSync(COPY_DIR, "r");
    fs.fsyncSync(dir);
    fs.closeSync(dir);
    writeJson(COUNTS_FILE, result.records);
    if (bad.length > 0) tell("copies_unreadable");
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    console.log(`[safe-copy] made ${name} (${toMb(sizeOf(path.join(COPY_DIR, name)))} MB in ${seconds} s)`);

    const now = listCopies();
    const oldestKept = now[COPIES_KEPT - 1]?.number ?? 0;
    for (const old of [...now, ...listNamed(UNREADABLE)]) {
      if (old.number < oldestKept) fs.rmSync(old.file, { force: true });
    }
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
/** When this process last tried, in its uptime. */
let triedAt: number | null = null;

const uptimeMs = () => process.uptime() * 1000;
const knownPast = (t: number | null, nowMs: number): number | null =>
  t !== null && t <= nowMs + CLOCK_SLACK_MS ? t : null;

/**
 * Due an hour after the newest good copy, and at once if that copy's time is in
 * the future, or if the live records can't be read (`live` null) or are fewer: the
 * copy is then refused, and that is what tells the operator.
 *
 * Due soon when there are more members, which means a deposit address was given to
 * somebody new. That address is the one thing a restored copy can't find again; what
 * was paid to it, the chain still has. And soon after a start, whose copy is
 * the full check of a file that a power cut may have damaged.
 */
export function isCopyDue(s: {
  newestAt: number | null;
  nowMs: number;
  afterStart: boolean;
  live: Records | null;
  last: Records | null;
}): boolean {
  const at = knownPast(s.newestAt, s.nowMs);
  if (at === null || s.nowMs - at >= COPY_EVERY_MS) return true;
  if (s.live === null || (s.last !== null && isFewer(s.live, s.last))) return true;
  const soon = s.afterStart || s.last === null || s.live.members > s.last.members;
  return soon && s.nowMs - at >= TRY_AGAIN_MS;
}

/** Null when the live member tables can't be read. */
function readLive(): Records | null {
  try {
    return countRecords(db);
  } catch {
    return null;
  }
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
    if (triedAt !== null && uptimeMs() - triedAt < TRY_AGAIN_MS) return;
    const newestAt = listCopies()[0]?.madeAt ?? null;
    if (!isCopyDue({ newestAt, nowMs: Date.now(), afterStart: triedAt === null, live: readLive(), last: readCounts() })) return;
    triedAt = uptimeMs();
    problem = await makeSafeCopy();
  } catch (err: any) {
    problem = "failed";
    triedAt = uptimeMs();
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
  newestCopy: { number: number; madeAt: number } | null;
  since: number | null;
  uptimeMs: number;
  problem: CopyProblem | null;
  refused: RefusedCopy | null;
}

export function getSafeCopyState(): SafeCopyState {
  if (!isTreasury) {
    return { isTreasury, newestCopy: null, since: null, uptimeMs: 0, problem: null, refused: null };
  }
  return {
    isTreasury,
    newestCopy: listCopies()[0] ?? null,
    since: readSince(),
    uptimeMs: uptimeMs(),
    problem,
    refused: readJson<RefusedCopy>(REFUSED_FILE),
  };
}

const PROBLEM_WORDS: Partial<Record<CopyProblem, string>> = {
  low_space: " There is too little free disk space for a new one.",
  failed: " The last try failed; the API log says why.",
};

const REFUSED_WORDS: Record<RefusedFor, Record<"now" | "putRight", { heading: string; message: string }>> = {
  check_failed: {
    now: {
      heading: "The member records may be damaged",
      message: "The last copy didn't pass its check, so it was not kept.",
    },
    putRight: {
      heading: "A safe copy didn't pass its check",
      message: "A newer copy passed. If this comes back, the disk may be failing.",
    },
  },
  fewer_records: {
    now: {
      heading: "Member records may be missing",
      message: "The database had fewer members or payments than before, so the last copy was not kept.",
    },
    putRight: {
      heading: "Member records were missing for a while",
      message: "The database had fewer members or payments than before. It has as many again. Check the Members page.",
    },
  },
  copies_unreadable: {
    now: {
      heading: "The safe copies can't be read",
      message:
        "None of the safe copies can be read. The treasury can't tell whether member records are missing, so it keeps no new copy. Ask for help.",
    },
    putRight: {
      heading: "A safe copy couldn't be read",
      message: "A newer copy is in place. If this comes back, the disk may be failing.",
    },
  },
};

function lastGoodCopyWords(state: SafeCopyState, nowMs: number): string {
  if (state.newestCopy === null) return "There is no good copy.";
  const at = knownPast(state.newestCopy.madeAt, nowMs);
  if (at === null) return "There is a good copy, but the treasury can't tell how old it is.";
  const hours = Math.floor((nowMs - at) / HOUR);
  return `The last good copy is ${hours < 1 ? "less than an hour" : hours === 1 ? "1 hour" : `${hours} hours`} old.`;
}

/**
 * A refused copy is told at once, and not only while the last good copy is
 * old: it is a finding about the records, so neither the 3 hours nor the quiet
 * minutes after a start apply. It stands until a newer good copy is in place,
 * and is then told as past for the rest of 24 hours, so that one odd result
 * can't come and go unseen.
 */
function refusedCopyAlert(state: SafeCopyState, nowMs: number): { alert: TreasuryAlert; putRight: boolean } | null {
  const { refused } = state;
  if (!refused) return null;
  const putRight = (state.newestCopy?.number ?? 0) > refused.after;
  if (putRight) {
    const at = knownPast(refused.at, nowMs);
    if (at === null || nowMs - at > REFUSED_SHOWN_MS) return null;
  }
  const words = REFUSED_WORDS[refused.problem][putRight ? "putRight" : "now"];
  // With no readable copy, another try ends the same: somebody has to look.
  const next =
    refused.problem === "copies_unreadable"
      ? ""
      : ` ${lastGoodCopyWords(state, nowMs)} The treasury tries again every 10 minutes.`;
  return {
    putRight,
    alert: {
      type: "SAFE_COPY_REFUSED",
      heading: words.heading,
      severity: "warning",
      message: putRight
        ? `${words.message} This message goes away by itself within a day.`
        : `${words.message}${next} Don't uninstall the app.`,
      data: {
        problem: refused.problem,
        refused_at: refused.at,
        put_right: putRight,
        last_copy_at: state.newestCopy?.madeAt ?? null,
      },
      at: nowMs,
    },
  };
}

/**
 * Raised when the last good copy is more than 3 hours old, or when none was
 * made in the 3 hours since this treasury first could. A time ahead of the
 * clock says nothing, so the next known one is used, at worst this start.
 */
function oldCopyAlert(state: SafeCopyState, nowMs: number): TreasuryAlert | null {
  if (state.uptimeMs < START_GRACE_MS) return null;
  const madeAt = state.newestCopy?.madeAt ?? null;
  const from = knownPast(madeAt, nowMs) ?? knownPast(state.since, nowMs) ?? nowMs - state.uptimeMs;
  if (nowMs - from <= ALERT_AFTER_MS) return null;
  const hours = Math.floor((nowMs - from) / HOUR);
  return {
    type: "SAFE_COPY_OLD",
    heading: "No recent safe copy of the member records",
    severity: "warning",
    message:
      (madeAt === null
        ? "The treasury has no safe copy of its member records."
        : knownPast(madeAt, nowMs) === null
          ? "The treasury can't tell how old its last safe copy is."
          : `The last safe copy is ${hours} hours old.`) + ((state.problem && PROBLEM_WORDS[state.problem]) ?? ""),
    data: { last_copy_at: madeAt, problem: state.problem },
    at: nowMs,
  };
}

/** While a refused copy stands, its warning also says how old the last good one is: one warning, not two. */
export function safeCopyAlerts(state: SafeCopyState, nowMs: number): TreasuryAlert[] {
  if (!state.isTreasury) return [];
  const refused = refusedCopyAlert(state, nowMs);
  if (refused && !refused.putRight) return [refused.alert];
  const old = oldCopyAlert(state, nowMs);
  return [...(refused ? [refused.alert] : []), ...(old ? [old] : [])];
}
