// `npm run deploy`: deploy the Worker by hand, but only what is on main and passes.
//
// `wrangler deploy` ships the working tree, whatever is in it. This refuses unless
// the tree is clean, HEAD is origin/main (fetched now), and the Worker's typecheck
// and tests pass.
//
// It does not stop someone typing `wrangler deploy` directly.

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const worker = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function refuse(why) {
  console.error(`\nNot deployed: ${why}`);
  process.exit(1);
}

function git(...args) {
  const r = spawnSync("git", args, { cwd: worker, encoding: "utf8" });
  if (r.status !== 0) refuse(`git ${args[0]} failed: ${(r.stderr || r.error?.message || "").trim()}`);
  return r.stdout.trim();
}

function refuseUnlessMain() {
  const dirty = git("status", "--porcelain");
  if (dirty) refuse(`the tree is not clean:\n${dirty}`);
  git("fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main");
  const head = git("rev-parse", "HEAD");
  const main = git("rev-parse", "refs/remotes/origin/main");
  if (head !== main) refuse(`HEAD is ${head.slice(0, 7)}, origin/main is ${main.slice(0, 7)}.`);
}

function run(command, args) {
  return spawnSync(command, args, { cwd: worker, stdio: "inherit" }).status === 0;
}

// The rules that keep agents from deploying match `npm run deploy`, not this file's path.
if (process.env.npm_lifecycle_event !== "deploy") refuse("run it as `npm run deploy`.");

refuseUnlessMain();
if (!run("npm", ["run", "typecheck"])) refuse("the typecheck failed.");
if (!run("npm", ["test"])) refuse("the tests failed.");
refuseUnlessMain(); // again: the checks take long enough for the tree or main to change

console.log("\nThis check covers `npm run deploy` only; typing `wrangler deploy` skips it.");
if (!run(path.join(worker, "node_modules/.bin/wrangler"), ["deploy", ...process.argv.slice(2)])) {
  refuse("wrangler deploy failed; its output is above.");
}
