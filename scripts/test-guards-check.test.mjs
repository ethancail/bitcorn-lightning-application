// guards: integrity
// Fixture PR diffs for scripts/test-guards-check.mjs: each case builds a throwaway git repo with a base
// commit and a PR commit, runs the checker exactly as CI does, and asserts the exit code AND the reason,
// so a red for the wrong reason does not count as a catch.
//   node --test scripts/test-guards-check.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { addedLineNumbers, forbiddenReads, main, parseHeader, parseKeys, KEYS_DOC, FROZEN_FILE } from "./test-guards-check.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DOC = readFileSync(join(ROOT, KEYS_DOC), "utf8");
const KEYS = parseKeys(DOC);

function sh(cwd, ...args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function put(dir, files) {
  for (const [p, text] of Object.entries(files)) {
    if (text === null) {
      rmSync(join(dir, p));
      continue;
    }
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
}

// This file is itself a test file the "Test guards" job scans. Its fixtures hold the snapshot matcher,
// styleRules.testutil and .css names literally, as strings: data, which the checker must pass.

const FROZEN_HEAD = "# frozen\n";
const OLD = "app/web/src/old.test.tsx";
const OLD2 = "app/api/src/old2.test.ts";
const OLD_TEXT = 'import { it } from "vitest";\nit("old", () => {\n  expect(x()).toMatchSnapshot();\n});\n';
const OLD2_TEXT = 'it("old2", () => {});\n';

/**
 * A repo whose base has the doc, two untagged frozen tests and the frozen list; then a PR commit of
 * `pr` (path -> text, null deletes). Returns the checker's exit code and output.
 */
function run(pr, { base = {}, labels, baseAfter, noFrozenAtBase, mainArgs } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tgc-"));
  try {
    sh(dir, "init", "-q", "-b", "develop");
    sh(dir, "config", "user.email", "t@example.invalid");
    sh(dir, "config", "user.name", "t");
    sh(dir, "config", "commit.gpgsign", "false");
    put(dir, {
      [KEYS_DOC]: DOC,
      [OLD]: OLD_TEXT,
      [OLD2]: OLD2_TEXT,
      ...(noFrozenAtBase ? {} : { [FROZEN_FILE]: `${FROZEN_HEAD}${OLD2}\n${OLD}\n` }),
      ...base,
    });
    sh(dir, "add", "-A");
    sh(dir, "commit", "-q", "-m", "base");
    sh(dir, "checkout", "-q", "-b", "pr");
    put(dir, pr);
    sh(dir, "add", "-A");
    sh(dir, "commit", "-q", "--allow-empty", "-m", "pr");
    if (baseAfter) {
      sh(dir, "checkout", "-q", "develop");
      put(dir, baseAfter);
      sh(dir, "add", "-A");
      sh(dir, "commit", "-q", "-m", "base moves on");
    }
    const lines = [];
    const args = mainArgs ?? ["--base", "develop", "--head", "pr", ...(labels ? ["--labels-json", JSON.stringify(labels)] : [])];
    const code = main(args, dir, (l) => lines.push(l));
    return { code, out: lines.join("\n") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const tagged = (keys, body = 'it("x", () => {});\n') => `// guards: ${keys}\n${body}`;
const errors = (out) => out.split("\n").filter((l) => l.startsWith("::error::"));

test("K1: the doc's key list is exactly the ruled keys (2026-12-03, logic added 2026-12-18)", () => {
  assert.deepEqual(KEYS, ["money", "trust", "integrity", "protocol", "consent-text", "logic"]);
});

test("K2: only rows between the markers are keys; markers with no rows cannot run", () => {
  const doc = "| `outside` | x |\n<!-- guard-keys:start -->\n| `money` | x |\n<!-- guard-keys:end -->\n| `after` | x |\n";
  assert.deepEqual(parseKeys(doc), ["money"]);
  assert.throws(() => parseKeys("<!-- guard-keys:start -->\n| Key |\n<!-- guard-keys:end -->\n"), /no keys between/);
  assert.throws(() => parseKeys("<!-- guard-keys:end -->\n<!-- guard-keys:start -->\n"), /markers are missing/);
});

test("H: header parsing", () => {
  assert.deepEqual(parseHeader("// guards: money, trust\nx", KEYS), { tagged: true, keys: ["money", "trust"] });
  assert.deepEqual(parseHeader("// guards: money,trust\r\nx", KEYS), { tagged: true, keys: ["money", "trust"] });
  assert.deepEqual(parseHeader("import x\n// guards: money\n", KEYS), { tagged: false });
  assert.match(parseHeader("// guards: copy\n", KEYS).problem, /unknown key\(s\) copy/);
  assert.match(parseHeader("//guards: money\n", KEYS).problem, /malformed/);
  assert.match(parseHeader("// Guards: money\n", KEYS).problem, /malformed/);
  assert.match(parseHeader("// guards: money,\n", KEYS).problem, /empty key/);
  assert.match(parseHeader("// guards: \n", KEYS).problem, /empty key/);
  assert.match(parseHeader("// guards: money, money\n", KEYS).problem, /repeats/);
});

test("G0 (green control): a PR adding a tagged test passes", () => {
  const r = run({ "app/api/src/new.test.ts": tagged("money") });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /test files added or modified: 1/);
  assert.match(r.out, /no violations/);
});

test("G0b (green control): a PR touching no test passes", () => {
  const r = run({ "app/api/src/x.ts": "export const x = 1;\n" });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /test files added or modified: 0/);
});

test("C1: an added untagged test is red", () => {
  const r = run({ "app/api/src/new.test.ts": 'it("x", () => {});\n' });
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(errors(r.out), ['::error::app/api/src/new.test.ts: added or modified without a "// guards: <key>" first line']);
});

test("C2: an unknown key is red", () => {
  const r = run({ "app/api/src/new.test.ts": tagged("money, layout") });
  assert.equal(r.code, 1, r.out);
  assert.match(errors(r.out).join("\n"), /new\.test\.ts: unknown key\(s\) layout/);
});

test("C3: the header must be the first line", () => {
  const r = run({ "app/api/src/new.test.ts": `import x from "y";\n// guards: money\n` });
  assert.equal(r.code, 1, r.out);
  assert.match(errors(r.out).join("\n"), /new\.test\.ts: added or modified without/);
});

test("C4: modifying a frozen untagged file without tagging it is red", () => {
  const r = run({ [OLD2]: OLD2_TEXT + 'it("more", () => {});\n' });
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(errors(r.out), [`::error::${OLD2}: added or modified without a "// guards: <key>" first line`]);
});

test("C5: tagging a frozen file but leaving its frozen line is red", () => {
  const r = run({ [OLD2]: tagged("trust", OLD2_TEXT) });
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(errors(r.out), [`::error::${FROZEN_FILE}: lists ${OLD2}, which is now tagged; remove the line`]);
});

test("G1 (green control): tagging a frozen file and removing its line passes", () => {
  const r = run({ [OLD2]: tagged("trust", OLD2_TEXT), [FROZEN_FILE]: `${FROZEN_HEAD}${OLD}\n` });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /frozen: 2 at base, 1 here/);
});

test("C6: a new snapshot assertion in a file not tagged consent-text is red", () => {
  const r = run({ "app/web/src/a.test.tsx": tagged("money", "it('x', () => { expect(r).toMatchSnapshot(); });\n") });
  assert.equal(r.code, 1, r.out);
  assert.match(errors(r.out).join("\n"), /a\.test\.tsx: new snapshot in a file not tagged consent-text/);
});

test("G2 (green control): the same snapshot in a consent-text file passes", () => {
  const r = run({ "app/web/src/a.test.tsx": tagged("money, consent-text", "expect(r).toMatchSnapshot();\n") });
  assert.equal(r.code, 0, r.out);
});

test("C7: a new styleRules.testutil import in a file not tagged consent-text is red", () => {
  const r = run({ "app/web/src/a.test.ts": tagged("trust", 'import { declsFor } from "./styleRules.testutil";\n') });
  assert.equal(r.code, 1, r.out);
  assert.match(errors(r.out).join("\n"), /new styleRules\.testutil import/);
});

test("C8: a new readFileSync of a .css file is red, and so is a ?raw import", () => {
  for (const line of ['const css = readFileSync(join(__dirname, "styles.css"), "utf8");', "import css from './styles.css?raw';"]) {
    const r = run({ "app/web/src/a.test.ts": tagged("protocol", `${line}\n`) });
    assert.equal(r.code, 1, `${line}\n${r.out}`);
    assert.match(errors(r.out).join("\n"), /new \.css read/);
  }
});

test("G3 (green control): a .css-like word that names no .css file passes", () => {
  const r = run({ "app/web/src/a.test.ts": tagged("protocol", 'const cls = "card.cssless";\nconst ok = readFileSync("x.json");\n') });
  assert.equal(r.code, 0, r.out);
});

test("C9: the whole of a touched file counts — an old snapshot is red, unless the file is consent-text (ruled 2026-12-09)", () => {
  const touch = (keys) =>
    run({
      [OLD]: tagged(keys, OLD_TEXT + 'it("y", () => {});\n'),
      [FROZEN_FILE]: `${FROZEN_HEAD}${OLD2}\n`,
    });
  const r = touch("money");
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(errors(r.out), [`::error::${OLD}: old snapshot in a file not tagged consent-text: expect(x()).toMatchSnapshot();`]);
  assert.equal(touch("money, consent-text").code, 0);
});

test("G5 (green control): comments are not scanned", () => {
  const body = '// import css from "./styles.css?raw"; expect(r).toMatchSnapshot();\n/* readFileSync("styles.css") */\nconst x = 1; // require("./styleRules.testutil")\n';
  const r = run({ "app/web/src/a.test.ts": tagged("money", body) });
  assert.equal(r.code, 0, r.out);
});

// --- Data, not reads. The rules below are checked on forbiddenReads, the lowest layer that sees them;
// D1 and U1 also run end to end, since the release range turned on them.

const everyLine = (text) => new Set(text.split("\n").map((_, i) => i + 1));
const kindsOf = (text, added = everyLine(text)) => forbiddenReads(text, added).map((h) => h.kind);

// The strings the old line scan read as CSS tests (scripts/verify-gate-select.test.mjs, #466), and
// more like them: every one sits in an array, an object, a fixture text, a regex or a non-read call.
const DATA = [
  "const READS = {",
  '  "app/web/src/colourContrast.test.ts": ["app/web/src/styles.css"],',
  '  "app/web/src/styleRules.testutil.ts": ["app/web/src/font.css", "app/web/src/styles.css?raw"],',
  "};",
  'const p = plan({ entries: [mod("app/web/src/styles.css")], reads: READS });',
  "const READER = 'import { readFileSync } from \"node:fs\";\\nconst css = readFileSync(join(__dirname, \"styles.css\"), \"utf8\");\\n';",
  'const RAW = `import css from "./styles.css?raw";\\nexpect(css).toMatchSnapshot();\\n`;',
  'const t = tree({ "app/web/src/styles.css": "", "app/web/src/a.test.ts": READER, [`${dir}/styleRules.testutil.ts`]: "" });',
  'const matcher = "toMatchSnapshot";',
  "const re = /styles\\.css|styleRules\\.testutil/;",
  'const own = readFileSync("app/web/src/styleRules.testutil.ts", "utf8");',
  'const title = describe("no face is named outside font.css", () => {});',
  'const offenders = walk(SRC, (n) => n.endsWith(".css"));',
  "const C = () => <>{children}</>;",
  "",
].join("\n");

test("D1 (green control): the strings held only as data pass, end to end", () => {
  assert.deepEqual(forbiddenReads(DATA, everyLine(DATA)), []);
  const r = run({ "scripts/data.test.mjs": tagged("integrity", DATA) });
  assert.equal(r.code, 0, r.out);
});

test("R1: importing styleRules.testutil is a read, in every import form", () => {
  for (const line of [
    'import { declsFor } from "./styleRules.testutil";',
    "import '../styleRules.testutil.ts';",
    'export { declsFor } from "../styleRules.testutil";',
    'const s = require("./styleRules.testutil");',
    'const s = await import("./styleRules.testutil");',
  ]) {
    assert.deepEqual(kindsOf(line), ["styleRules.testutil import"], line);
  }
});

test("R2: importing a .css file is a read, ?raw included, in every import form", () => {
  for (const line of [
    'import "./styles.css";',
    'import css from "./styles.css?raw";',
    'const css = require("./styles.css");',
    "const css = await import(`./${name}.css`);",
    'const s = `${require("./styles.css")}`;',
  ]) {
    assert.deepEqual(kindsOf(line), [".css read"], line);
  }
});

test("R3: an fs read whose argument names a .css file is a read", () => {
  for (const text of [
    'const css = readFileSync(join(__dirname, "styles.css"), "utf8");',
    'const css = await fs.promises.readFile(`${dir}/font.css`, "utf8");',
    'const s = createReadStream(new URL("./styles.css", import.meta.url));',
    'const fd = openSync("styles.css");',
    'const css = readFileSync(\n  "styles.css",\n  "utf8",\n);',
  ]) {
    assert.deepEqual(kindsOf(text), [".css read"], text);
  }
});

test("R5: a helper read of a .css file is a read: read*, *css*, join and resolve calls", () => {
  for (const text of [
    // starts with "read" (logoTheme, fonts.guard)
    'style.textContent = read("styles.css");',
    "const raw = readCss(`font.css`);",
    // contains "css"
    'const rules = cssRules("src/styles.css");',
    'const sheet = loadCSS("./font.css");',
    // join (colourContrast, rootSize)
    'export function pairings(file = join(__dirname, "styles.css")) {}',
    'const f = path.join(dir, "planted.css");',
    // resolve
    'const f = resolve(__dirname, "../styles.css");',
    'const f = path.resolve("font.css");',
  ]) {
    assert.deepEqual(kindsOf(text), [".css read"], text);
  }
  // fonts.guard's form: one string inside two read calls is one read.
  assert.deepEqual(kindsOf('const hits = facesNamed(read(join(SRC, "font.css")));'), [".css read"]);
  // A styleRules.testutil string in a helper read is not an import.
  assert.deepEqual(kindsOf('const src = read("styleRules.testutil.ts");'), []);
});

test("R4: a snapshot matcher named in code is a read, every matcher", () => {
  for (const line of [
    "expect(r).toMatchSnapshot();",
    "expect(r).toMatchInlineSnapshot(`x`);",
    "await expect(r).toMatchFileSnapshot('f');",
    "expect(f).toThrowErrorMatchingSnapshot();",
    "expect(f).toThrowErrorMatchingInlineSnapshot();",
  ]) {
    assert.deepEqual(kindsOf(line), ["snapshot"], line);
  }
});

test("A1: a read counts when its string's line or its loader's line is added, not otherwise", () => {
  const text = 'it("x", () => {});\nconst css = readFileSync(\n  "styles.css",\n);\n';
  assert.deepEqual(kindsOf(text, new Set([1])), []);
  assert.deepEqual(kindsOf(text, new Set([2])), [".css read"]);
  assert.deepEqual(kindsOf(text, new Set([3])), [".css read"]);
  const diff = "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,0 +2,2 @@\n+a\n+b\n@@ -5 +7 @@\n-c\n+d\n\\ No newline at end of file\n";
  assert.deepEqual([...addedLineNumbers(diff)], [2, 3, 7]);
});

test("U1: a file the checker cannot parse counts every match as a read, end to end", () => {
  for (const text of [
    'const d = ["styles.css"];\nconst s = \'unterminated;\n',
    'const d = ["styles.css"];\nfoo(];\n',
    'const d = ["styles.css"];\nconst x = `open template\n',
  ]) {
    const hits = forbiddenReads(text, everyLine(text));
    assert.deepEqual(hits.map((h) => h.kind), [".css read"], text);
    assert.ok(hits[0].unparsed, text);
  }
  const r = run({ "app/web/src/a.test.ts": tagged("money", 'const d = ["styles.css"];\nconst s = \'unterminated;\n') });
  assert.equal(r.code, 1, r.out);
  assert.match(errors(r.out).join("\n"), /new \.css read .*could not parse the file — unterminated string on line 3 — so every match counts/);
});

test("C9: adding a path to the frozen file is red, even for an untagged file listed there", () => {
  const r = run({ "app/api/src/new.test.ts": OLD2_TEXT, [FROZEN_FILE]: `${FROZEN_HEAD}app/api/src/new.test.ts\n${OLD2}\n${OLD}\n` });
  assert.equal(r.code, 1, r.out);
  const e = errors(r.out).join("\n");
  assert.match(e, /adds app\/api\/src\/new\.test\.ts; the frozen file may only shrink/);
  assert.match(e, /new\.test\.ts: added or modified without/);
});

test("C10: deleting a frozen test without removing its line is red", () => {
  const r = run({ [OLD2]: null });
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(errors(r.out), [`::error::${FROZEN_FILE}: lists ${OLD2}, which is not a test file here (deleted or renamed); remove the line`]);
});

test("G6 (green control): deleting a frozen test and its line passes", () => {
  const r = run({ [OLD2]: null, [FROZEN_FILE]: `${FROZEN_HEAD}${OLD}\n` });
  assert.equal(r.code, 0, r.out);
});

test("C11: removing a line from the frozen file while the file stays untagged is red", () => {
  const r = run({ [FROZEN_FILE]: `${FROZEN_HEAD}${OLD}\n` });
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(errors(r.out), [`::error::${OLD2}: untagged and not in ${FROZEN_FILE}`]);
});

test("C12: renaming a frozen untagged file is red twice: the new path is untagged, the old line is stale", () => {
  const r = run({ [OLD2]: null, "app/api/src/moved.test.ts": OLD2_TEXT });
  assert.equal(r.code, 1, r.out);
  const e = errors(r.out).join("\n");
  assert.match(e, /moved\.test\.ts: added or modified without/);
  assert.match(e, /lists app\/api\/src\/old2\.test\.ts, which is not a test file here/);
});

test("C13: a duplicate frozen line is red", () => {
  const r = run({ [FROZEN_FILE]: `${FROZEN_HEAD}${OLD2}\n${OLD}\n${OLD}\n` });
  assert.equal(r.code, 1, r.out);
  assert.match(errors(r.out).join("\n"), /lists app\/web\/src\/old\.test\.tsx twice/);
});

test("C14: .spec, .mjs and scripts/ test files are test files too", () => {
  for (const p of ["app/web/src/a.spec.ts", "scripts/a.test.mjs", "cloudflare-worker/tests/a.test.ts"]) {
    const r = run({ [p]: "x\n" });
    assert.equal(r.code, 1, `${p}\n${r.out}`);
    assert.match(errors(r.out).join("\n"), new RegExp(`${p.replace(/[.]/g, "\\.")}: added or modified without`));
  }
});

test("L1: the tests-unguarded-ok label passes the job but lists every violation", () => {
  const r = run({ "app/api/src/new.test.ts": "x\n", "app/web/src/a.test.ts": tagged("money", "expect(r).toMatchSnapshot();\n") }, { labels: ["bug", "tests-unguarded-ok"] });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(errors(r.out), []);
  assert.match(r.out, /::warning::app\/api\/src\/new\.test\.ts: added or modified without/);
  assert.match(r.out, /::warning::app\/web\/src\/a\.test\.ts: new snapshot/);
  assert.match(r.out, /2 violation\(s\) passed under the tests-unguarded-ok label/);
});

test("L2: another label does not pass it", () => {
  const r = run({ "app/api/src/new.test.ts": "x\n" }, { labels: ["allow-same-tag-republish"] });
  assert.equal(r.code, 1, r.out);
});

test("L3: a file merged under the label is inherited by later PRs as a note, not a red", () => {
  // The base already carries an untagged, unfrozen test (a labelled merge); this PR does not touch it.
  const r = run({ "app/api/src/x.ts": "1\n" }, { base: { "app/api/src/labelled.test.ts": "x\n" } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /inherited from the base, not this PR's: app\/api\/src\/labelled\.test\.ts: untagged and not in/);
});

test("G7 (green control): a REMOVED snapshot line is not a new one", () => {
  const r = run({
    [OLD]: tagged("money", 'import { it } from "vitest";\n'),
    [FROZEN_FILE]: `${FROZEN_HEAD}${OLD2}\n`,
  });
  assert.equal(r.code, 0, r.out);
});

test("M1: the PR's changes are diffed from the merge-base, not the moved base tip", () => {
  // The base moves on after the fork and edits a frozen file the PR never touches. Diffed from the
  // base tip, that edit would read as the PR modifying the file untagged.
  const r = run({ "app/api/src/new.test.ts": tagged("money") }, { baseAfter: { [OLD2]: `${OLD2_TEXT}// base-side edit\n` } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /test files added or modified: 1/);
});

test("B1: with no frozen file at the base (the adopting PR), the list is taken as introduced", () => {
  const r = run({ [FROZEN_FILE]: `${FROZEN_HEAD}${OLD2}\n${OLD}\n` }, { noFrozenAtBase: true });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /frozen: introduced here \(2 entries\)/);
});

test("X1: could-not-run is exit 2 and the label does not cover it", () => {
  const bad = run({}, { mainArgs: ["--base", "no-such-ref", "--head", "pr", "--labels-json", '["tests-unguarded-ok"]'] });
  assert.equal(bad.code, 2, bad.out);
  assert.match(bad.out, /COULD NOT RUN/);
  const gone = run({ [FROZEN_FILE]: null }, { labels: ["tests-unguarded-ok"] });
  assert.equal(gone.code, 2, gone.out);
  assert.match(gone.out, /test-guards-frozen\.txt is missing/);
  const noKeys = run({ [KEYS_DOC]: "# no markers\n" });
  assert.equal(noKeys.code, 2, noKeys.out);
  assert.match(noKeys.out, /guard-keys markers are missing/);
  const args = run({}, { mainArgs: ["--base", "develop"] });
  assert.equal(args.code, 2, args.out);
  const labelsBad = run({}, { mainArgs: ["--base", "develop", "--head", "pr", "--labels-json", "tests-unguarded-ok"] });
  assert.equal(labelsBad.code, 2, labelsBad.out);
});
