// guards: integrity
// Controls for scripts/verify-gate-select.mjs: which tests the Stop-hook gate runs for a change.
// Each case asserts the plan AND the reason, so a full suite chosen for the wrong reason is not a pass.
//   node --test scripts/verify-gate-select.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parsePorcelainZ,
  parseReads,
  plan,
  readersOf,
  setupFilesOf,
  sharedReason,
  staticCheck,
  loadReads,
  SelectionError,
} from "./verify-gate-select.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const mod = (p) => ({ x: " ", y: "M", path: p, from: null });
const READS = {
  "app/web/src/colourContrast.test.ts": ["app/web/src/styles.css"],
  "app/web/src/styleRules.testutil.ts": ["app/web/src/font.css", "app/web/src/styles.css"],
  "app/web/src/identifiers.guard.test.tsx": ["app/web/src/**"],
  "app/api/src/db/migrate.ts": ["app/api/src/db/migrations/**"],
  "app/api/src/x.test.ts": [],
};

test("P1: porcelain -z parsing, renames carry their source", () => {
  const e = parsePorcelainZ(" M app/web/src/a.ts\0?? app/web/src/new dir/b.ts\0R  app/api/src/new.ts\0app/api/src/old.ts\0D  app/api/src/gone.ts\0");
  assert.deepEqual(e, [
    { x: " ", y: "M", path: "app/web/src/a.ts", from: null },
    { x: "?", y: "?", path: "app/web/src/new dir/b.ts", from: null },
    { x: "R", y: " ", path: "app/api/src/new.ts", from: "app/api/src/old.ts" },
    { x: "D", y: " ", path: "app/api/src/gone.ts", from: null },
  ]);
  assert.throws(() => parsePorcelainZ("garbage\0"), SelectionError);
});

test("S1 (one-file change): only that file and the readers declaring it", () => {
  const p = plan({ entries: [mod("app/web/src/components/Pill.tsx")], reads: READS });
  assert.deepEqual(p["app/web"], {
    tsc: true,
    vitest: "related",
    inputs: ["src/components/Pill.tsx", "src/identifiers.guard.test.tsx"],
    reasons: [],
    readers: { "app/web/src/identifiers.guard.test.tsx": ["app/web/src/components/Pill.tsx"] },
  });
  assert.deepEqual(p["app/api"], { tsc: false, vitest: "none", inputs: [], reasons: [], readers: {} });
});

test("S2 (shared file): each shared file runs the full suite, and names why", () => {
  const cases = {
    "app/web/package.json": "dependencies",
    "app/web/package-lock.json": "dependencies",
    "app/web/tsconfig.json": "compiler config",
    "app/web/tsconfig.node.json": "compiler config",
    "app/web/vitest.config.ts": "test config",
    "app/web/vite.config.ts": "test config",
    "app/web/src/testSetup/networkGuard.ts": "test setup",
    "app/api/src/setup/extra.ts": "a vitest setupFile",
  };
  for (const [file, why] of Object.entries(cases)) {
    const pkg = file.startsWith("app/api") ? "app/api" : "app/web";
    const p = plan({ entries: [mod(file)], reads: READS, setupFiles: { "app/api": ["src/setup/extra.ts"], "app/web": [] } })[pkg];
    assert.equal(p.vitest, "full", file);
    assert.match(p.reasons.join("\n"), new RegExp(`shared file changed: .*\\(${why}\\)`), file);
  }
});

test("S2b: a non-shared look-alike stays related", () => {
  for (const file of ["app/web/src/package.json.ts", "app/web/src/tsconfig.ts", "app/web/src/vitest.config.helper.ts"]) {
    assert.equal(plan({ entries: [mod(file)], reads: READS })["app/web"].vitest, "related", file);
  }
});

test("S3 (a read file): a readFileSync'd file reruns its readers, and a helper's importers via the helper", () => {
  const p = plan({ entries: [mod("app/web/src/styles.css")], reads: READS })["app/web"];
  assert.equal(p.vitest, "related");
  assert.deepEqual(p.inputs, ["src/colourContrast.test.ts", "src/identifiers.guard.test.tsx", "src/styleRules.testutil.ts", "src/styles.css"]);
});

