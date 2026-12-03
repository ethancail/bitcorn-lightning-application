#!/usr/bin/env node
// Test guards check — the CI enforcement of docs/TEST_GUARDS.md (ruled 2026-12-03).
//
//   node scripts/test-guards-check.mjs --base <ref> --head <ref> [--subject <ref>] [--labels-json '<json array>']
//
// --base     the PR's base (CI: the base branch tip, github.event.pull_request.base.sha)
// --head     the PR's head commit (CI: github.event.pull_request.head.sha)
// --subject  the tree the whole-tree checks read (CI: HEAD, the synthetic merge commit); default --head
//
// What the PR "adds or modifies" is diffed from merge-base(base, head) to head: the PR's own changes,
// never the base branch's newer commits. Everything is read from git objects, never the working tree.
//
// Exit codes: 0 pass (or violations under the tests-unguarded-ok label, printed as warnings);
// 1 violations; 2 COULD NOT RUN (a git call or a required file failed). Could-not-run is never a pass
// and the label does not cover it. Node built-ins only, so it runs on a bare checkout.

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const KEYS_DOC = "docs/TEST_GUARDS.md";
export const FROZEN_FILE = "scripts/test-guards-frozen.txt";
export const LABEL = "tests-unguarded-ok";
export const CONSENT_KEY = "consent-text";
export const TEST_FILE = /(^|\/)[^/]+\.(test|spec)\.[cm]?[jt]sx?$/;

export class CouldNotRun extends Error {}

function git(cwd, args) {
  const r = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });
  if (r.error) throw new CouldNotRun(`git ${args.join(" ")} could not start: ${r.error.message}`);
  if (r.status !== 0) throw new CouldNotRun(`git ${args.join(" ")} exited ${r.status}: ${r.stderr.trim()}`);
  return r.stdout;
}

/** The keys between the guard-keys markers: the first cell of each table row, in backticks. */
export function parseKeys(doc) {
  const start = doc.indexOf("<!-- guard-keys:start -->");
  const end = doc.indexOf("<!-- guard-keys:end -->");
  if (start < 0 || end < 0 || end < start) throw new CouldNotRun(`${KEYS_DOC}: the guard-keys markers are missing`);
  const keys = [];
  for (const line of doc.slice(start, end).split("\n")) {
    const m = /^\|\s*`([a-z][a-z-]*)`\s*\|/.exec(line);
    if (m) keys.push(m[1]);
  }
  if (keys.length === 0) throw new CouldNotRun(`${KEYS_DOC}: no keys between the guard-keys markers`);
  return keys;
}

/**
 * The first line of a test file, read as a guards header.
 * Returns { tagged: false } (no header), { tagged: true, keys } or { tagged: true, problem }.
 */
export function parseHeader(text, validKeys) {
  const first = text.split("\n", 1)[0].replace(/\r$/, "");
  if (!/^\/\/\s*guards\s*:/i.test(first)) return { tagged: false };
  const m = /^\/\/ guards: (.*)$/.exec(first);
  if (!m) return { tagged: true, problem: `malformed header ${JSON.stringify(first)}; write "// guards: <key>[, <key>]"` };
  const keys = m[1].split(",").map((k) => k.trim());
  if (keys.some((k) => k === "")) return { tagged: true, problem: `empty key in ${JSON.stringify(first)}` };
  const unknown = keys.filter((k) => !validKeys.includes(k));
  if (unknown.length) return { tagged: true, problem: `unknown key(s) ${unknown.join(", ")}; valid: ${validKeys.join(", ")}` };
  if (new Set(keys).size !== keys.length) return { tagged: true, problem: `a key repeats in ${JSON.stringify(first)}` };
  return { tagged: true, keys };
}

