#!/usr/bin/env node
// node-version-check.test.mjs — node:test suite for scripts/node-version-check.mjs
// and every entry point wired to it.
//
// Run the pinned Node binary (.nvmrc) by its path, not whatever `node` is first
// on PATH:
//   ~/.nvm/versions/node/v$(cat .nvmrc)/bin/node --test scripts/node-version-check.test.mjs
//
// The mismatched-Node controls run a REAL Node 20 (default
// ~/.nvm/versions/node/v20.20.2/bin/node; NODE_MISMATCH_BIN overrides). A
// missing binary fails those tests, never skips them. Every npm run below uses
// a temp HOME and a HARNESS_HOLDER that holds no lock, so under the matching
// Node each root script stops at the harness lock and nothing starts.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { NVMRC_PATH, checkNodeVersion, parsePin } from "./node-version-check.mjs";

const SCRIPT = fileURLToPath(new URL("./node-version-check.mjs", import.meta.url));
const ROOT = path.resolve(path.dirname(SCRIPT), "..");
const PINNED_NODE = process.execPath;

const CHECK_ROOT = "node scripts/node-version-check.mjs && ";
const CHECK_PKG = "node ../../scripts/node-version-check.mjs && ";
// Teardowns, left bare on purpose: they start no Node runtime of the app, and
// they are what clears a hung boot (dev:kill frees the dev ports).
const UNCHECKED = new Set(["dev:kill", "dev:loopserver-stop"]);

const rootScripts = () => JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts;
const pkgScripts = (dir) => JSON.parse(fs.readFileSync(path.join(ROOT, dir, "package.json"), "utf8")).scripts;
const wiredRoot = () => Object.keys(rootScripts()).filter((n) => n.startsWith("dev:") && !UNCHECKED.has(n));

function mismatchedNode() {
  const bin = process.env.NODE_MISMATCH_BIN ?? path.join(os.homedir(), ".nvm", "versions", "node", "v20.20.2", "bin", "node");
  assert.ok(fs.existsSync(bin), `no mismatched Node at ${bin}: nvm install 20.20.2, or set NODE_MISMATCH_BIN`);
  return bin;
}

// npm run <script> in <cwd>, with <nodeBin>'s directory first on PATH, so both
// npm and every `node` in the script line resolve to that Node.
function npmRun(nodeBin, cwd, script, extra = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "node-check-home-"));
  const env = {
    PATH: `${path.dirname(nodeBin)}:${process.env.PATH}`,
    HOME: home,
    HARNESS_HOLDER: `node-check-test-${process.pid}`,
  };
  const r = spawnSync(path.join(path.dirname(nodeBin), "npm"), ["run", "--silent", script, ...extra], {
    cwd, env, encoding: "utf8", timeout: 120_000,
  });
  assert.equal(r.error, undefined, `could not run npm run ${script}: ${r.error}`);
  return r;
}

const refusalLines = (text) => text.split("\n").filter((l) => l.includes("node-version-check:"));

// ─── the rule ─────────────────────────────────────────────────────────────

test("a full pin must equal process.version exactly", () => {
  assert.equal(checkNodeVersion({ nvmrc: "24.22.3\n", version: "v24.22.3" }), null);
  for (const version of ["v24.22.0", "v24.22.4", "v24.23.3", "v20.20.2", "v24.22.30"]) {
    assert.match(checkNodeVersion({ nvmrc: "24.22.3\n", version }), /refused/, version);
  }
});

test("a major-only pin matches any patch of that major, and no other major", () => {
  for (const version of ["v24.0.0", "v24.22.0", "v24.22.3", "v24.99.99"]) {
    assert.equal(checkNodeVersion({ nvmrc: "24\n", version }), null, version);
  }
  for (const version of ["v20.20.2", "v2.4.0", "v240.0.0", "v22.23.2"]) {
    assert.match(checkNodeVersion({ nvmrc: "24", version }), /requires v24\.x/, version);
  }
});

test("anything else in .nvmrc is an error", () => {
  for (const nvmrc of ["", "\n", "v24.22.3", "v24", "24.22", "24.22.3.1", "lts/*", "lts/iron", "node", "24.x", ">=24", "24.22.3 # pin"]) {
    assert.throws(() => checkNodeVersion({ nvmrc, version: "v24.22.3" }), /\.nvmrc is malformed/, JSON.stringify(nvmrc));
  }
  assert.deepEqual(parsePin(" 24.22.3\n"), { kind: "full", value: "24.22.3" });
  assert.deepEqual(parsePin("24\n"), { kind: "major", value: "24" });
});

