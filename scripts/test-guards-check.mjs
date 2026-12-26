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
// never the base branch's newer commits. A test file it touches is checked whole, old lines included
// (ruled 2026-12-09): otherwise adding a header alone let an old snapshot pass. Everything is read from git objects, never the working tree.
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

// What a test READS, told from what it merely holds as DATA. A string naming a .css file or
// styleRules.testutil counts only as the specifier of an import, export-from, require() or import(),
// or (for .css) inside the arguments of an fs read call or a helper read (cssReader); a snapshot matcher
// counts wherever it is named in code. The same string sitting in an array, an object, a fixture text or
// any other call is data.
// Fail-closed: a file the tokenizer cannot parse falls back to FALLBACK_PATTERNS, where every match
// counts as a read.
const SNAPSHOT_MATCHERS = new Set([
  "toMatchSnapshot",
  "toMatchInlineSnapshot",
  "toMatchFileSnapshot",
  "toThrowErrorMatchingSnapshot",
  "toThrowErrorMatchingInlineSnapshot",
]);
const MODULE_LOADERS = new Set(["require", "import"]);
const FS_READS = new Set(["readFile", "readFileSync", "createReadStream", "open", "openSync"]);
// Helper reads too (ruled 2026-12-03, workflow-app arc chat): a call whose name starts with "read",
// contains "css", or is join or resolve (path.join and path.resolve included).
const READ_PREFIX = /^read/;
const CSS_NAME = /css/i;
const PATH_BUILDERS = new Set(["join", "resolve"]);
function cssReader(name) {
  return FS_READS.has(name) || READ_PREFIX.test(name) || CSS_NAME.test(name) || PATH_BUILDERS.has(name);
}
const STYLE_RULES_SPEC = /styleRules\.testutil(\.[cm]?[jt]sx?)?$/;
const CSS_SPEC = /\.css(\?[\w&=-]*)?$/;
const KIND_STYLE = "styleRules.testutil import";
const KIND_CSS = ".css read";
const KIND_SNAPSHOT = "snapshot";