test("S4 (seeded, outside the import graph): a migration .sql reruns migrate.ts's importers", () => {
  const p = plan({ entries: [{ x: "?", y: "?", path: "app/api/src/db/migrations/099_new.sql", from: null }], reads: READS })["app/api"];
  assert.equal(p.vitest, "related");
  assert.deepEqual(p.inputs, ["src/db/migrate.ts", "src/db/migrations/099_new.sql"]);
});

test("S5: a changed snapshot reruns its test", () => {
  const p = plan({ entries: [mod("app/web/src/pages/__snapshots__/Foo.states.test.tsx.snap")], reads: READS })["app/web"];
  // identifiers.guard declares src/**, so it rides along with any src change.
  assert.deepEqual(p.inputs, ["src/identifiers.guard.test.tsx", "src/pages/Foo.states.test.tsx", "src/pages/__snapshots__/Foo.states.test.tsx.snap"]);
});

test("S6: deleted, renamed and unmerged files fail closed to the full suite", () => {
  const del = plan({ entries: [{ x: " ", y: "D", path: "app/web/src/a.ts", from: null }], reads: READS })["app/web"];
  assert.equal(del.vitest, "full");
  assert.match(del.reasons[0], /^deleted: app\/web\/src\/a\.ts$/);
  const ren = plan({ entries: [{ x: "R", y: " ", path: "app/web/src/b.ts", from: "app/web/src/a.ts" }], reads: READS })["app/web"];
  assert.equal(ren.vitest, "full");
  assert.match(ren.reasons.join("\n"), /renamed or copied: app\/web\/src\/a\.ts -> app\/web\/src\/b\.ts/);
  const un = plan({ entries: [{ x: "U", y: "U", path: "app/web/src/a.ts", from: null }], reads: READS })["app/web"];
  assert.equal(un.vitest, "full");
  assert.match(un.reasons.join("\n"), /unmerged/);
});

test("S7: unusable declarations and undeclared reads fail closed to the full suite", () => {
  const bad = plan({ entries: [mod("app/web/src/a.ts")], reads: new SelectionError("broken") })["app/web"];
  assert.equal(bad.vitest, "full");
  assert.match(bad.reasons[0], /read declarations unusable: broken/);
  const und = plan({
    entries: [mod("app/web/src/a.ts")],
    reads: READS,
    staticProblems: { "app/web": [{ file: "app/web/src/z.test.ts", problem: "no entry" }] },
  })["app/web"];
  assert.equal(und.vitest, "full");
  assert.match(und.reasons[0], /undeclared read: app\/web\/src\/z\.test\.ts: no entry/);
  // The other side is not widened by it.
  const api = plan({ entries: [mod("app/api/src/a.ts")], reads: READS, staticProblems: { "app/web": [{ file: "x", problem: "y" }] } });
  assert.equal(api["app/api"].vitest, "related");
});

test("S8: a clean side holding a declared reader of the other side's change runs vitest, not tsc", () => {
  const reads = { ...READS, "app/api/src/contract.test.ts": ["app/web/src/api/types.ts"] };
  const p = plan({ entries: [mod("app/web/src/api/types.ts")], reads });
  assert.deepEqual(p["app/api"], {
    tsc: false,
    vitest: "related",
    inputs: ["src/contract.test.ts"],
    reasons: [],
    readers: { "app/api/src/contract.test.ts": ["app/web/src/api/types.ts"] },
  });
});

test("R1: readersOf matches globs, including ** across directories", () => {
  const m = readersOf(READS, ["app/web/src/a/b/c.tsx", "app/api/src/db/migrations/001.sql"]);
  assert.deepEqual([...m.keys()].sort(), ["app/api/src/db/migrate.ts", "app/web/src/identifiers.guard.test.tsx"]);
});

test("D1: declarations parse; malformed ones throw SelectionError", () => {
  assert.deepEqual(parseReads('{"reads":{"a":["b"],"c":[]}}'), { a: ["b"], c: [] });
  for (const bad of ["nope", "{}", '{"reads":[]}', '{"reads":{"a":"b"}}', '{"reads":{"a":[""]}}', '{"reads":{"a":[1]}}']) {
    assert.throws(() => parseReads(bad), SelectionError, bad);
  }
});