/** The frozen list: one path per line; blank lines and #-comments ignored. */
export function parseFrozen(text) {
  return text
    .split("\n")
    .map((l) => l.replace(/\r$/, "").trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
}

const PATTERNS = [
  { kind: "snapshot", re: /\b(toMatchSnapshot|toMatchInlineSnapshot|toMatchFileSnapshot|toThrowErrorMatchingSnapshot|toThrowErrorMatchingInlineSnapshot)\b/ },
  { kind: "styleRules.testutil import", re: /["'`][^"'`\n]*styleRules\.testutil(\.[cm]?[jt]sx?)?["'`]/ },
  { kind: ".css read", re: /["'`][^"'`\n]*\.css(\?raw)?["'`]/ },
];

/** The forbidden patterns in a file's added lines. Comment lines are skipped. */
export function forbiddenAdds(addedLines) {
  const hits = [];
  for (const line of addedLines) {
    const t = line.trim();
    if (t.startsWith("//") || t.startsWith("/*") || t.startsWith("*")) continue;
    for (const p of PATTERNS) if (p.re.test(line)) hits.push({ kind: p.kind, line: t });
  }
  return hits;
}

/** The added lines of a single-file `git diff -U0`: "+" lines after the first hunk header. */
export function addedLines(diffText) {
  const out = [];
  let inHunk = false;
  for (const line of diffText.split("\n")) {
    if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && line.startsWith("+")) out.push(line.slice(1));
  }
  return out;
}

/**
 * Read many blobs at one ref through a single `git cat-file --batch`. Returns Map<path, text|null>,
 * null for a path absent at that ref. Sizes are bytes, so the output is parsed as a Buffer.
 */
export function readMany(cwd, ref, paths) {
  const out = new Map();
  if (paths.length === 0) return out;
  const r = spawnSync("git", ["cat-file", "--batch"], {
    cwd,
    input: paths.map((p) => `${ref}:${p}`).join("\n") + "\n",
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) {
    throw new CouldNotRun(`git cat-file --batch at ${ref} failed: ${r.error?.message ?? r.stderr.toString().trim()}`);
  }
  const buf = r.stdout;
  let pos = 0;
  for (const p of paths) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) throw new CouldNotRun(`git cat-file --batch ended early at ${p}`);
    const header = buf.subarray(pos, nl).toString("utf8");
    pos = nl + 1;
    if (header.endsWith(" missing")) {
      out.set(p, null);
      continue;
    }
    const m = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header);
    if (!m) throw new CouldNotRun(`git cat-file --batch: unexpected header ${JSON.stringify(header)} for ${p}`);
    if (m[1] !== "blob") throw new CouldNotRun(`${ref}:${p} is a ${m[1]}, not a file`);
    const size = Number(m[2]);
    out.set(p, buf.subarray(pos, pos + size).toString("utf8"));
    pos += size + 1;
  }
  return out;
}

function readOne(cwd, ref, path) {
  return readMany(cwd, ref, [path]).get(path);
}

function testFilesAt(cwd, ref) {
  return git(cwd, ["ls-tree", "-r", "-z", "--name-only", ref])
    .split("\0")
    .filter((p) => p && TEST_FILE.test(p));
}

/**
 * The whole-tree invariants at one ref: every untagged test file is frozen; every frozen entry is an
 * untagged test file, listed once; no malformed header. `frozenText` null means no frozen file there.
 */
export function treeViolations(cwd, ref, keys, frozenText) {
  const violations = [];
  const frozen = frozenText === null ? [] : parseFrozen(frozenText);
  const frozenSet = new Set(frozen);
  const seen = new Set();
  for (const f of frozen) {
    if (seen.has(f)) violations.push({ file: FROZEN_FILE, reason: `lists ${f} twice` });
    seen.add(f);
  }
  const tests = testFilesAt(cwd, ref);
  const texts = readMany(cwd, ref, tests);
  for (const file of tests) {
    const header = parseHeader(texts.get(file), keys);
    if (header.problem) violations.push({ file, reason: header.problem });
    if (!header.tagged && !frozenSet.has(file)) violations.push({ file, reason: `untagged and not in ${FROZEN_FILE}` });
    if (header.tagged && frozenSet.has(file)) {
      violations.push({ file: FROZEN_FILE, reason: `lists ${file}, which is now tagged; remove the line` });
    }
  }
  const testSet = new Set(tests);
  for (const f of frozenSet) {
    if (!testSet.has(f)) {
      violations.push({ file: FROZEN_FILE, reason: `lists ${f}, which is not a test file here (deleted or renamed); remove the line` });
    }
  }
  return violations;
}

const vkey = (v) => `${v.file}\0${v.reason}`;