const FALLBACK_PATTERNS = [
  { kind: KIND_SNAPSHOT, re: new RegExp(`\\b(${[...SNAPSHOT_MATCHERS].join("|")})\\b`) },
  { kind: KIND_STYLE, re: /["'`][^"'`\n]*styleRules\.testutil(\.[cm]?[jt]sx?)?["'`]/ },
  { kind: KIND_CSS, re: /["'`][^"'`\n]*\.css(\?[\w&=-]*)?["'`]/ },
];

export class Unparseable extends Error {}

// After one of these words a "/" starts a regex literal; after any other name it is division.
const BEFORE_EXPR = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);
const CLOSERS = { ")": "(", "]": "[", "}": "{" };

/**
 * Tokens of a JS/TS source: { t: "name" | "str" | "num" | "re" | "punct", v, line, endLine }. A template
 * literal yields one "str" per quasi; comments and whitespace are dropped. Throws Unparseable on an
 * unterminated string, template, comment or regex, or on unbalanced brackets: the caller then counts
 * every match as a read. (JSX text is not modelled; an apostrophe in it usually ends as Unparseable.)
 */
export function tokenize(src) {
  const toks = [];
  const stack = []; // "(" "[" "{" or "${" for an open template expression
  const n = src.length;
  let i = 0;
  let line = 1;
  const push = (t, v, startLine) => toks.push({ t, v, line: startLine, endLine: line });

  // A template quasi from i (just past "`" or the "}" closing "${"): emits it, leaves i past "`" or "${".
  const quasi = () => {
    const start = i;
    const startLine = line;
    for (;;) {
      if (i >= n) throw new Unparseable(`unterminated template literal from line ${startLine}`);
      const c = src[i];
      if (c === "\\") {
        if (src[i + 1] === "\n") line++;
        i += 2;
      } else if (c === "`") {
        push("str", src.slice(start, i), startLine);
        i++;
        return;
      } else if (c === "$" && src[i + 1] === "{") {
        push("str", src.slice(start, i), startLine);
        stack.push("${");
        i += 2;
        return;
      } else {
        if (c === "\n") line++;
        i++;
      }
    }
  };

  const regexAllowed = () => {
    const p = toks[toks.length - 1];
    if (!p) return true;
    if (p.t === "name") return BEFORE_EXPR.has(p.v);
    if (p.t !== "punct") return false;
    // "</" is a JSX closing tag, not "<" then a regex.
    return p.v !== ")" && p.v !== "]" && p.v !== "}" && p.v !== "<";
  };

  if (src.startsWith("#!")) while (i < n && src[i] !== "\n") i++;
  while (i < n) {
    const c = src[i];
    if (c === "\n") {
      line++;
      i++;
    } else if (/\s/.test(c)) {
      i++;
    } else if (c === "/" && src[i + 1] === "/") {
      while (i < n && src[i] !== "\n") i++;
    } else if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) throw new Unparseable(`unterminated block comment on line ${line}`);
      for (let k = i; k < end; k++) if (src[k] === "\n") line++;
      i = end + 2;
    } else if (c === '"' || c === "'") {
      const startLine = line;
      let k = i + 1;
      for (;;) {
        if (k >= n || src[k] === "\n") throw new Unparseable(`unterminated string on line ${startLine}`);
        if (src[k] === "\\") {
          if (src[k + 1] === "\n") line++;
          k += 2;
        } else if (src[k] === c) break;
        else k++;
      }
      push("str", src.slice(i + 1, k), startLine);
      i = k + 1;
    } else if (c === "`") {
      i++;
      quasi();
    } else if (c === "/" && regexAllowed()) {
      const startLine = line;
      let k = i + 1;
      let inClass = false;
      for (;;) {
        if (k >= n || src[k] === "\n") throw new Unparseable(`unterminated regex on line ${startLine}`);
        if (src[k] === "\\") k += 2;
        else if (src[k] === "[") (inClass = true), k++;
        else if (src[k] === "]") (inClass = false), k++;
        else if (src[k] === "/" && !inClass) break;
        else k++;
      }
      k++;
      while (k < n && /[\w$]/.test(src[k])) k++;
      push("re", src.slice(i, k), startLine);
      i = k;
    } else if (/[A-Za-z_$\u0080-￿]/.test(c)) {
      let k = i + 1;
      while (k < n && /[\w$\u0080-￿]/.test(src[k])) k++;
      push("name", src.slice(i, k), line);
      i = k;
    } else if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      let k = i + 1;
      while (k < n && /[\w.]/.test(src[k])) k++;
      push("num", src.slice(i, k), line);
      i = k;
    } else if (c === "(" || c === "[" || c === "{") {
      stack.push(c);
      push("punct", c, line);
      i++;
    } else if (c === ")" || c === "]" || c === "}") {
      const top = stack.pop();
      if (c === "}" && top === "${") {
        i++;
        quasi();
        continue;
      }
      if (top !== CLOSERS[c]) throw new Unparseable(`unbalanced "${c}" on line ${line}`);
      push("punct", c, line);
      i++;
    } else {
      push("punct", c, line);
      i++;
    }
  }
  if (stack.length) throw new Unparseable(`unclosed "${stack[stack.length - 1]}" at end of file`);
  return toks;
}

/** The index of the ")" closing the "(" at toks[open]. */
function closeParen(toks, open) {
  let depth = 0;
  for (let k = open; k < toks.length; k++) {
    if (toks[k].t !== "punct") continue;
    if (toks[k].v === "(") depth++;
    else if (toks[k].v === ")" && --depth === 0) return k;
  }
  throw new Unparseable(`no ")" closing the "(" on line ${toks[open].line}`); // unreachable after tokenize
}

/**
 * The reads in a tokenized file: [{ kind, lines }], where `lines` are the source lines that make up the
 * read (the string's last line, and the loader's or reader's name). Throws Unparseable.
 */