test("D2: the committed declarations load", () => {
  const reads = loadReads(ROOT);
  assert.ok(!(reads instanceof Error), String(reads));
  assert.ok(Object.keys(reads).length > 50);
});

test("U1: setupFiles are read from the vitest config text", () => {
  assert.deepEqual(setupFilesOf('test: { setupFiles: ["src/testSetup/networkGuard.ts", "./src/b.ts"], }'), ["src/testSetup/networkGuard.ts", "src/b.ts"]);
  assert.deepEqual(setupFilesOf("test: {}"), []);
  assert.equal(sharedReason("src/x.ts"), null);
});

// ── The static check, on a throwaway tree ─────────────────────────────────────────────────────

function tree(files) {
  const root = mkdtempSync(path.join(tmpdir(), "vgs-"));
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    writeFileSync(path.join(root, p), text);
  }
  const textOf = (f) => {
    try {
      return readFileSync(path.join(root, f), "utf8");
    } catch {
      return null;
    }
  };
  return { root, files: Object.keys(files), textOf, done: () => rmSync(root, { recursive: true, force: true }) };
}

const READER = 'import { readFileSync } from "node:fs";\nconst css = readFileSync(join(__dirname, "styles.css"), "utf8");\n';

test("T1: a test that reads with no declaration is a problem", () => {
  const t = tree({ "app/web/src/styles.css": "", "app/web/src/a.test.ts": READER });
  try {
    const probs = staticCheck({ root: t.root, pkg: "app/web", files: t.files, reads: {}, textOf: t.textOf });
    assert.deepEqual(probs.map((p) => p.file), ["app/web/src/a.test.ts"]);
    assert.match(probs[0].problem, /^reads files \(readFileSync\) but has no entry in scripts\/verify-gate-reads\.json$/);
  } finally {
    t.done();
  }
});

test("T2: a declaration that misses a named file is a problem; one covering it is not", () => {
  const t = tree({ "app/web/src/styles.css": "", "app/web/src/font.css": "", "app/web/src/a.test.ts": READER });
  try {
    const miss = staticCheck({ root: t.root, pkg: "app/web", files: t.files, reads: { "app/web/src/a.test.ts": ["app/web/src/font.css"] }, textOf: t.textOf });
    assert.deepEqual(miss, [{ file: "app/web/src/a.test.ts", problem: "names app/web/src/styles.css, which none of its declared globs cover" }]);
    const ok = staticCheck({ root: t.root, pkg: "app/web", files: t.files, reads: { "app/web/src/a.test.ts": ["app/web/src/*.css"] }, textOf: t.textOf });
    assert.deepEqual(ok, []);
  } finally {
    t.done();
  }
});

test("T3: a ?raw import must be declared and covered", () => {
  const t = tree({ "app/web/src/styles.css": "", "app/web/src/a.test.ts": 'import css from "./styles.css?raw";\nexpect(css).toBe("");\n' });
  try {
    const none = staticCheck({ root: t.root, pkg: "app/web", files: t.files, reads: {}, textOf: t.textOf });
    assert.match(none[0]?.problem ?? "", /has no entry/);
    const miss = staticCheck({ root: t.root, pkg: "app/web", files: t.files, reads: { "app/web/src/a.test.ts": [] }, textOf: t.textOf });
    assert.deepEqual(miss.map((p) => p.problem), ["names app/web/src/styles.css, which none of its declared globs cover"]);
  } finally {
    t.done();
  }
});

test("T4: a walked directory literal needs a glob under it", () => {
  const src = 'import { readdirSync } from "node:fs";\nfor (const f of readdirSync(join(ROOT, "src/db/migrations"))) {}\n';
  const t = tree({ "app/api/src/db/migrations/001.sql": "", "app/api/src/m.test.ts": src });
  try {
    const miss = staticCheck({ root: t.root, pkg: "app/api", files: t.files, reads: { "app/api/src/m.test.ts": [] }, textOf: t.textOf });
    assert.deepEqual(miss.map((p) => p.problem), ["names app/api/src/db/migrations/, which none of its declared globs cover"]);
    const ok = staticCheck({ root: t.root, pkg: "app/api", files: t.files, reads: { "app/api/src/m.test.ts": ["app/api/src/db/migrations/**"] }, textOf: t.textOf });
    assert.deepEqual(ok, []);
  } finally {
    t.done();
  }
});