/** Run every check. Throws CouldNotRun; returns { violations: [{ file, reason }], notes: [string] }. */
export function check({ cwd, base, head, subject = head }) {
  const violations = [];
  const notes = [];
  const doc = readOne(cwd, subject, KEYS_DOC);
  if (doc === null) throw new CouldNotRun(`${KEYS_DOC} is missing at ${subject}`);
  const keys = parseKeys(doc);
  const mb = git(cwd, ["merge-base", base, head]).trim();
  notes.push(`keys: ${keys.join(", ")}`, `diff: ${mb.slice(0, 12)}..${head}  subject: ${subject}`);

  // 1-2. Every test file the PR adds or modifies: a valid header; no forbidden additions unless consent-text.
  const changed = git(cwd, ["diff", "--name-only", "-z", "-M", "--diff-filter=d", mb, head])
    .split("\0")
    .filter((p) => p && TEST_FILE.test(p));
  notes.push(`test files added or modified: ${changed.length}`);
  const changedTexts = readMany(cwd, head, changed);
  for (const file of changed) {
    const header = parseHeader(changedTexts.get(file), keys);
    if (!header.tagged) violations.push({ file, reason: 'added or modified without a "// guards: <key>" first line' });
    else if (header.problem) violations.push({ file, reason: header.problem });
    if (header.keys?.includes(CONSENT_KEY)) continue;
    const diff = git(cwd, ["diff", "-U0", "-M", "--no-color", "--no-ext-diff", mb, head, "--", file]);
    for (const hit of forbiddenAdds(addedLines(diff))) {
      violations.push({ file, reason: `new ${hit.kind} in a file not tagged ${CONSENT_KEY}: ${hit.line}` });
    }
  }

  // 3-4. The whole tree, as a ratchet on the base: red only for what this PR introduces. What was
  // already wrong at the base (a file merged under the label) is printed as a note, so one labelled
  // merge does not turn every later PR red.
  const frozenText = readOne(cwd, subject, FROZEN_FILE);
  if (frozenText === null) throw new CouldNotRun(`${FROZEN_FILE} is missing at ${subject}`);
  const baseFrozenText = readOne(cwd, base, FROZEN_FILE);
  const inherited = new Set(treeViolations(cwd, base, keys, baseFrozenText).map(vkey));
  const reported = new Set(violations.map(vkey));
  for (const v of treeViolations(cwd, subject, keys, frozenText)) {
    // A file the PR touched was judged by its header above; don't report it twice.
    if (reported.has(vkey(v)) || changed.includes(v.file)) continue;
    if (inherited.has(vkey(v))) notes.push(`inherited from the base, not this PR's: ${v.file}: ${v.reason}`);
    else violations.push(v);
  }

  // 5. The frozen file may only shrink.
  const frozenSet = new Set(parseFrozen(frozenText));
  if (baseFrozenText !== null) {
    const before = new Set(parseFrozen(baseFrozenText));
    for (const f of frozenSet) {
      if (!before.has(f)) violations.push({ file: FROZEN_FILE, reason: `adds ${f}; the frozen file may only shrink` });
    }
    notes.push(`frozen: ${before.size} at base, ${frozenSet.size} here`);
  } else {
    notes.push(`frozen: introduced here (${frozenSet.size} entries); no base list to compare`);
  }
  return { violations, notes };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if (!["--base", "--head", "--subject", "--labels-json"].includes(k) || v === undefined) {
      throw new CouldNotRun(`bad argument ${JSON.stringify(k)}; usage: --base <ref> --head <ref> [--subject <ref>] [--labels-json <json>]`);
    }
    out[k.slice(2)] = v;
  }
  if (!out.base || !out.head) throw new CouldNotRun("--base and --head are required");
  let labels = [];
  if (out["labels-json"] !== undefined) {
    try {
      labels = JSON.parse(out["labels-json"]);
    } catch {
      throw new CouldNotRun(`--labels-json is not JSON: ${out["labels-json"]}`);
    }
    if (!Array.isArray(labels) || labels.some((l) => typeof l !== "string")) {
      throw new CouldNotRun("--labels-json must be a JSON array of strings");
    }
  }
  return { base: out.base, head: out.head, subject: out.subject ?? out.head, labels };
}

export function main(argv, cwd = process.cwd(), log = console.log) {
  let args;
  let result;
  try {
    args = parseArgs(argv);
    result = check({ cwd, ...args });
  } catch (e) {
    if (!(e instanceof CouldNotRun)) throw e;
    log(`::error::Test guards COULD NOT RUN: ${e.message}`);
    log("This is a failure, not a pass: nothing was checked. The tests-unguarded-ok label does not cover it.");
    return 2;
  }
  for (const n of result.notes) log(n);
  const { violations } = result;
  if (violations.length === 0) {
    log("Test guards: no violations.");
    return 0;
  }
  const labelled = args.labels.includes(LABEL);
  const tag = labelled ? "::warning::" : "::error::";
  for (const v of violations) log(`${tag}${v.file}: ${v.reason}`);
  if (labelled) {
    log(`Test guards: ${violations.length} violation(s) passed under the ${LABEL} label (listed above).`);
    return 0;
  }
  log(`Test guards: ${violations.length} violation(s). See docs/TEST_GUARDS.md.`);
  log(`The ${LABEL} label (Ethan's) passes this job and lists the files; re-run the job after adding it.`);
  return 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