test("the refusal is one line: the running Node, the required one, and the checked launch fix", () => {
  // Exact text, case guard included (Ethan's ruling, 2026-11-24).
  const atRoot = checkNodeVersion({ nvmrc: "24.22.3", version: "v20.20.2", command: "npm run dev:memberA", cwd: ROOT });
  assert.equal(atRoot,
    `node-version-check: refused — running Node v20.20.2, .nvmrc requires v24.22.3; fix: v=$(cat .nvmrc) && case $v in ''|*[!0-9.]*) false;; esac && PATH="$HOME/.nvm/versions/node/v$v/bin:$PATH" npm run dev:memberA`);
  const inApi = checkNodeVersion({ nvmrc: "24.22.3", version: "v20.20.2", command: "npm run dev", cwd: path.join(ROOT, "app", "api") });
  assert.equal(inApi,
    `node-version-check: refused — running Node v20.20.2, .nvmrc requires v24.22.3; fix: v=$(cat ../../.nvmrc) && case $v in ''|*[!0-9.]*) false;; esac && PATH="$HOME/.nvm/versions/node/v$v/bin:$PATH" npm run dev`);
  assert.equal(path.resolve(ROOT, "app", "api", "../../.nvmrc"), NVMRC_PATH);
});

test("the checked fix, run by sh: a malformed .nvmrc stops the line; the pinned one launches the pinned Node", () => {
  // The fix's command prints the version of whichever `node` PATH resolves, and
  // the PATH it starts from holds only a real Node 20. Unchecked, a bad pin puts
  // a missing directory first and the line silently runs that Node 20; checked,
  // it exits 1 and runs nothing. A good pin must print the pinned version, not 20.
  const node20 = mismatchedNode();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "node-check-sh-"));
  const fixOf = (refusal) => refusal.slice(refusal.indexOf("; fix: ") + "; fix: ".length);
  const fix = fixOf(checkNodeVersion({
    nvmrc: "24.22.3", version: "v20.20.2", command: "node -p process.version",
    nvmrcPath: path.join(dir, ".nvmrc"), cwd: dir,
  }));
  const run = () => spawnSync("/bin/sh", ["-c", fix], {
    cwd: dir, encoding: "utf8", env: { HOME: os.homedir(), PATH: `${path.dirname(node20)}:/usr/bin:/bin` },
  });
  for (const nvmrc of ["", "\n", "v24.22.3\n", "lts/*\n", "24.22.3 \n", "../../x\n"]) {
    fs.writeFileSync(path.join(dir, ".nvmrc"), nvmrc);
    const r = run();
    assert.equal(r.error, undefined, `could not run /bin/sh: ${r.error}`);
    assert.equal(r.status, 1, `${JSON.stringify(nvmrc)}: status ${r.status}, stdout ${JSON.stringify(r.stdout)}`);
    assert.equal(r.stdout, "", `${JSON.stringify(nvmrc)}: a node ran`);
  }
  fs.writeFileSync(path.join(dir, ".nvmrc"), `${process.versions.node}\n`);
  const ok = run();
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), process.version);
});

test("(h) this suite runs under the Node .nvmrc pins", () => {
  const nvmrc = fs.readFileSync(NVMRC_PATH, "utf8");
  assert.equal(checkNodeVersion({ nvmrc }), null, `process.version ${process.version}, .nvmrc ${nvmrc.trim()}`);
  console.log(`process.version ${process.version}, .nvmrc ${nvmrc.trim()}`);
});

// ─── the CLI ──────────────────────────────────────────────────────────────

test("CLI: the matching Node exits 0 silently; a real Node 20 exits 1 with exactly one line", () => {
  const ok = spawnSync(PINNED_NODE, [SCRIPT], { encoding: "utf8", cwd: ROOT, env: { PATH: process.env.PATH } });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout + ok.stderr, "");
  const node20 = mismatchedNode();
  const bad = spawnSync(node20, [SCRIPT], { encoding: "utf8", cwd: ROOT, env: { PATH: process.env.PATH } });
  assert.equal(bad.error, undefined, `could not run ${node20}: ${bad.error}`);
  console.log(`node 20: exit=${bad.status} stderr=${bad.stderr.trim()}`);
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, "");
  assert.equal(bad.stderr.trimEnd().split("\n").length, 1);
  assert.match(bad.stderr, /^node-version-check: refused — running Node v20\.\d+\.\d+, \.nvmrc requires v\d+\.\d+\.\d+; fix: v=\$\(cat \.nvmrc\) && case \$v in ''\|\*\[!0-9\.\]\*\) false;; esac && PATH=/);
});

