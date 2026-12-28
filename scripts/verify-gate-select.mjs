// verify-gate-select.mjs — which tests the Stop-hook gate runs for an uncommitted change.
//
// verify-gate.mjs used to run each dirty side's WHOLE vitest suite. It now runs only the tests the
// change can affect, and fails closed to the whole suite whenever it cannot be sure:
//
//   1. A shared file changed (package.json, the lockfile, tsconfig*, vitest/vite config, a vitest
//      setupFile, anything under src/testSetup/) .................................. full suite
//   2. A file was deleted, renamed or is unmerged (the import graph no longer
//      holds it, so `related` cannot follow it) ...................................... full suite
//   3. The read declarations below cannot be loaded, or a test-side file reads a
//      file it does not declare (the static check) .................................. full suite
//   4. Otherwise: `vitest related --run <inputs>`, where inputs are the changed files of that side,
//      the test of a changed __snapshots__/*.snap, and every DECLARED READER whose declared globs
//      match a changed file. A reader is any module, test or not; `related` then runs every test
//      that imports it, so a helper (styleRules.testutil) carries its importers along.
//   5. `related` itself fails to select (no test summary, not "No test files found") ..... full suite
//      (that branch lives in verify-gate.mjs, which runs the commands).
//
// WHY THE DECLARATIONS. `vitest related` follows the import graph. A test that reads a file with
// readFileSync, a ?raw import, a directory walk or a child process is not connected to that file by
// any import, so a change to it would select nothing. scripts/verify-gate-reads.json declares those
// reads: { "reads": { "<module>": ["<repo-relative glob>", ...] } }. It was bootstrapped from a
// traced full run of both suites (every fs read inside the repo, attributed to the nearest repo
// module on the stack) and is kept honest by staticCheck below.
//
// THE STATIC CHECK. Every test-side file (*.test.*, *.testutil.*, src/testSetup/**, __fixtures__/**)
// whose text contains a read primitive must have a declaration, and every string literal in it that names an
// existing repo file or directory must be covered by its own globs or those of a local module it
// imports. A ?raw import's file must be covered the same way. It cannot see a path assembled with no
// literal naming it; the bootstrap trace is what covered those, and a new one is caught only if its
// file also gains a literal. Product modules that read repo files at runtime (migrate.ts, loop.ts)
// are declared from the trace but not statically checked.
//
// Node built-ins only (path.matchesGlob, Node 22+; the repo pins Node 24 in .nvmrc).

import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export const PACKAGES = ["app/api", "app/web"];
export const READS_FILE = "scripts/verify-gate-reads.json";

const TEST_SIDE = /\.(test|testutil)\.[cm]?[jt]sx?$|(^|\/)(src\/testSetup|__fixtures__)\//;
const SOURCE = /\.[cm]?[jt]sx?$/;
export const READ_PRIMITIVE =
  /\b(readFileSync|readFile|readdirSync|readdir|opendirSync|createReadStream|copyFileSync|copyFile|cpSync|existsSync|statSync|lstatSync|spawnSync|spawn|execSync|execFileSync|execFile|fork)\s*\(|\?raw["'`]|import\.meta\.glob/;

export class SelectionError extends Error {}

/** `git status --porcelain -z --untracked-files=all` → [{ x, y, path, from }]. */
export function parsePorcelainZ(out) {
  const parts = out.split("\0");
  const entries = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p === "") continue;
    if (p.length < 4 || p[2] !== " ") throw new SelectionError(`unparseable git status entry ${JSON.stringify(p)}`);
    const e = { x: p[0], y: p[1], path: p.slice(3), from: null };
    if (e.x === "R" || e.x === "C" || e.y === "R" || e.y === "C") e.from = parts[++i] ?? null;
    entries.push(e);
  }
  return entries;
}

export function packageOf(file) {
  return PACKAGES.find((p) => file.startsWith(p + "/")) ?? null;
}