test("T5: a helper's declared reads cover the literals its importer passes it", () => {
  const t = tree({
    "app/web/src/styles.css": "",
    "app/web/src/rules.testutil.ts": 'export const cssRules = (f) => readFileSync(f, "utf8");\n',
    // No fs call of its own: it hands a path to the helper, so no entry of its own is needed.
    "app/web/src/a.test.ts": 'import { cssRules } from "./rules.testutil";\ncssRules("src/styles.css");\n',
  });
  try {
    const reads = { "app/web/src/rules.testutil.ts": ["app/web/src/styles.css"] };
    assert.deepEqual(staticCheck({ root: t.root, pkg: "app/web", files: t.files, reads, textOf: t.textOf }), []);
    const missed = { "app/web/src/rules.testutil.ts": ["app/web/src/other.css"] };
    assert.deepEqual(staticCheck({ root: t.root, pkg: "app/web", files: t.files, reads: missed, textOf: t.textOf }), [
      { file: "app/web/src/a.test.ts", problem: "names app/web/src/styles.css, which none of its declared globs cover" },
    ]);
  } finally {
    t.done();
  }
});

test("T5b: a __fixtures__ helper that reads is a reader: undeclared it is a problem, declared it speaks for its importers", () => {
  const t = tree({
    "app/api/src/db/migrations/039.sql": "",
    "app/api/src/x/__fixtures__/gates.ts": 'const MIG = (f) => fs.readFileSync(path.join(__dirname, "../../db/migrations", f), "utf8");\nMIG("039.sql");\n',
    "app/api/src/x/a.test.ts": 'import { gates } from "./__fixtures__/gates";\n',
  });
  try {
    const probs = staticCheck({ root: t.root, pkg: "app/api", files: t.files, reads: {}, textOf: t.textOf });
    assert.deepEqual(probs.map((p) => p.file), ["app/api/src/x/__fixtures__/gates.ts"]);
    const reads = { "app/api/src/x/__fixtures__/gates.ts": ["app/api/src/db/migrations/039.sql"] };
    assert.deepEqual(staticCheck({ root: t.root, pkg: "app/api", files: t.files, reads, textOf: t.textOf }), []);
  } finally {
    t.done();
  }
});

test("T6: subprocess and copy calls count as reads; imports, comments and non-readers do not", () => {
  const t = tree({
    "app/api/src/fixture.test.ts": "",
    "app/api/src/s.test.ts": 'const r = spawnSync(process.execPath, [VITEST, "run", "src/fixture.test.ts"]);\n',
    "app/api/src/c.test.ts": 'fs.copyFileSync(path.join(__dirname, "fixture.test.ts"), tmp);\n',
    "app/api/src/plain.test.ts": 'import { x } from "./fixture.test";\n// readFileSync("fixture.test.ts")\nconst s = "fixture.test.ts";\n',
  });
  try {
    const probs = staticCheck({ root: t.root, pkg: "app/api", files: t.files, reads: {}, textOf: t.textOf });
    assert.deepEqual(probs.map((p) => p.file).sort(), ["app/api/src/c.test.ts", "app/api/src/s.test.ts"]);
  } finally {
    t.done();
  }
});

test("T7: the real tree passes its own static check (the committed declarations are complete)", () => {
  const files = listRepo();
  const reads = loadReads(ROOT);
  const textOf = (f) => {
    try {
      return readFileSync(path.join(ROOT, f), "utf8");
    } catch {
      return null;
    }
  };
  for (const pkg of ["app/api", "app/web"]) {
    assert.deepEqual(staticCheck({ root: ROOT, pkg, files, reads, textOf }), [], pkg);
  }
});

function listRepo() {
  const r = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "app/api", "app/web"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.split("\0").filter(Boolean);
}