test("CLI: a copy beside a malformed .nvmrc exits 2; beside a major-only .nvmrc it passes any patch of that major", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "node-check-copy-"));
  fs.mkdirSync(path.join(dir, "scripts"));
  const copy = path.join(dir, "scripts", "node-version-check.mjs");
  fs.copyFileSync(SCRIPT, copy);
  const major = process.versions.node.split(".")[0];
  const cases = [["lts/*\n", 2], ["v24.22.3\n", 2], ["24.22\n", 2], [`${major}\n`, 0]];
  for (const [nvmrc, status] of cases) {
    fs.writeFileSync(path.join(dir, ".nvmrc"), nvmrc);
    const r = spawnSync(PINNED_NODE, [copy], { encoding: "utf8", cwd: dir });
    assert.equal(r.status, status, `${JSON.stringify(nvmrc)}: ${r.stderr}`);
    if (status === 2) assert.match(r.stderr, /^node-version-check: \.nvmrc is malformed: /);
  }
  fs.rmSync(path.join(dir, ".nvmrc"));
  const missing = spawnSync(PINNED_NODE, [copy], { encoding: "utf8", cwd: dir });
  assert.equal(missing.status, 2, "an unreadable .nvmrc is an error, not a pass");
});

// ─── the wiring ───────────────────────────────────────────────────────────

test("wiring: every dev:* root script but the two teardowns runs the check first; app/api and app/web dev too", () => {
  const scripts = rootScripts();
  const devs = Object.keys(scripts).filter((n) => n.startsWith("dev:"));
  assert.ok(devs.length >= 13, `only ${devs.length} dev:* scripts`);
  for (const name of devs) {
    if (UNCHECKED.has(name)) assert.ok(!scripts[name].includes("node-version-check"), name);
    else assert.ok(scripts[name].startsWith(CHECK_ROOT), `${name}: ${scripts[name]}`);
  }
  assert.equal(pkgScripts("app/api").dev, `${CHECK_PKG}tsx watch src/index.ts`);
  assert.equal(pkgScripts("app/web").dev, `${CHECK_PKG}vite`);
});

test("entry points under a real Node 20: every wired root script is refused with the message and starts nothing", () => {
  const node20 = mismatchedNode();
  for (const script of wiredRoot()) {
    const r = npmRun(node20, ROOT, script);
    const lines = refusalLines(r.stderr);
    assert.notEqual(r.status, 0, script);
    assert.equal(lines.length, 1, `${script}: ${r.stderr}`);
    assert.match(lines[0], new RegExp(`running Node v20\\.[^,]+, \\.nvmrc requires v[0-9.]+; fix: v=\\$\\(cat \\.nvmrc\\) && case \\$v in ''\\|\\*\\[!0-9\\.\\]\\*\\) false;; esac && PATH="[^"]+" npm run ${script}$`), script);
    // harness-slot never ran: no lock refusal, no command, no concurrently.
    assert.doesNotMatch(r.stdout + r.stderr, /refused: no lock|harness-slot|\[[TABw]+\]/, script);
  }
});

test("entry points under the matching Node: every wired root script passes the check and stops at the harness lock", () => {
  for (const script of wiredRoot()) {
    const r = npmRun(PINNED_NODE, ROOT, script);
    const out = r.stdout + r.stderr;
    assert.notEqual(r.status, 0, `${script} should stop at the lock`);
    assert.equal(refusalLines(out).length, 0, `${script}: ${out}`);
    assert.match(out, /refused: no lock/, `${script}: ${out}`);
  }
});

test("app/api and app/web dev under a real Node 20 are refused before tsx or vite starts", () => {
  const node20 = mismatchedNode();
  for (const dir of ["app/api", "app/web"]) {
    const r = npmRun(node20, path.join(ROOT, dir), "dev", ["--", "--version"]);
    const lines = refusalLines(r.stderr);
    assert.equal(r.status, 1, `${dir}: ${r.stderr}`);
    assert.equal(lines.length, 1, `${dir}: ${r.stderr}`);
    assert.match(lines[0], /fix: v=\$\(cat \.\.\/\.\.\/\.nvmrc\) && case \$v in ''\|\*\[!0-9\.\]\*\) false;; esac && PATH="[^"]+" npm run dev$/, dir);
    assert.equal(r.stdout, "", `${dir}: tsx or vite printed ${JSON.stringify(r.stdout)}`);
  }
});

test("app/web dev under the matching Node passes the check and reaches vite", () => {
  // `vite --version` prints and exits: proof the check let vite start, without a server.
  const r = npmRun(PINNED_NODE, path.join(ROOT, "app/web"), "dev", ["--", "--version"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(refusalLines(r.stderr).length, 0, r.stderr);
  assert.match(r.stdout, /vite\/\d+\.\d+\.\d+/);
});