/** The setupFiles a vitest config names, as package-relative paths. Unreadable config: none. */
export function setupFilesOf(configText) {
  const m = /setupFiles\s*:\s*\[([^\]]*)\]/.exec(configText ?? "");
  if (!m) return [];
  return [...m[1].matchAll(/["'`]([^"'`]+)["'`]/g)].map((x) => x[1].replace(/^\.\//, ""));
}

/** Why `rel` (relative to its package) is shared by every test of the package, or null. */
export function sharedReason(rel, setupFiles = []) {
  if (/^package(-lock)?\.json$/.test(rel)) return `${rel} (dependencies)`;
  if (/^tsconfig[^/]*\.json$/.test(rel)) return `${rel} (compiler config)`;
  if (/^(vitest|vite)\.config\.[cm]?[jt]s$/.test(rel)) return `${rel} (test config)`;
  if (/^src\/testSetup\//.test(rel)) return `${rel} (test setup)`;
  if (setupFiles.includes(rel)) return `${rel} (a vitest setupFile)`;
  return null;
}

/** Load and validate the read declarations. Throws SelectionError when they cannot be trusted. */
export function parseReads(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw new SelectionError(`${READS_FILE} is not JSON: ${e.message}`);
  }
  const reads = doc?.reads;
  if (!reads || typeof reads !== "object" || Array.isArray(reads)) throw new SelectionError(`${READS_FILE} has no "reads" object`);
  for (const [mod, globs] of Object.entries(reads)) {
    // [] is a declaration too: the module reads only outside the repo (a tmp dir, a file it wrote).
    if (!Array.isArray(globs) || globs.some((g) => typeof g !== "string" || g === "")) {
      throw new SelectionError(`${READS_FILE}: "${mod}" must map to a list of globs`);
    }
  }
  return reads;
}

function matches(file, glob) {
  return path.matchesGlob(file, glob);
}

/** Declared readers whose globs match any of the changed files → Map<module, matched files>. */
export function readersOf(reads, changedFiles) {
  const out = new Map();
  for (const [mod, globs] of Object.entries(reads)) {
    const hit = changedFiles.filter((f) => globs.some((g) => matches(f, g)));
    if (hit.length) out.set(mod, hit);
  }
  return out;
}

/**
 * The plan for every package: { [pkg]: { tsc, vitest: "full" | "related" | "none", inputs, reasons, readers } }.
 * entries: parsePorcelainZ output. reads: the declarations, or a SelectionError when they failed.
 * staticProblems: { [pkg]: [{ file, problem }] }. setupFiles: { [pkg]: [...] }.
 */
export function plan({ entries, reads, staticProblems = {}, setupFiles = {} }) {
  const result = {};
  const changed = entries.flatMap((e) => (e.from ? [e.path, e.from] : [e.path]));
  const matched = reads instanceof Error ? new Map() : readersOf(reads, changed);
  for (const pkg of PACKAGES) {
    const own = entries.filter((e) => packageOf(e.path) === pkg || (e.from && packageOf(e.from) === pkg));
    const readers = [...matched].filter(([mod]) => packageOf(mod) === pkg);
    const p = { tsc: own.length > 0, vitest: "none", inputs: [], reasons: [], readers: Object.fromEntries(readers) };
    result[pkg] = p;
    if (own.length === 0 && readers.length === 0) continue;

    for (const e of own) {
      const rel = e.path.slice(pkg.length + 1);
      const why = packageOf(e.path) === pkg ? sharedReason(rel, setupFiles[pkg]) : null;
      if (why) p.reasons.push(`shared file changed: ${why}`);
      if (e.x === "D" || e.y === "D") p.reasons.push(`deleted: ${e.path}`);
      if (e.from) p.reasons.push(`renamed or copied: ${e.from} -> ${e.path}`);
      if (e.x === "U" || e.y === "U" || (e.x === "A" && e.y === "A") || (e.x === "D" && e.y === "D")) {
        p.reasons.push(`unmerged: ${e.path}`);
      }
    }
    if (reads instanceof Error) p.reasons.push(`read declarations unusable: ${reads.message}`);
    for (const s of staticProblems[pkg] ?? []) p.reasons.push(`undeclared read: ${s.file}: ${s.problem}`);
    if (p.reasons.length) {
      p.vitest = "full";
      continue;
    }

    const inputs = new Set();
    for (const e of own) {
      const rel = e.path.slice(pkg.length + 1);
      inputs.add(rel);
      const snap = /^(.*\/)__snapshots__\/(.+)\.snap$/.exec(rel);
      if (snap) inputs.add(snap[1] + snap[2]);
    }
    for (const [mod] of readers) inputs.add(mod.slice(pkg.length + 1));
    p.vitest = "related";
    p.inputs = [...inputs].sort();
  }
  return result;
}

// ── The static check ───────────────────────────────────────────────────────────────────────────

const IMPORT_SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bvi\.(?:mock|doMock|importActual|importMock)\s*\(\s*|^\s*import\s*)(["'`])([^"'`\n]+)\1/gm;
const LITERAL = /(["'`])((?:(?!\1)[^\\\n$]|\\.)*)\1/g;

function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** A relative import specifier → the repo-relative module it names, or null. */
function resolveModule(root, fromFile, spec) {
  if (!spec.startsWith(".")) return null;
  const base = path.join(path.dirname(path.join(root, fromFile)), spec.replace(/\?.*$/, ""));
  for (const cand of [base, ...[".ts", ".tsx", ".js", ".mjs", ".jsx"].map((x) => base + x), path.join(base, "index.ts")]) {
    if (isFile(cand)) return path.relative(root, cand);
  }
  return null;
}

/** A string literal → the repo-relative existing file or directory it names, or null. */
function resolveLiteral(root, file, pkg, lit) {
  if (lit.length > 200 || /\s|:\/\/|^node:|^@|^[./]*$/.test(lit) || lit.startsWith("/")) return null;
  const hasPathShape = /[./]/.test(lit);
  const bases = hasPathShape ? [path.dirname(file), pkg, ""] : [path.dirname(file)];
  for (const b of bases) {
    const rel = path.normalize(path.join(b, lit));
    if (rel.startsWith("..")) continue;
    const abs = path.join(root, rel);
    if (isFile(abs)) return { rel, dir: false };
    if (hasPathShape && isDir(abs)) return { rel, dir: true };
  }
  return null;
}

function covered(target, globs) {
  if (target.dir) return globs.some((g) => g === `${target.rel}/**` || g.startsWith(`${target.rel}/`) || matches(target.rel, g));
  return globs.some((g) => matches(target.rel, g));
}

/**
 * Every test-side file of `pkg` (repo-relative paths in `files`) that reads must declare what it
 * reads. Returns [{ file, problem }]. `textOf(rel)` reads a file (the working tree, so a new
 * untracked test is checked too).
 */
export function staticCheck({ root, pkg, files, reads, textOf }) {
  const problems = [];
  for (const file of files.filter((f) => packageOf(f) === pkg && TEST_SIDE.test(f) && SOURCE.test(f))) {
    const text = textOf(file);
    if (text === null) continue;
    const code = text
      .split("\n")
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join("\n");
    // Coverage: its own globs, plus those of any local module it imports (a helper doing the read).
    const specs = [];
    const helperGlobs = [];
    for (const m of code.matchAll(IMPORT_SPEC)) {
      specs.push(m[2]);
      const mod = resolveModule(root, file, m[2]);
      if (mod && reads[mod]) helperGlobs.push(...reads[mod]);
    }
    const prim = READ_PRIMITIVE.exec(code);
    // A file that reads must declare itself; one that only hands paths to a declared helper is
    // checked against the helper's globs.
    if (!prim && helperGlobs.length === 0) continue;
    const own = reads[file];
    if (prim && !own) {
      problems.push({ file, problem: `reads files (${prim[0].replace(/\s*\($/, "")}) but has no entry in ${READS_FILE}` });
      continue;
    }
    const globs = [...(own ?? []), ...helperGlobs];
    const body = code.replace(IMPORT_SPEC, "");
    const missing = new Set();
    for (const spec of specs.filter((s) => s.endsWith("?raw"))) {
      const t = resolveLiteral(root, file, pkg, spec.replace(/\?raw$/, ""));
      if (t && !covered(t, globs)) missing.add(t.rel);
    }
    for (const m of body.matchAll(LITERAL)) {
      const t = resolveLiteral(root, file, pkg, m[2]);
      if (!t || t.rel === file) continue;
      if (!t.dir && SOURCE.test(t.rel) && !/readFileSync|readFile\b|createReadStream/.test(code)) continue;
      if (!covered(t, globs)) missing.add(t.dir ? `${t.rel}/` : t.rel);
    }
    for (const t of [...missing].sort()) problems.push({ file, problem: `names ${t}, which none of its declared globs cover` });
  }
  return problems;
}

/** Load the declarations from the repo, or the SelectionError explaining why not. */
export function loadReads(root) {
  const p = path.join(root, READS_FILE);
  if (!existsSync(p)) return new SelectionError(`${READS_FILE} is missing`);
  try {
    return parseReads(readFileSync(p, "utf8"));
  } catch (e) {
    if (e instanceof SelectionError) return e;
    return new SelectionError(`${READS_FILE}: ${e.message}`);
  }
}
