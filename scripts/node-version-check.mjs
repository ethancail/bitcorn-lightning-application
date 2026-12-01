#!/usr/bin/env node
// node-version-check.mjs — refuse to start under a Node other than .nvmrc's.
//
// Run:  node scripts/node-version-check.mjs     exit 0 silently on a match
//
// Why (2026-11-30, code-audit-2's real-wallet gate): under Node 20, nvm's
// default, `npm run dev:memberA` hung silently on boot — tsx's child never
// listened and Ctrl+C looped on "force killing" — while under the .nvmrc Node
// it booted normally. A wrong Node must be refused before tsx or vite starts.
//
// THE RULE, from the repo root's .nvmrc (surrounding whitespace ignored):
//   digits.digits.digits   process.version must equal it exactly ("24.22.3" ⇔ "v24.22.3")
//   digits                 process.version's major must equal it
//   anything else          an error: the pin is malformed (a leading "v" included)
//
// EXIT CODES: 0 match; 1 mismatch; 2 .nvmrc unreadable or malformed. Either
// refusal prints exactly one line on stderr: the running Node, the required one
// and the fix (a launch under the pinned Node, which this check re-verifies).
// A full pin's fix is the CHECKED PATH form (Ethan's ruling, 2026-11-24): the
// `case` stops the line when .nvmrc reads empty or not digits-and-dots, where
// the unchecked form would put a missing directory first on PATH and run
// whichever `node` comes next.
//
// Callers: every dev:* script in the root package.json except dev:kill and
// dev:loopserver-stop (teardown), app/api's and app/web's `dev`, and
// scripts/polar-preflight.mjs, which imports checkNodeVersion.
// No dependencies. Tests: scripts/node-version-check.test.mjs.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const NVMRC_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".nvmrc");

// The pin as { kind: "full" | "major", value }; throws on anything else.
export function parsePin(text) {
  const pin = String(text).trim();
  if (/^[0-9]+\.[0-9]+\.[0-9]+$/.test(pin)) return { kind: "full", value: pin };
  if (/^[0-9]+$/.test(pin)) return { kind: "major", value: pin };
  throw new Error(`.nvmrc is malformed: ${JSON.stringify(pin)} is neither a full version (24.22.3) nor a major (24)`);
}

// null when `version` (process.version form, "v24.22.3") satisfies the pin;
// otherwise the one-line refusal. Throws when the pin is malformed.
export function checkNodeVersion({
  nvmrc,
  version = process.version,
  nvmrcPath = NVMRC_PATH,
  command = process.env.npm_lifecycle_event ? `npm run ${process.env.npm_lifecycle_event}` : "<your command>",
  cwd = process.cwd(),
}) {
  const pin = parsePin(nvmrc);
  const running = String(version).replace(/^v/, "");
  const ok = pin.kind === "full" ? running === pin.value : running.split(".")[0] === pin.value;
  if (ok) return null;
  const rel = path.relative(cwd, nvmrcPath) || ".nvmrc";
  const fix = pin.kind === "full"
    ? `v=$(cat ${rel}) && case $v in ''|*[!0-9.]*) false;; esac && PATH="$HOME/.nvm/versions/node/v$v/bin:$PATH" ${command}`
    : `v=$(cat ${rel}) && nvm exec "$v" ${command}`;
  const required = pin.kind === "full" ? `v${pin.value}` : `v${pin.value}.x`;
  return `node-version-check: refused — running Node ${version}, .nvmrc requires ${required}; fix: ${fix}`;
}

// realpath both ways, as in polar-preflight.mjs: a mismatch would import this
// file, check nothing and exit 0.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let refusal;
  try {
    refusal = checkNodeVersion({ nvmrc: fs.readFileSync(NVMRC_PATH, "utf8") });
  } catch (error) {
    console.error(`node-version-check: ${error.message}`);
    process.exit(2);
  }
  if (refusal) {
    console.error(refusal);
    process.exit(1);
  }
}
