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
import { main, parseHeader, parseKeys, KEYS_DOC, FROZEN_FILE } from "./test-guards-check.mjs";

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

// The tokens the checker hunts for are assembled from parts, so this file never holds them literally:
// it is itself a test file the "Test guards" job scans, and its fixtures are data, not assertions.
const S = (...parts) => parts.join("");
const SNAP = S("toMatch", "Snapshot");
const STYLE_RULES = S("styleRules", ".testutil");
const CSS = S(".c", "ss");

const FROZEN_HEAD = "# frozen\n";
const OLD = "app/web/src/old.test.tsx";
const OLD2 = "app/api/src/old2.test.ts";
const OLD_TEXT = `import { it } from "vitest";\nit("old", () => {\n  expect(x()).${SNAP}();\n});\n`;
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

test("K1: the doc's key list is exactly the ruled five", () => {
  assert.deepEqual(KEYS, ["money", "trust", "integrity", "protocol", "consent-text"]);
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
  const r = run({ "app/web/src/a.test.tsx": tagged("money", `it('x', () => { expect(r).${SNAP}(); });\n`) });
  assert.equal(r.code, 1, r.out);
  assert.match(errors(r.out).join("\n"), /a\.test\.tsx: new snapshot in a file not tagged consent-text/);
});

test("C6b: inline and error snapshots count as snapshots", () => {
  for (const call of [S("toMatch", "InlineSnapshot(`x`)"), S("toThrowErrorMatching", "Snapshot()"), S("toMatch", "FileSnapshot('f')")]) {
    const r = run({ "app/web/src/a.test.tsx": tagged("money", `expect(r).${call};\n`) });
    assert.equal(r.code, 1, `${call}\n${r.out}`);
    assert.match(errors(r.out).join("\n"), /new snapshot/);
  }
});

test("G2 (green control): the same snapshot in a consent-text file passes", () => {
  const r = run({ "app/web/src/a.test.tsx": tagged("money, consent-text", `expect(r).${SNAP}();\n`) });
  assert.equal(r.code, 0, r.out);
});

test("C7: a new styleRules.testutil import in a file not tagged consent-text is red", () => {
  const r = run({ "app/web/src/a.test.ts": tagged("trust", `import { declsFor } from "./${STYLE_RULES}";\n`) });
  assert.equal(r.code, 1, r.out);
  assert.match(errors(r.out).join("\n"), /new styleRules\.testutil import/);
});

test("C8: a new readFileSync of a .css file is red; so are a ?raw import and a helper read", () => {
  for (const line of [
    `const css = readFileSync(join(__dirname, "styles${CSS}"), "utf8");`,
    `import css from './styles${CSS}?raw';`,
    `const css = read(\`font${CSS}\`);`,
  ]) {
    const r = run({ "app/web/src/a.test.ts": tagged("protocol", `${line}\n`) });
    assert.equal(r.code, 1, `${line}\n${r.out}`);
    assert.match(errors(r.out).join("\n"), /new \.css read/);
  }
});

test("G3 (green control): a .css-like word that names no .css file passes", () => {
  const r = run({ "app/web/src/a.test.ts": tagged("protocol", 'const cls = "card.cssless";\nconst ok = readFileSync("x.json");\n') });
  assert.equal(r.code, 0, r.out);
});

test("G4 (green control): only ADDED lines count — a modified file keeping an old snapshot passes once tagged", () => {
  const r = run({
    [OLD]: tagged("money", OLD_TEXT + 'it("y", () => {});\n'),
    [FROZEN_FILE]: `${FROZEN_HEAD}${OLD2}\n`,
  });
  assert.equal(r.code, 0, r.out);
});

test("G5 (green control): comment lines are not scanned", () => {
  const r = run({ "app/web/src/a.test.ts": tagged("money", `// no ${SNAP} here, no styles${CSS}\n * see "styles${CSS}"\n`) });
  assert.equal(r.code, 0, r.out);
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
  const r = run({ "app/api/src/new.test.ts": "x\n", "app/web/src/a.test.ts": tagged("money", `expect(r).${SNAP}();\n`) }, { labels: ["bug", "tests-unguarded-ok"] });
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