export function readSites(toks) {
  const sites = [];
  const seen = new Set();
  const add = (kind, strIdx, extraLine) => {
    const key = `${kind}\0${strIdx}`;
    if (seen.has(key)) return;
    seen.add(key);
    const lines = [toks[strIdx].endLine];
    if (extraLine !== undefined) lines.push(extraLine);
    sites.push({ kind, lines });
  };
  const specKind = (v) => (STYLE_RULES_SPEC.test(v) ? KIND_STYLE : CSS_SPEC.test(v) ? KIND_CSS : null);
  for (let k = 0; k < toks.length; k++) {
    const tk = toks[k];
    if (tk.t === "name" && SNAPSHOT_MATCHERS.has(tk.v)) {
      add(KIND_SNAPSHOT, k);
      continue;
    }
    // import x from "s" · import "s" · export … from "s"
    if (tk.t === "str" && k > 0 && toks[k - 1].t === "name" && (toks[k - 1].v === "from" || toks[k - 1].v === "import")) {
      const kind = specKind(tk.v);
      if (kind) add(kind, k, toks[k - 1].line);
      continue;
    }
    // require(…) · import(…) · readFileSync(…), the other fs reads and the helper reads: every string
    // in the arguments.
    const loader = tk.t === "name" && MODULE_LOADERS.has(tk.v);
    const reader = tk.t === "name" && cssReader(tk.v);
    if ((loader || reader) && toks[k + 1]?.t === "punct" && toks[k + 1].v === "(") {
      const end = closeParen(toks, k + 1);
      for (let a = k + 2; a < end; a++) {
        if (toks[a].t !== "str") continue;
        const kind = specKind(toks[a].v);
        if (kind === KIND_CSS || (kind === KIND_STYLE && loader)) add(kind, a, tk.line);
      }
    }
  }
  return sites;
}

/**
 * The forbidden reads on the given lines of a file: [{ kind, line, unparsed? }], `line` the source text.
 * A file that cannot be tokenized is scanned line by line instead, where every match counts.
 */
export function forbiddenReads(text, added) {
  const src = text.split("\n");
  const at = (n) => (src[n - 1] ?? "").trim();
  let sites;
  try {
    sites = readSites(tokenize(text));
  } catch (e) {
    if (!(e instanceof Unparseable)) throw e;
    const hits = [];
    for (const n of [...added].sort((a, b) => a - b)) {
      const t = at(n);
      if (t.startsWith("//") || t.startsWith("/*") || t.startsWith("*")) continue;
      for (const p of FALLBACK_PATTERNS) if (p.re.test(src[n - 1])) hits.push({ kind: p.kind, line: t, unparsed: e.message });
    }
    return hits;
  }
  const hits = [];
  for (const s of sites) {
    const n = s.lines.find((l) => added.has(l));
    if (n !== undefined) hits.push({ kind: s.kind, line: at(s.lines[0]) });
  }
  return hits;
}

/** The new-side line numbers a single-file `git diff -U0` adds, read from its hunk headers. */
export function addedLineNumbers(diffText) {
  const out = new Set();
  let next = null;
  for (const line of diffText.split("\n")) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (h) next = Number(h[1]);
    else if (next === null || line.startsWith("\\")) continue;
    else if (line.startsWith("+")) out.add(next++);
    else if (line.startsWith(" ")) next++;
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

  // 1-2. Every test file the PR adds or modifies: a valid header; no forbidden read anywhere in it unless
  // consent-text. The message says whether the read is this PR's ("new") or was there before ("old").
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
    const text = changedTexts.get(file);
    const isNew = new Set(forbiddenReads(text, addedLineNumbers(diff)).map((h) => `${h.kind}\0${h.line}`));
    for (const hit of forbiddenReads(text, new Set(text.split("\n").map((_, i) => i + 1)))) {
      const age = isNew.has(`${hit.kind}\0${hit.line}`) ? "new" : "old";
      const why = hit.unparsed ? ` (could not parse the file — ${hit.unparsed} — so every match counts)` : "";
      violations.push({ file, reason: `${age} ${hit.kind} in a file not tagged ${CONSENT_KEY}: ${hit.line}${why}` });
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
