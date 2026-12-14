// guards: integrity
// polar-preflight.test.mjs — node:test suite for scripts/polar-preflight.mjs.
//
// Run the pinned Node 24 binary (.nvmrc) by its path, not whatever `node` is
// first on PATH:
//   ~/.nvm/versions/node/v$(cat .nvmrc)/bin/node --test scripts/polar-preflight.test.mjs
// (npx and npm are out: both re-resolve `node` from PATH. A test below fails if
// the running Node does not satisfy .nvmrc by scripts/node-version-check.mjs's
// rule: a full pin, as today, must equal process.version exactly.)
//
// No harness is touched. Every probe is the fake below, and every run asserts:
//   - no docker call was unplanned. The script reads a rejection as CANNOT-LOOK,
//     so a stray write would otherwise pass quietly;
//   - no call carries a forbidden verb, so "no other write" (spec (d)) is held
//     across every scenario rather than in one dedicated test.
//
// No CI job runs this, and the Stop hook does not watch scripts/. Run it by hand.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  CONTAINERS,
  LND_NODES,
  main,
  resolveExit,
  runCommand,
  runPreflight,
} from "./polar-preflight.mjs";
import { acquireLock, lockDir } from "./harness-slot.mjs";
import { checkNodeVersion } from "./node-version-check.mjs";

const SCRIPT = fileURLToPath(new URL("./polar-preflight.mjs", import.meta.url));
const ROOT = path.resolve(path.dirname(SCRIPT), "..");

// ─── fixtures ─────────────────────────────────────────────────────────────

const HEIGHT = 11769;
const HASH = "09".repeat(32);
const PUB = {
  Treasury: "02" + "aa".repeat(32),
  Merchant1: "03" + "bb".repeat(32),
  Farmer1: "02" + "cc".repeat(32),
  "External-Peer-1": "02" + "dd".repeat(32),
};
const STRANGER = "03" + "ee".repeat(32);
const SPOKES = ["Merchant1", "Farmer1", "External-Peer-1"];
const SPOKE_KEYS = SPOKES.map((n) => PUB[n]);
const ALL_NODES = ["Treasury", ...SPOKES];

const ok = (stdout) => ({ code: 0, stdout, stderr: "" });
const bad = (stderr, code = 1) => ({ code, stdout: "", stderr });

const listOut = (names = CONTAINERS) =>
  ok(names.map((n) => JSON.stringify(n)).join("\n") + "\n");
const inspectOut = (names = CONTAINERS, overrides = {}) =>
  ok(JSON.stringify(names.map((n) => ({
    Name: `/${n}`,
    State: { Status: "running" },
    RestartCount: 0,
    ...overrides[n],
  }))));
const chainOut = (overrides = {}) =>
  ok(JSON.stringify({
    blocks: HEIGHT,
    headers: HEIGHT,
    bestblockhash: HASH,
    initialblockdownload: false,
    ...overrides,
  }));
const getinfoOut = (name, overrides = {}) =>
  ok(JSON.stringify({
    identity_pubkey: PUB[name],
    alias: name,
    synced_to_chain: true,
    block_height: HEIGHT,
    block_hash: HASH,
    ...overrides,
  }));
const staleOut = (name, overrides = {}) => getinfoOut(name, { synced_to_chain: false, ...overrides });
const peersOut = (keys = SPOKE_KEYS) =>
  ok(JSON.stringify({ peers: keys.map((pub_key) => ({ pub_key })) }));
const channelsOut = (keys = SPOKE_KEYS) =>
  ok(JSON.stringify({ channels: keys.map((remote_pubkey) => ({ active: true, remote_pubkey })) }));

const lncli = (name, ...rest) =>
  `exec -u lnd polar-n1-${name} lncli --network regtest ${rest.join(" ")}`;
const K = {
  version: "version --format {{json .Server.Version}}",
  context: "context show",
  list: "ps -a --filter name=^polar-n1- --format {{json .Names}}",
  inspect: `inspect ${CONTAINERS.join(" ")}`,
  chain: "exec -u bitcoin polar-n1-backend1 bitcoin-cli -regtest getblockchaininfo",
  mine: 'exec -u bitcoin polar-n1-backend1 bitcoin-cli -regtest generatetodescriptor 1 raw(6a)',
  getinfo: (name) => lncli(name, "getinfo"),
  peers: lncli("Treasury", "listpeers"),
  channels: lncli("Treasury", "listchannels", "--active_only"),
  connect: (name) => lncli("Treasury", "connect", `${PUB[name]}@${name}:9735`),
  utxos: lncli("Treasury", "listunspent"),
};

// The treasury-DB read, faked for every case outside (k), so none reads this
// host's own ~/.bitcorn-dev DB. (k) runs the real sqlite3 on a fixture.
const emptyLedger = async () => ok(JSON.stringify({ deposit_addresses: [], payment: [], pending: [] }));

// The check copies the live DB before reading it, so every case outside (k)
// runs against this HOME: placeholder files at the slot-1 and slot-2 treasury
// DB paths, which the faked sqlite3 never parses. guardedCopy fails any copy
// from outside it, so no case can reach this host's ~/.bitcorn-dev.
const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "preflight-fakehome-"));
for (const dir of [".bitcorn-dev/treasury/db", ".bitcorn-dev/slot-2/treasury/db"]) {
  fs.mkdirSync(path.join(FAKE_HOME, dir), { recursive: true });
  fs.writeFileSync(path.join(FAKE_HOME, dir, "bitcorn.sqlite"), "placeholder");
}
const guardedCopy = (src, dst) => {
  assert.ok(src.startsWith(`${FAKE_HOME}/`), `a case outside (k) copied ${src}`);
  fs.copyFileSync(src, dst);
};

const healthy = () => ({
  [K.version]: ok('"29.9.1"\n'),
  [K.context]: ok("default\n"),
  [K.list]: listOut(),
  [K.inspect]: inspectOut(),
  [K.chain]: chainOut(),
  ...Object.fromEntries(ALL_NODES.map((n) => [K.getinfo(n), getinfoOut(n)])),
  [K.peers]: peersOut(),
  [K.channels]: channelsOut(),
  [K.utxos]: ok(JSON.stringify({ utxos: [] })),
});

const allStale = () =>
  Object.fromEntries(ALL_NODES.map((n) => [K.getinfo(n), staleOut(n)]));
const staleThenSynced = () =>
  Object.fromEntries(ALL_NODES.map((n) => [K.getinfo(n), [staleOut(n), getinfoOut(n)]]));

const COMPOSE = `name: polar-network-1
services:
  backend1:
    image: polarlightning/bitcoind:30.0
    container_name: polar-n1-backend1
    command: >-
      bitcoind -server=1 -regtest=1
    restart: unless-stopped
    volumes:
      - ./volumes/bitcoind/backend1:/home/bitcoin/.bitcoin
  Farmer1:
    container_name: polar-n1-Farmer1
    restart: always
  Treasury:
    container_name: polar-n1-Treasury
    restart: always
`;

// bitcoind's settings.json as it writes one (193 bytes, the file network 1 was
// repaired with on 2026-11-23), and where the check must find it for network 1.
const GOOD_SETTINGS = `{
    "_warning_": "This file is automatically generated and updated by Bitcoin Core. Please do not edit this file while the node is running, as any changes might be ignored or overwritten."
}
`;
const readGoodSettings = async () => GOOD_SETTINGS;
const SETTINGS_PATH = path.join(os.homedir(), ".polar", "networks", "1", "volumes", "bitcoind", "backend1", "regtest", "settings.json");

const QUIET_PS = [
  "      1 /sbin/init splash",
  "2296895 lnd --noseedbackup --alias=Treasury --bitcoind.rpchost=polar-n1-backend1",
  "2296963 bitcoind -server=1 -regtest=1",
].join("\n") + "\n";

const CHECKS = [
  "docker-endpoint",
  "containers",
  "polar-not-running",
  "compose-restart-policy",
  "bitcoind-settings",
  "restart-counts-steady",
  "bitcoind",
  ...ALL_NODES.map((n) => `synced-to-chain:${n}`),
  "treasury-peers",
  "treasury-channels",
  "deposit-utxos-unledgered",
];

const FORBIDDEN_DOCKER_VERBS = new Set([
  "restart", "stop", "start", "update", "kill", "rm", "down", "up", "compose", "logs",
]);
const FORBIDDEN_LNCLI_VERBS = ["disconnect", "openchannel", "closechannel", "closeallchannels"];

// ─── the fake and its runner ──────────────────────────────────────────────

async function run(overrides = {}, options = {}) {
  const responses = { ...healthy(), ...overrides };
  const cursor = new Map();
  const calls = [];
  const unplanned = [];
  const sleeps = [];
  const composeReads = [];
  const lines = [];

  const docker = async (args) => {
    calls.push(args);
    const key = args.join(" ");
    if (!(key in responses)) {
      unplanned.push(key);
      throw new Error(`unplanned docker call: ${key}`);
    }
    const entry = responses[key];
    const sequence = Array.isArray(entry) ? entry : [entry];
    const i = cursor.get(key) ?? 0;
    cursor.set(key, i + 1);
    const response = sequence[Math.min(i, sequence.length - 1)];
    if (response instanceof Error) throw response;
    return response;
  };
  const ps = async () => {
    const response = options.ps ?? ok(QUIET_PS);
    if (response instanceof Error) throw response;
    return response;
  };
  const readCompose = async (file) => {
    composeReads.push(file);
    const text = options.compose ?? COMPOSE;
    if (text instanceof Error) throw text;
    return text;
  };
  const settingsReads = [];
  const readSettings = async (file) => {
    settingsReads.push(file);
    const text = options.settings ?? GOOD_SETTINGS;
    if (text instanceof Error) throw text;
    return text;
  };

  const { exitCode } = await runPreflight({
    docker,
    ps,
    readCompose,
    readSettings,
    sleep: async (ms) => { sleeps.push(ms); },
    now: () => new Date("2026-10-30T16:00:00.000Z"),
    print: (line) => lines.push(line),
    env: options.env ?? {},
    repair: options.repair ?? false,
    sqlite: emptyLedger,
    home: FAKE_HOME,
    copyFile: guardedCopy,
  });

  assert.deepEqual(unplanned, [], "the script made a docker call the scenario did not plan");
  for (const args of calls) {
    assert.ok(!FORBIDDEN_DOCKER_VERBS.has(args[0]), `forbidden docker verb: ${args.join(" ")}`);
    for (const verb of FORBIDDEN_LNCLI_VERBS) {
      assert.ok(!args.includes(verb), `forbidden lncli verb: ${args.join(" ")}`);
    }
  }

  return { exitCode, lines, calls, sleeps, composeReads, settingsReads };
}

function statusOf(lines, name) {
  const found = lines
    .map((l) => l.match(/^\S+ (PASS|FAIL|REPAIRED|WARN|CANNOT-LOOK) (\S+)(?: |$)/))
    .filter((m) => m && m[2] === name);
  assert.equal(found.length, 1, `expected exactly one line for ${name}, got:\n${lines.join("\n")}`);
  return found[0][1];
}

const lineOf = (lines, name) => lines.find((l) => l.split(" ")[2] === name);
const mineCalls = (calls) => calls.filter((a) => a.includes("generatetodescriptor"));
const connectCalls = (calls) => calls.filter((a) => a.includes("connect"));
const passLines = (lines) => lines.filter((l) => l.split(" ")[1] === "PASS");

// ─── (a) language and mechanism ───────────────────────────────────────────

test("(a) source: execFile with no shell, no socket path, no jq", () => {
  const source = fs.readFileSync(SCRIPT, "utf8");
  assert.match(source, /execFile\(/);
  assert.doesNotMatch(source, /shell:\s*true/);
  assert.doesNotMatch(source, /docker\.sock/);
  assert.doesNotMatch(source, /\bjq\b/);
});

test("(a) runCommand: a non-zero exit resolves with its code", async () => {
  const r = await runCommand(process.execPath, ["-e", "process.exit(3)"]);
  assert.equal(r.code, 3);
});

test("(a) runCommand: a missing binary rejects", async () => {
  await assert.rejects(runCommand("/nonexistent/polar-preflight-binary", []));
});

test("(e) runCommand: the child inherits this process's environment, so DOCKER_HOST reaches docker", async () => {
  process.env.POLAR_PREFLIGHT_PROBE = "inherited";
  try {
    const r = await runCommand(process.execPath, ["-p", "process.env.POLAR_PREFLIGHT_PROBE"]);
    assert.equal(r.stdout.trim(), "inherited");
  } finally {
    delete process.env.POLAR_PREFLIGHT_PROBE;
  }
});

test("(a) cli: an unknown flag exits 2 and runs nothing", () => {
  const r = spawnSync(process.execPath, [SCRIPT, "--repiar"], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /--repiar/);
});

// ─── (b) the expected set ─────────────────────────────────────────────────

test("(b) the pinned set is the five containers and four LND nodes from the live compose", () => {
  assert.deepEqual(CONTAINERS, [
    "polar-n1-backend1",
    "polar-n1-Treasury",
    "polar-n1-Merchant1",
    "polar-n1-Farmer1",
    "polar-n1-External-Peer-1",
  ]);
  assert.deepEqual(LND_NODES.map((n) => n.host), ALL_NODES);
});

test("(b) healthy harness: one PASS per check, exit 0, no write", async () => {
  const { exitCode, lines, calls } = await run();
  assert.equal(exitCode, 0);
  for (const name of CHECKS) assert.equal(statusOf(lines, name), "PASS");
  assert.equal(lines.length, CHECKS.length + 1);
  assert.deepEqual(mineCalls(calls), []);
  assert.deepEqual(connectCalls(calls), []);
});

test("peers: missing expected peer is FAIL", async () => {
  const { exitCode, lines } = await run({ [K.peers]: peersOut(SPOKE_KEYS.slice(0, 2)) });
  assert.equal(statusOf(lines, "treasury-peers"), "FAIL");
  assert.match(lineOf(lines, "treasury-peers"), /External-Peer-1/);
  assert.equal(exitCode, 1);
});

test("peers: extra unexpected peer is FAIL", async () => {
  const { exitCode, lines } = await run({ [K.peers]: peersOut([...SPOKE_KEYS, STRANGER]) });
  assert.equal(statusOf(lines, "treasury-peers"), "FAIL");
  assert.match(lineOf(lines, "treasury-peers"), new RegExp(STRANGER));
  assert.equal(exitCode, 1);
});

test("peers: right count, wrong member is FAIL", async () => {
  const swapped = [PUB.Merchant1, PUB.Farmer1, STRANGER];
  const { exitCode, lines } = await run({ [K.peers]: peersOut(swapped) });
  assert.equal(statusOf(lines, "treasury-peers"), "FAIL");
  assert.equal(exitCode, 1);
});

test("channels: 2 active is FAIL", async () => {
  const { exitCode, lines } = await run({ [K.channels]: channelsOut(SPOKE_KEYS.slice(0, 2)) });
  assert.equal(statusOf(lines, "treasury-channels"), "FAIL");
  assert.equal(exitCode, 1);
});

test("channels: 3 active, two to Farmer1, is FAIL", async () => {
  const twoToFarmer = [PUB.Merchant1, PUB.Farmer1, PUB.Farmer1];
  const { exitCode, lines } = await run({ [K.channels]: channelsOut(twoToFarmer) });
  assert.equal(statusOf(lines, "treasury-channels"), "FAIL");
  assert.equal(exitCode, 1);
});

test("channels: 3 active with a foreign pubkey is FAIL", async () => {
  const foreign = [PUB.Merchant1, PUB.Farmer1, STRANGER];
  const { exitCode, lines } = await run({ [K.channels]: channelsOut(foreign) });
  assert.equal(statusOf(lines, "treasury-channels"), "FAIL");
  assert.equal(exitCode, 1);
});

test("channels: 4 active covering all 3 peers is FAIL", async () => {
  const fourChannels = [...SPOKE_KEYS, PUB.Farmer1];
  const { exitCode, lines } = await run({ [K.channels]: channelsOut(fourChannels) });
  assert.equal(statusOf(lines, "treasury-channels"), "FAIL");
  assert.equal(exitCode, 1);
});

test("(b) a missing container is CANNOT-LOOK, its dependents too, and the run exits 2", async () => {
  const present = CONTAINERS.filter((c) => c !== "polar-n1-Farmer1");
  const { exitCode, lines, calls, sleeps } = await run({
    [K.list]: listOut(present),
    [`inspect ${present.join(" ")}`]: inspectOut(present),
  });
  assert.equal(statusOf(lines, "containers"), "CANNOT-LOOK");
  assert.equal(statusOf(lines, "restart-counts-steady"), "CANNOT-LOOK");
  assert.equal(statusOf(lines, "synced-to-chain:Farmer1"), "CANNOT-LOOK");
  assert.equal(statusOf(lines, "treasury-peers"), "CANNOT-LOOK");
  assert.equal(statusOf(lines, "treasury-channels"), "CANNOT-LOOK");
  assert.equal(exitCode, 2);
  assert.ok(!calls.some((a) => a.includes("polar-n1-Farmer1")));
  assert.ok(!sleeps.includes(30_000), "no point waiting out a window that cannot be sampled");
});

test("(b) a sixth polar-n1 container is FAIL, and the other checks still run", async () => {
  const { exitCode, lines } = await run({ [K.list]: listOut([...CONTAINERS, "polar-n1-Extra"]) });
  assert.equal(statusOf(lines, "containers"), "FAIL");
  assert.match(lineOf(lines, "containers"), /polar-n1-Extra/);
  assert.equal(statusOf(lines, "treasury-peers"), "PASS");
  assert.equal(exitCode, 1);
});

test("(b) a stopped container is FAIL, and what needs it is CANNOT-LOOK", async () => {
  const stopped = inspectOut(CONTAINERS, { "polar-n1-Farmer1": { State: { Status: "exited" } } });
  const { exitCode, lines, calls } = await run({ [K.inspect]: stopped });
  assert.equal(statusOf(lines, "containers"), "FAIL");
  assert.equal(statusOf(lines, "synced-to-chain:Farmer1"), "CANNOT-LOOK");
  assert.equal(statusOf(lines, "treasury-peers"), "CANNOT-LOOK");
  assert.equal(exitCode, 2);
  assert.ok(!calls.some((a) => a.includes("exec") && a.includes("polar-n1-Farmer1")));
});

test("(b) one node's getinfo down: every check needing its pubkey is CANNOT-LOOK, never PASS", async () => {
  const { exitCode, lines } = await run({ [K.getinfo("Merchant1")]: bad("rpc down") });
  assert.equal(statusOf(lines, "synced-to-chain:Merchant1"), "CANNOT-LOOK");
  assert.equal(statusOf(lines, "treasury-peers"), "CANNOT-LOOK");
  assert.equal(statusOf(lines, "treasury-channels"), "CANNOT-LOOK");
  assert.equal(exitCode, 2);
});

// ─── (c) exit codes and output ────────────────────────────────────────────

test("(c) resolveExit: 2 wins over 1, REPAIRED counts as passed, nothing checked is not a pass", () => {
  assert.equal(resolveExit(["PASS", "PASS"]), 0);
  assert.equal(resolveExit(["PASS", "REPAIRED"]), 0);
  assert.equal(resolveExit(["PASS", "FAIL"]), 1);
  assert.equal(resolveExit(["PASS", "CANNOT-LOOK"]), 2);
  assert.equal(resolveExit(["FAIL", "CANNOT-LOOK"]), 2);
  assert.equal(resolveExit(["CANNOT-LOOK", "FAIL"]), 2);
  assert.equal(resolveExit([]), 2);
  // WARN (dev-safety R6, non-blocking) never sets the exit code by itself.
  assert.equal(resolveExit(["PASS", "WARN"]), 0);
  assert.equal(resolveExit(["WARN", "FAIL"]), 1);
  assert.equal(resolveExit(["WARN", "CANNOT-LOOK"]), 2);
});

test("(c) exit 2 wins over exit 1, end to end", async () => {
  const noRestartLine = COMPOSE.replace("    restart: unless-stopped\n", "");
  const { exitCode, lines } = await run(
    { [K.channels]: bad("listchannels errored") },
    { compose: noRestartLine },
  );
  assert.equal(statusOf(lines, "compose-restart-policy"), "FAIL");
  assert.equal(statusOf(lines, "treasury-channels"), "CANNOT-LOOK");
  assert.equal(exitCode, 2);
  assert.match(lines.at(-1), / exit=2$/);
});

test("(c) line format: UTC timestamp, status, check name, value; then a timestamped summary", async () => {
  const { lines } = await run(allStale());
  for (const line of lines.slice(0, -1)) {
    assert.match(line, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z (PASS|FAIL|REPAIRED|WARN|CANNOT-LOOK) \S+ \S/);
  }
  assert.equal(
    lines.at(-1),
    "2026-10-30T16:00:00.000Z summary pass=10 fail=4 repaired=0 warn=0 cannot-look=0 exit=1",
  );
});

for (const [label, failure] of [
  ["exits non-zero", bad("Cannot connect to the Docker daemon")],
  ["rejects", new Error("spawn docker ENOENT")],
]) {
  test(`(c) CANNOT-LOOK exits 2, never 0, and prints no PASS: docker ${label}`, async () => {
    const { exitCode, lines, calls } = await run({ [K.version]: failure });
    assert.equal(exitCode, 2);
    for (const name of CHECKS) assert.equal(statusOf(lines, name), "CANNOT-LOOK");
    assert.deepEqual(passLines(lines), []);
    assert.ok(!lines.join("\n").includes("PASS"), "done-when 2 is checked with a plain grep");
    assert.equal(calls.length, 1, "nothing else is attempted once docker is unreachable");
  });
}

for (const [label, overrides, name] of [
  ["empty stdout", { [K.chain]: ok("") }, "bitcoind"],
  ["non-JSON stdout", { [K.chain]: ok("error: not json") }, "bitcoind"],
  ["blocks missing", { [K.chain]: ok('{"headers":1,"bestblockhash":"x","initialblockdownload":false}') }, "bitcoind"],
  ["initialblockdownload missing", { [K.chain]: ok(`{"blocks":1,"headers":1,"bestblockhash":"${HASH}"}`) }, "bitcoind"],
  ["blocks a string", { [K.chain]: chainOut({ blocks: "11769" }) }, "bitcoind"],
  ["block_hash missing", { [K.getinfo("Farmer1")]: getinfoOut("Farmer1", { block_hash: undefined }) }, "synced-to-chain:Farmer1"],
  ["synced_to_chain a string", { [K.getinfo("Farmer1")]: getinfoOut("Farmer1", { synced_to_chain: "true" }) }, "synced-to-chain:Farmer1"],
  ["identity_pubkey missing", { [K.getinfo("Farmer1")]: getinfoOut("Farmer1", { identity_pubkey: undefined }) }, "synced-to-chain:Farmer1"],
  ["peers absent", { [K.peers]: ok("{}") }, "treasury-peers"],
  ["a peer with no pub_key", { [K.peers]: ok('{"peers":[{}]}') }, "treasury-peers"],
  ["channels not an array", { [K.channels]: ok('{"channels":3}') }, "treasury-channels"],
  ["RestartCount missing", { [K.inspect]: inspectOut(CONTAINERS, { "polar-n1-Treasury": { RestartCount: undefined } }) }, "containers"],
  ["inspect short by one container", { [K.inspect]: inspectOut(CONTAINERS.slice(1)) }, "containers"],
  ["a listed name not a string", { [K.list]: ok("42\n") }, "containers"],
]) {
  test(`(c) unparsable output is CANNOT-LOOK, never PASS: ${label}`, async () => {
    const { exitCode, lines } = await run(overrides);
    assert.equal(statusOf(lines, name), "CANNOT-LOOK");
    assert.equal(exitCode, 2);
  });
}

// ─── (d) --repair: without it, nothing is written ─────────────────────────

test("(d) without --repair, a stale tip and a missing peer make no write", async () => {
  const { exitCode, lines, calls } = await run({
    ...allStale(),
    [K.peers]: peersOut(SPOKE_KEYS.slice(0, 2)),
  });
  assert.deepEqual(mineCalls(calls), []);
  assert.deepEqual(connectCalls(calls), []);
  assert.equal(statusOf(lines, "synced-to-chain:Treasury"), "FAIL");
  assert.equal(statusOf(lines, "treasury-peers"), "FAIL");
  assert.equal(exitCode, 1);
});

// ─── (d) stale tip ────────────────────────────────────────────────────────

test("(d) exact match: one mining call with these exact args, REPAIRED after the re-check", async () => {
  const { exitCode, lines, calls } = await run(
    { ...staleThenSynced(), [K.mine]: ok(`["${"ab".repeat(32)}"]`) },
    { repair: true },
  );
  assert.deepEqual(mineCalls(calls), [[
    "exec", "-u", "bitcoin", "polar-n1-backend1",
    "bitcoin-cli", "-regtest", "generatetodescriptor", "1", "raw(6a)",
  ]]);
  for (const node of ALL_NODES) assert.equal(statusOf(lines, `synced-to-chain:${node}`), "REPAIRED");
  assert.equal(statusOf(lines, "repair-stale-tip"), "REPAIRED");
  assert.equal(exitCode, 0);
});

test("(d) every LND is re-checked after the block, including one that was already synced", async () => {
  const overrides = {
    ...staleThenSynced(),
    [K.getinfo("Farmer1")]: getinfoOut("Farmer1"),
    [K.mine]: ok("[]"),
  };
  const { lines, calls } = await run(overrides, { repair: true });
  const farmerReads = calls.filter((a) => a.includes("polar-n1-Farmer1") && a.includes("getinfo"));
  assert.ok(farmerReads.length >= 2);
  assert.equal(statusOf(lines, "synced-to-chain:Farmer1"), "PASS");
  assert.equal(statusOf(lines, "synced-to-chain:Treasury"), "REPAIRED");
});

test("(d) height mismatch: no block is mined", async () => {
  const overrides = { ...allStale(), [K.getinfo("Treasury")]: staleOut("Treasury", { block_height: HEIGHT - 1 }) };
  const { exitCode, lines, calls } = await run(overrides, { repair: true });
  assert.deepEqual(mineCalls(calls), []);
  assert.equal(statusOf(lines, "repair-stale-tip"), "FAIL");
  assert.equal(exitCode, 1);
});

test("(d) hash mismatch: no block is mined", async () => {
  const overrides = { ...allStale(), [K.getinfo("Treasury")]: staleOut("Treasury", { block_hash: "ff".repeat(32) }) };
  const { exitCode, calls } = await run(overrides, { repair: true });
  assert.deepEqual(mineCalls(calls), []);
  assert.equal(exitCode, 1);
});

test("(d) two unsynced, one mismatched: the run mines nothing at all", async () => {
  const overrides = {
    [K.getinfo("Treasury")]: staleOut("Treasury"),
    [K.getinfo("Farmer1")]: staleOut("Farmer1", { block_height: HEIGHT - 1 }),
  };
  const { calls } = await run(overrides, { repair: true });
  assert.deepEqual(mineCalls(calls), []);
});

test("(d) an unreadable LND: no block is mined", async () => {
  const overrides = { ...allStale(), [K.getinfo("Farmer1")]: bad("rpc down") };
  const { exitCode, calls } = await run(overrides, { repair: true });
  assert.deepEqual(mineCalls(calls), []);
  assert.equal(exitCode, 2);
});

test("(d) an unreadable bitcoind: no block is mined", async () => {
  const { exitCode, calls } = await run({ ...allStale(), [K.chain]: bad("rpc down") }, { repair: true });
  assert.deepEqual(mineCalls(calls), []);
  assert.equal(exitCode, 2);
});

test("(d) still unsynced after the block: FAIL, and only the one block", async () => {
  const { exitCode, lines, calls, sleeps } = await run(
    { ...allStale(), [K.mine]: ok("[]") },
    { repair: true },
  );
  assert.equal(mineCalls(calls).length, 1);
  assert.equal(statusOf(lines, "repair-stale-tip"), "FAIL");
  assert.equal(statusOf(lines, "synced-to-chain:Treasury"), "FAIL");
  assert.ok(sleeps.length > 1, "the re-check polls rather than reading once");
  assert.equal(exitCode, 1);
});

test("(d) a failed mining command is FAIL, not CANNOT-LOOK", async () => {
  const { exitCode, lines } = await run(
    { ...allStale(), [K.mine]: bad("rpc error") },
    { repair: true },
  );
  assert.equal(statusOf(lines, "repair-stale-tip"), "FAIL");
  assert.equal(statusOf(lines, "synced-to-chain:Treasury"), "FAIL");
  assert.equal(exitCode, 1);
});

test("(d) an unreadable re-check: the repair is FAIL, the check is CANNOT-LOOK, exit 2", async () => {
  const { exitCode, lines } = await run(
    {
      ...staleThenSynced(),
      [K.getinfo("Farmer1")]: [staleOut("Farmer1"), bad("rpc down")],
      [K.mine]: ok("[]"),
    },
    { repair: true },
  );
  assert.equal(statusOf(lines, "repair-stale-tip"), "FAIL");
  assert.equal(statusOf(lines, "synced-to-chain:Farmer1"), "CANNOT-LOOK");
  assert.equal(exitCode, 2);
});

// ─── (d) missing peer ─────────────────────────────────────────────────────

test("(d) connect: exactly one, by hostname, for the missing expected peer; REPAIRED and exit 0", async () => {
  const { exitCode, lines, calls } = await run(
    {
      [K.peers]: [peersOut([PUB.Merchant1, PUB["External-Peer-1"]]), peersOut()],
      [K.connect("Farmer1")]: ok("{}"),
    },
    { repair: true },
  );
  assert.deepEqual(connectCalls(calls), [[
    "exec", "-u", "lnd", "polar-n1-Treasury", "lncli", "--network", "regtest",
    "connect", `${PUB.Farmer1}@Farmer1:9735`,
  ]]);
  assert.equal(statusOf(lines, "repair-peer:Farmer1"), "REPAIRED");
  assert.equal(statusOf(lines, "treasury-peers"), "REPAIRED");
  assert.equal(exitCode, 0);
});

test("(d) connect: never for an unexpected pubkey, no disconnect, and the unexpected peer stays a FAIL", async () => {
  const { exitCode, lines, calls } = await run(
    {
      [K.peers]: [
        peersOut([PUB.Merchant1, PUB["External-Peer-1"], STRANGER]),
        peersOut([...SPOKE_KEYS, STRANGER]),
      ],
      [K.connect("Farmer1")]: ok("{}"),
    },
    { repair: true },
  );
  assert.equal(connectCalls(calls).length, 1);
  assert.ok(!calls.some((a) => a.join(" ").includes(`connect ${STRANGER}`)));
  assert.equal(statusOf(lines, "repair-peer:Farmer1"), "REPAIRED");
  assert.equal(statusOf(lines, "treasury-peers"), "FAIL");
  assert.equal(exitCode, 1);
});

test("(d) connect: an unexpected peer alone makes no connect", async () => {
  const { calls, exitCode } = await run({ [K.peers]: peersOut([...SPOKE_KEYS, STRANGER]) }, { repair: true });
  assert.deepEqual(connectCalls(calls), []);
  assert.equal(exitCode, 1);
});

test("(d) connect error is FAIL, not CANNOT-LOOK", async () => {
  const { exitCode, lines } = await run(
    {
      [K.peers]: peersOut([PUB.Merchant1, PUB["External-Peer-1"]]),
      [K.connect("Farmer1")]: bad("connection refused"),
    },
    { repair: true },
  );
  assert.equal(statusOf(lines, "repair-peer:Farmer1"), "FAIL");
  assert.equal(statusOf(lines, "treasury-peers"), "FAIL");
  assert.equal(exitCode, 1);
});

test("(d) connect succeeded but the peer is still missing on re-check: FAIL", async () => {
  const { exitCode, lines } = await run(
    {
      [K.peers]: peersOut([PUB.Merchant1, PUB["External-Peer-1"]]),
      [K.connect("Farmer1")]: ok("{}"),
    },
    { repair: true },
  );
  assert.equal(statusOf(lines, "repair-peer:Farmer1"), "FAIL");
  assert.equal(statusOf(lines, "treasury-peers"), "FAIL");
  assert.equal(exitCode, 1);
});

test("(d) unreadable peer re-check: the repair is FAIL, the check is CANNOT-LOOK, exit 2", async () => {
  const { exitCode, lines } = await run(
    {
      [K.peers]: [peersOut([PUB.Merchant1, PUB["External-Peer-1"]]), bad("rpc down")],
      [K.connect("Farmer1")]: ok("{}"),
    },
    { repair: true },
  );
  assert.equal(statusOf(lines, "repair-peer:Farmer1"), "FAIL");
  assert.equal(statusOf(lines, "treasury-peers"), "CANNOT-LOOK");
  assert.equal(exitCode, 2);
});

test("(d) after a peer repair, channels get time to come back active", async () => {
  const { exitCode, lines } = await run(
    {
      [K.peers]: [peersOut([PUB.Merchant1, PUB["External-Peer-1"]]), peersOut()],
      [K.channels]: [channelsOut([PUB.Merchant1, PUB["External-Peer-1"]]), channelsOut()],
      [K.connect("Farmer1")]: ok("{}"),
    },
    { repair: true },
  );
  assert.equal(statusOf(lines, "treasury-channels"), "PASS");
  assert.equal(exitCode, 0);
});

// ─── (e) the other checks ─────────────────────────────────────────────────

test("(e) compose: read from the home directory at run time", async () => {
  const { composeReads } = await run();
  assert.deepEqual(composeReads, [path.join(os.homedir(), ".polar", "networks", "1", "docker-compose.yml")]);
});

test("(e) compose: backend1's restart line absent is FAIL, though the LNDs keep theirs", async () => {
  const noRestartLine = COMPOSE.replace("    restart: unless-stopped\n", "");
  const { exitCode, lines } = await run({}, { compose: noRestartLine });
  assert.equal(statusOf(lines, "compose-restart-policy"), "FAIL");
  assert.equal(exitCode, 1);
});

test("(e) compose: backend1 on a different policy is FAIL", async () => {
  const always = COMPOSE.replace("restart: unless-stopped", "restart: always");
  const { lines } = await run({}, { compose: always });
  assert.equal(statusOf(lines, "compose-restart-policy"), "FAIL");
  assert.match(lineOf(lines, "compose-restart-policy"), /restart=always/);
});

test("(e) compose: a quoted policy still reads as the policy", async () => {
  const quoted = COMPOSE.replace("restart: unless-stopped", "restart: 'unless-stopped'");
  const { lines } = await run({}, { compose: quoted });
  assert.equal(statusOf(lines, "compose-restart-policy"), "PASS");
});

test("(e) compose: file unreadable is CANNOT-LOOK", async () => {
  const { exitCode, lines } = await run({}, { compose: new Error("ENOENT: no such file") });
  assert.equal(statusOf(lines, "compose-restart-policy"), "CANNOT-LOOK");
  assert.equal(exitCode, 2);
});

test("(e) compose: no backend1 service in the file is CANNOT-LOOK", async () => {
  const noBackend = "services:\n  Farmer1:\n    restart: always\n";
  const { lines } = await run({}, { compose: noBackend });
  assert.equal(statusOf(lines, "compose-restart-policy"), "CANNOT-LOOK");
});

// ─── bitcoind-settings (2026-11-23) ───────────────────────────────────────

const SETTINGS = "bitcoind-settings";
const REPAIR_NAMED = /repair=docs\/dev-setup\.md#bitcoind-settingsjson /;

test("(m) bitcoind-settings: a good settings.json passes, read at the path backend1's volume and -regtest give", async () => {
  const { exitCode, lines, settingsReads } = await run();
  assert.equal(statusOf(lines, SETTINGS), "PASS");
  assert.deepEqual(settingsReads, [SETTINGS_PATH]);
  assert.equal(lineOf(lines, SETTINGS).split(" ").slice(3).join(" "), `file=${SETTINGS_PATH} bytes=193 parses=yes`);
  assert.equal(exitCode, 0);
});

for (const [label, text, says] of [
  ["empty (0 bytes), as the full disk left it", "", /empty \(0 bytes\)/],
  ["whitespace only", " \n", /empty \(2 bytes\)/],
  ["truncated mid-object", '{\n    "_warning_": "This file is auto', /does not parse \(/],
  ["not JSON at all", "\0\0\0\0", /does not parse \(/],
  ["JSON, but not an object", "[]", /is not a JSON object/],
  ["JSON null", "null", /is not a JSON object/],
]) {
  test(`(m) bitcoind-settings: ${label} is FAIL, naming the file and the documented repair`, async () => {
    const { exitCode, lines } = await run({}, { settings: text });
    assert.equal(statusOf(lines, SETTINGS), "FAIL");
    const line = lineOf(lines, SETTINGS);
    assert.ok(line.includes(`file=${SETTINGS_PATH} `), line);
    assert.match(line, says);
    assert.match(line, REPAIR_NAMED);
    assert.equal(exitCode, 1);
  });
}

test("(m) bitcoind-settings: an absent file is FAIL (bitcoind writes one at start, so a running network has one), naming the repair", async () => {
  const absent = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
  const { exitCode, lines } = await run({}, { settings: absent });
  assert.equal(statusOf(lines, SETTINGS), "FAIL");
  assert.match(lineOf(lines, SETTINGS), / absent repair=/);
  assert.equal(exitCode, 1);
});

test("(m) bitcoind-settings: a file it cannot read for another reason is CANNOT-LOOK, never a PASS", async () => {
  const denied = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  const { exitCode, lines } = await run({}, { settings: denied });
  assert.equal(statusOf(lines, SETTINGS), "CANNOT-LOOK");
  assert.match(lineOf(lines, SETTINGS), /unreadable: EACCES/);
  assert.equal(exitCode, 2);
});

test("(m) bitcoind-settings: --repair does not touch it — the same FAIL, no write, nothing mined or connected for it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "preflight-settings-"));
  const file = path.join(dir, "settings.json");
  fs.writeFileSync(file, "");
  const before = fs.statSync(file, { bigint: true });
  const lines = [];
  const calls = [];
  const responses = healthy();
  const { exitCode } = await runPreflight({
    docker: async (args) => { calls.push(args); return responses[args.join(" ")] ?? bad("unplanned"); },
    ps: async () => ok(QUIET_PS), readCompose: async () => COMPOSE,
    readSettings: (f) => { assert.equal(f, SETTINGS_PATH); return fs.promises.readFile(file, "utf8"); },
    sleep: async () => {}, print: (line) => lines.push(line), env: {}, repair: true,
    sqlite: emptyLedger, home: FAKE_HOME, copyFile: guardedCopy,
  });
  assert.equal(statusOf(lines, SETTINGS), "FAIL");
  assert.equal(exitCode, 1);
  const after = fs.statSync(file, { bigint: true });
  assert.deepEqual([after.size, after.mtimeNs, after.ino], [before.size, before.mtimeNs, before.ino], "the file is untouched");
  assert.deepEqual(fs.readdirSync(dir), ["settings.json"], "nothing beside it: no move-aside, no new file");
  assert.deepEqual(mineCalls(calls), []);
  assert.deepEqual(connectCalls(calls), []);
  assert.ok(!lines.some((l) => / REPAIRED /.test(l)), lines.join("\n"));
});

test("(m) bitcoind-settings: the path follows backend1's volume line; the datadir's top-level copy is not the one read", async () => {
  const moved = COMPOSE.replace("./volumes/bitcoind/backend1:", "./elsewhere/b1:");
  const { lines, settingsReads } = await run({}, { compose: moved });
  assert.deepEqual(settingsReads, [path.join(os.homedir(), ".polar", "networks", "1", "elsewhere", "b1", "regtest", "settings.json")]);
  assert.equal(statusOf(lines, SETTINGS), "PASS");
});

test("(m) bitcoind-settings: compose unreadable, no backend1, no datadir volume, or no -regtest — CANNOT-LOOK, the file never read", async () => {
  for (const [compose, says] of [
    [new Error("ENOENT: no such file"), /blocked-by=compose-restart-policy$/],
    ["services:\n  Farmer1:\n    restart: always\n", /compose file has no backend1 service/],
    [COMPOSE.replace("      - ./volumes/bitcoind/backend1:/home/bitcoin/.bitcoin\n", ""), /no volume onto \/home\/bitcoin\/\.bitcoin/],
    [COMPOSE.replace(" -regtest=1", ""), /does not run bitcoind with -regtest/],
  ]) {
    const { exitCode, lines, settingsReads } = await run({}, { compose });
    assert.equal(statusOf(lines, SETTINGS), "CANNOT-LOOK");
    assert.match(lineOf(lines, SETTINGS), says);
    assert.deepEqual(settingsReads, []);
    assert.equal(exitCode, 2);
  }
});

test("(m) bitcoind-settings: docker unreachable blocks it like every other check", async () => {
  const { lines, settingsReads } = await run({ [K.version]: bad("Cannot connect to the Docker daemon") });
  assert.match(lineOf(lines, SETTINGS), /CANNOT-LOOK bitcoind-settings blocked-by=docker-endpoint$/);
  assert.deepEqual(settingsReads, []);
});

for (const line of [
  "1001 /home/user/Downloads/polar-linux-x86_64-v4.0.0.AppImage",
  "1002 ./polar-linux-x86_64-v4.0.0.AppImage --no-sandbox",
  "1003 /tmp/.mount_polar-AbCdEf/polar --no-sandbox",
  "1004 /tmp/.mount_polar-AbCdEf/polar --type=renderer --enable-crash-reporter",
  "1005 /tmp/.mount_Polar.AxYz12/polar",
  "1006 /tmp/.mount_polar-AbCdEf/AppRun",
]) {
  test(`(e) polar running: FAIL for ${line}`, async () => {
    const { exitCode, lines } = await run({}, { ps: ok(`${QUIET_PS}${line}\n`) });
    assert.equal(statusOf(lines, "polar-not-running"), "FAIL");
    assert.match(lineOf(lines, "polar-not-running"), new RegExp(line.split(" ")[0]));
    assert.equal(exitCode, 1);
  });
}

for (const line of [
  "2001 lnd --noseedbackup --alias=Treasury --bitcoind.rpchost=polar-n1-backend1",
  "2002 bitcoind -server=1 -regtest=1",
  "2003 claude --worktree polar-gate",
  "2004 node scripts/polar-preflight.mjs",
  "2005 ls -la /home/user/Downloads/polar-linux-x86_64-v4.0.0.AppImage",
  "2006 /bin/bash -c unsquashfs -l ~/Downloads/polar-linux-x86_64-v4.0.0.AppImage",
  "2007 vim /tmp/.mount_polar-AbCdEf/polar",
]) {
  test(`(e) polar decoy: PASS for ${line}`, async () => {
    const { lines } = await run({}, { ps: ok(`${QUIET_PS}${line}\n`) });
    assert.equal(statusOf(lines, "polar-not-running"), "PASS");
  });
}

for (const [label, response] of [
  ["exits non-zero", bad("ps: error")],
  ["rejects", new Error("spawn ps ENOENT")],
  ["prints nothing", ok("")],
  ["prints no process lines", ok("not a process table\n")],
]) {
  test(`(e) polar probe ${label}: CANNOT-LOOK, never PASS`, async () => {
    const { exitCode, lines } = await run({}, { ps: response });
    assert.equal(statusOf(lines, "polar-not-running"), "CANNOT-LOOK");
    assert.equal(exitCode, 2);
  });
}

test("(e) restart counts: two samples about 30 seconds apart", async () => {
  const { lines, sleeps, calls } = await run();
  assert.equal(sleeps.filter((ms) => ms === 30_000).length, 1);
  assert.equal(calls.filter((a) => a.join(" ") === K.inspect).length, 2);
  assert.equal(statusOf(lines, "restart-counts-steady"), "PASS");
});

test("(e) restart counts: a change is FAIL and names the container", async () => {
  const { exitCode, lines } = await run({
    [K.inspect]: [
      inspectOut(),
      inspectOut(CONTAINERS, { "polar-n1-Treasury": { RestartCount: 3 } }),
    ],
  });
  assert.equal(statusOf(lines, "restart-counts-steady"), "FAIL");
  assert.match(lineOf(lines, "restart-counts-steady"), /polar-n1-Treasury/);
  assert.equal(exitCode, 1);
});

test("(e) restart counts: an unreadable second sample is CANNOT-LOOK", async () => {
  const { exitCode, lines } = await run({ [K.inspect]: [inspectOut(), bad("inspect failed")] });
  assert.equal(statusOf(lines, "restart-counts-steady"), "CANNOT-LOOK");
  assert.equal(exitCode, 2);
});

test("(e) logs: the script reads none, repair or not", async () => {
  const quiet = await run();
  const repairing = await run({ ...staleThenSynced(), [K.mine]: ok("[]") }, { repair: true });
  for (const { calls } of [quiet, repairing]) {
    assert.ok(!calls.some((a) => a.includes("logs") || a.includes("--since")));
  }
  assert.doesNotMatch(fs.readFileSync(SCRIPT, "utf8"), /--since/);
});

test("(e) bitcoind: blocks != headers is FAIL", async () => {
  const { exitCode, lines } = await run({ [K.chain]: chainOut({ headers: HEIGHT + 1 }) });
  assert.equal(statusOf(lines, "bitcoind"), "FAIL");
  assert.equal(exitCode, 1);
});

test("(e) bitcoind: the IBD value is printed as observed, not tested", async () => {
  const { lines } = await run({ [K.chain]: chainOut({ initialblockdownload: true }) });
  assert.equal(statusOf(lines, "bitcoind"), "PASS");
  assert.match(lineOf(lines, "bitcoind"), /initialblockdownload=true/);
});

test("(e) docker endpoint: DOCKER_HOST is reported when set, the context otherwise", async () => {
  const fromContext = await run();
  assert.match(lineOf(fromContext.lines, "docker-endpoint"), /context=default server=29\.9\.1/);
  const fromEnv = await run({}, { env: { DOCKER_HOST: "unix:///run/user/1000/docker.sock" } });
  assert.match(lineOf(fromEnv.lines, "docker-endpoint"), /DOCKER_HOST=unix:\/\/\/run\/user\/1000\/docker\.sock/);
  assert.ok(!fromEnv.calls.some((a) => a[0] === "context"));
});

// ─── (h) the pin ──────────────────────────────────────────────────────────

// Tightened 2026-11-30 (fix/node-version-check) from "the Node major" to the
// shared rule: today's .nvmrc is a full version, so the patch must match too.
test("(h) running under the Node pinned in .nvmrc (exact when the pin is a full version)", () => {
  const nvmrc = fs.readFileSync(path.join(ROOT, ".nvmrc"), "utf8");
  assert.equal(checkNodeVersion({ nvmrc }), null, `process.version ${process.version}, .nvmrc ${nvmrc.trim()}`);
  console.log(`process.version ${process.version}, .nvmrc ${nvmrc.trim()}`);
});

// A real Node other than .nvmrc's, for the CLI control. NODE_MISMATCH_BIN
// overrides the default; a missing binary fails the test, never skips it.
function mismatchedNode() {
  const bin = process.env.NODE_MISMATCH_BIN ?? path.join(os.homedir(), ".nvm", "versions", "node", "v20.20.2", "bin", "node");
  assert.ok(fs.existsSync(bin), `no mismatched Node at ${bin}: nvm install 20.20.2, or set NODE_MISMATCH_BIN`);
  return bin;
}

// main() refuses a wrong Node first: before the argument check, the lock and
// any check. `version` and `readNvmrc` are injected; run is a stub.
async function mainUnder(version, nvmrc, args = []) {
  const runs = [];
  const errors = [];
  const exitCode = await main(args, {
    env: { HARNESS_HOLDER: "nobody" }, home: fs.mkdtempSync(path.join(os.tmpdir(), "preflight-node-")),
    err: (line) => errors.push(line), version, readNvmrc: () => nvmrc,
    run: async (opts) => { runs.push(opts); return { exitCode: 0 }; },
  });
  return { exitCode, runs, stderr: errors.join("\n") };
}

test("(h) node pin: a mismatched Node is refused, exit 2, one line naming both versions and the fix, before the argument check", async () => {
  for (const args of [[], ["--repiar"]]) {
    const r = await mainUnder("v20.20.2", "24.22.3\n", args);
    assert.equal(r.exitCode, 2);
    assert.equal(r.stderr.split("\n").length, 1, r.stderr);
    assert.match(r.stderr, /^polar-preflight: node-version-check: refused — running Node v20\.20\.2, \.nvmrc requires v24\.22\.3; fix: v=\$\(cat [^)]*\.nvmrc\) && case \$v in ''\|\*\[!0-9\.\]\*\) false;; esac && PATH="\$HOME\/\.nvm\/versions\/node\/v\$v\/bin:\$PATH" node scripts\/polar-preflight\.mjs/);
    assert.deepEqual(r.runs, []);
  }
  // Another patch of the pinned major is still refused: the rule is exact, not the major.
  const patch = await mainUnder("v24.22.0", "24.22.3\n");
  assert.equal(patch.exitCode, 2);
  assert.match(patch.stderr, /running Node v24\.22\.0, \.nvmrc requires v24\.22\.3/);
});

test("(h) node pin: the matching Node passes on to the lock, a major-only pin passes any patch, a malformed pin is refused", async () => {
  // Past the pin, the next refusal is the lock's: proof the Node check passed.
  for (const [version, nvmrc] of [["v24.22.3", "24.22.3\n"], ["v24.22.0", "24\n"], ["v24.1.9", " 24 "]]) {
    const r = await mainUnder(version, nvmrc);
    assert.equal(r.exitCode, 2, `${version} / ${JSON.stringify(nvmrc)}`);
    assert.match(r.stderr, /^polar-preflight: slot 1 refused: no lock/, `${version} / ${JSON.stringify(nvmrc)}: ${r.stderr}`);
  }
  const otherMajor = await mainUnder("v20.20.2", "24\n");
  assert.match(otherMajor.stderr, /^polar-preflight: node-version-check: refused — running Node v20\.20\.2, \.nvmrc requires v24\.x; fix: v=\$\(cat [^)]*\.nvmrc\) && nvm exec "\$v" node scripts\/polar-preflight\.mjs$/);
  for (const nvmrc of ["v24.22.3", "lts/*", "24.22", "", "24.22.3.1", "node"]) {
    const r = await mainUnder("v24.22.3", nvmrc);
    assert.equal(r.exitCode, 2, JSON.stringify(nvmrc));
    assert.match(r.stderr, /^polar-preflight: node-version-check: \.nvmrc is malformed: /, JSON.stringify(nvmrc));
    assert.deepEqual(r.runs, []);
  }
});

test("(h) node pin: the CLI under a real Node 20 is refused, exit 2, and calls no docker", () => {
  const node20 = mismatchedNode();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "preflight-node20-"));
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  const log = path.join(home, "stub.log");
  fs.writeFileSync(path.join(bin, "docker"), '#!/bin/sh\necho "docker $*" >> "$STUB_LOG"\nexit 1\n', { mode: 0o755 });
  const r = spawnSync(node20, [SCRIPT], { encoding: "utf8", timeout: 60_000, env: { PATH: bin, HOME: home, STUB_LOG: log } });
  assert.equal(r.error, undefined, `could not run ${node20}: ${r.error}`);
  console.log(`exit=${r.status} stderr=${r.stderr.trim()}`);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^polar-preflight: node-version-check: refused — running Node v20\./);
  assert.equal(fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "", "", "docker must not be called");
});

// ─── (i) slots: HARNESS_SLOT picks the Polar network (H10) ─────────────────
// Added with scripts/harness-slot.mjs. Every case above runs with env {} and so
// is slot 1, unchanged. These run through their own fake, because slot N reads
// networks.json, which run() above does not inject.

import { preflightTargets } from "./polar-preflight.mjs";

const slotNodes = (names = ALL_NODES) => ({
  bitcoin: [{ name: "backend1", ports: {} }],
  lightning: names.map((name, i) => ({ name, ports: { grpc: 10008 + i } })),
});
const SLOT_NETWORKS = {
  networks: [
    { id: 1, name: "bitcorn-dev", nodes: slotNodes() },
    { id: 2, name: "bitcorn-dev-2", nodes: slotNodes() },
  ],
};
const T2 = preflightTargets(2);
const lncli2 = (name, ...rest) => `exec -u lnd polar-n2-${name} lncli --network regtest ${rest.join(" ")}`;
const healthy2 = () => ({
  [K.version]: ok('"29.9.1"\n'),
  [K.context]: ok("default\n"),
  "ps -a --filter name=^polar-n2- --format {{json .Names}}": listOut(T2.containers),
  [`inspect ${T2.containers.join(" ")}`]: inspectOut(T2.containers),
  "exec -u bitcoin polar-n2-backend1 bitcoin-cli -regtest getblockchaininfo": chainOut(),
  ...Object.fromEntries(ALL_NODES.map((n) => [lncli2(n, "getinfo"), getinfoOut(n)])),
  [lncli2("Treasury", "listpeers")]: peersOut(),
  [lncli2("Treasury", "listchannels", "--active_only")]: channelsOut(),
  [lncli2("Treasury", "listunspent")]: ok(JSON.stringify({ utxos: [] })),
});

async function runSlot(slot, { networks = SLOT_NETWORKS, psOut = ok(QUIET_PS) } = {}) {
  const responses = healthy2();
  const calls = [];
  const unplanned = [];
  const composeReads = [];
  const lines = [];
  let networkReads = 0;
  const { exitCode } = await runPreflight({
    docker: async (args) => {
      calls.push(args);
      const key = args.join(" ");
      if (!(key in responses)) {
        unplanned.push(key);
        throw new Error(`unplanned docker call: ${key}`);
      }
      return responses[key];
    },
    ps: async () => psOut,
    readCompose: async (file) => { composeReads.push(file); return COMPOSE; }, readSettings: readGoodSettings,
    readNetworks: async () => { networkReads += 1; return networks; },
    sleep: async () => {},
    now: () => new Date("2026-10-30T16:00:00.000Z"),
    print: (line) => lines.push(line),
    env: { HARNESS_SLOT: slot },
    sqlite: emptyLedger,
    home: FAKE_HOME,
    copyFile: guardedCopy,
  });
  for (const args of calls) assert.ok(!FORBIDDEN_DOCKER_VERBS.has(args[0]), `forbidden docker verb: ${args.join(" ")}`);
  return { exitCode, lines, calls, unplanned, composeReads, networkReads };
}

test("(i) slot 2, healthy: every check passes against polar-n2- and network 2's compose file, with no network-1 call", async () => {
  const { exitCode, lines, calls, unplanned, composeReads } = await runSlot("2");
  assert.deepEqual(unplanned, []);
  assert.equal(exitCode, 0, lines.join("\n"));
  assert.match(lineOf(lines, "slot") ?? "(no slot line)", / PASS slot slot=2 network=2 name=bitcorn-dev-2$/);
  for (const name of CHECKS) assert.equal(statusOf(lines, name), "PASS");
  assert.deepEqual(composeReads, [path.join(os.homedir(), ".polar", "networks", "2", "docker-compose.yml")]);
  assert.ok(calls.some((a) => a.join(" ") === "ps -a --filter name=^polar-n2- --format {{json .Names}}"));
  assert.ok(!calls.some((a) => a.join(" ").includes("polar-n1-")), "a slot-2 run touched network 1");
});

test("(i) slot 2: a running Polar GUI still fails the preflight, because the check stays host-wide (D10)", async () => {
  const gui = ok(`${QUIET_PS}1001 /home/user/Downloads/polar-linux-x86_64-v4.0.0.AppImage\n`);
  const { exitCode, lines } = await runSlot("2", { psOut: gui });
  assert.equal(statusOf(lines, "polar-not-running"), "FAIL");
  assert.equal(exitCode, 1);
});

test("(i) slot 2 with no bitcorn-dev-2: CANNOT-LOOK for every check, exit 2, no docker call", async () => {
  const { exitCode, lines, calls } = await runSlot("2", { networks: { networks: [SLOT_NETWORKS.networks[0]] } });
  assert.equal(exitCode, 2);
  assert.match(lineOf(lines, "slot") ?? "(no slot line)", /CANNOT-LOOK slot slot 2: no Polar network with the name bitcorn-dev-2/);
  for (const name of CHECKS) assert.equal(statusOf(lines, name), "CANNOT-LOOK");
  assert.deepEqual(passLines(lines), []);
  assert.deepEqual(calls, []);
});

test("(i) slot 2 whose network's node names differ (D16): CANNOT-LOOK, exit 2", async () => {
  const renamed = { networks: [{ id: 2, name: "bitcorn-dev-2", nodes: slotNodes(["Treasury", "Merchant1", "Farmer2", "External-Peer-1"]) }] };
  const { exitCode, lines, calls } = await runSlot("2", { networks: renamed });
  assert.equal(exitCode, 2);
  assert.match(lineOf(lines, "slot") ?? "(no slot line)", /CANNOT-LOOK slot .*Farmer2.*not the five/);
  assert.deepEqual(calls, []);
});

test("(i) an unparseable HARNESS_SLOT is CANNOT-LOOK, exit 2", async () => {
  const { exitCode, lines } = await runSlot("two");
  assert.equal(exitCode, 2);
  assert.match(lineOf(lines, "slot") ?? "(no slot line)", /HARNESS_SLOT must be/);
});

test("(i) slot 1, given as HARNESS_SLOT=1, reads no networks.json and prints no slot line", async () => {
  const { lines, networkReads } = await runSlot("1");
  assert.equal(networkReads, 0);
  assert.equal(lineOf(lines, "slot"), undefined);
});

// ─── (j) the lock (H14): the CLI refuses unless HARNESS_HOLDER holds the slot's lock ──

const lockHome = () => fs.mkdtempSync(path.join(os.tmpdir(), "preflight-lock-"));
const lockFor = (home, target, holder = "harness-host") =>
  acquireLock({ home, target, holder, go: "Ethan, orchestrator chat 2026-11-10", host: "test-host" });

// main() with a stub in place of runPreflight, so no check runs and nothing is read.
async function mainWith(home, env, args = []) {
  const runs = [];
  const errors = [];
  const exitCode = await main(args, {
    env, home, err: (line) => errors.push(line),
    run: async (opts) => { runs.push(opts); return { exitCode: 0 }; },
  });
  return { exitCode, runs, stderr: errors.join("\n") };
}

test("(j) lock: with no lock the preflight refuses, exit 2, naming \"no lock\", and runs no check", async () => {
  const r = await mainWith(lockHome(), { HARNESS_HOLDER: "harness-host" });
  console.log(r.stderr);
  assert.equal(r.exitCode, 2);
  assert.match(r.stderr, /^polar-preflight: slot 1 refused: no lock/);
  assert.deepEqual(r.runs, []);
});

test("(j) lock: held by another holder, or with HARNESS_HOLDER unset, the preflight refuses naming the holder", async () => {
  const home = lockHome();
  lockFor(home, 1, "drive-mode");
  for (const env of [{ HARNESS_HOLDER: "harness-host" }, {}]) {
    const r = await mainWith(home, env);
    assert.equal(r.exitCode, 2, JSON.stringify(env));
    assert.match(r.stderr, /slot 1 refused: locked by "drive-mode"/, JSON.stringify(env));
    assert.deepEqual(r.runs, []);
  }
});

// 2026-11-23 (the setup-to-slot handoff): the slot's lock OR setup.lock, held by HARNESS_HOLDER; neither is refused.
test("(j) lock: setup.lock held by HARNESS_HOLDER lets the preflight run, with no slot lock and in the handoff", async () => {
  const home = lockHome();
  lockFor(home, "setup", "polar-setup");
  const env = { HARNESS_HOLDER: "polar-setup" };
  const setupOnly = await mainWith(home, env, ["--repair"]);
  console.log(`setup only: exit ${setupOnly.exitCode} ${setupOnly.stderr}`);
  assert.equal(setupOnly.exitCode, 0, setupOnly.stderr);
  assert.deepEqual(setupOnly.runs, [{ repair: true, env }]);
  lockFor(home, 1, "polar-setup"); // the handoff's middle: setup and the slot, one holder
  const both = await mainWith(home, env);
  assert.equal(both.exitCode, 0, both.stderr);
  assert.deepEqual(both.runs, [{ repair: false, env }]);
});

test("(j) lock: setup.lock held by another holder, or with HARNESS_HOLDER unset, the preflight refuses naming it", async () => {
  const home = lockHome();
  lockFor(home, "setup", "polar-setup");
  for (const env of [{ HARNESS_HOLDER: "harness-host" }, {}]) {
    const r = await mainWith(home, env);
    console.log(`${JSON.stringify(env)}: exit ${r.exitCode} ${r.stderr}`);
    assert.equal(r.exitCode, 2, JSON.stringify(env));
    assert.match(r.stderr, /slot 1 refused: setup\.lock is held by "polar-setup"/, JSON.stringify(env));
    assert.deepEqual(r.runs, []);
  }
});

test("(j) lock: under setup.lock it still refuses when another holder has the slot, and an unreadable setup.lock", async () => {
  const home = lockHome();
  lockFor(home, 1, "drive-mode");
  // The both-held state a race or a forced write produces: setup written directly beside another's slot.
  fs.writeFileSync(path.join(lockDir(home), "setup.lock"), JSON.stringify({ holder: "polar-setup", go: "x", acquired_at: "x", host: "x", slot: "setup" }));
  const r = await mainWith(home, { HARNESS_HOLDER: "polar-setup" });
  assert.equal(r.exitCode, 2);
  assert.match(r.stderr, /slot 1 refused: locked by "drive-mode", not HARNESS_HOLDER "polar-setup"/);
  assert.deepEqual(r.runs, []);
  const garbled = lockHome();
  fs.mkdirSync(lockDir(garbled), { recursive: true });
  fs.writeFileSync(path.join(lockDir(garbled), "setup.lock"), "{ not json\n");
  const u = await mainWith(garbled, { HARNESS_HOLDER: "(unreadable lock file)" });
  assert.equal(u.exitCode, 2);
  assert.match(u.stderr, /setup's lock file .* is unreadable/);
  assert.deepEqual(u.runs, []);
});

test("(j) lock: the slot comes from HARNESS_SLOT, so slot 1's lock does not let slot 2's preflight run", async () => {
  const home = lockHome();
  lockFor(home, 1);
  const r = await mainWith(home, { HARNESS_HOLDER: "harness-host", HARNESS_SLOT: "2" });
  assert.equal(r.exitCode, 2);
  assert.match(r.stderr, /slot 2 refused: no lock/);
  assert.deepEqual(r.runs, []);
});

test("(j) lock: with the matching HARNESS_HOLDER the preflight runs, passing --repair and the environment through", async () => {
  const home = lockHome();
  lockFor(home, 1);
  const env = { HARNESS_HOLDER: "harness-host" };
  const plain = await mainWith(home, env);
  assert.equal(plain.exitCode, 0, plain.stderr);
  assert.deepEqual(plain.runs, [{ repair: false, env }]);
  const repair = await mainWith(home, env, ["--repair"]);
  assert.deepEqual(repair.runs, [{ repair: true, env }]);
});

test("(j) lock: an unknown flag is still named before the lock is checked", async () => {
  const r = await mainWith(lockHome(), {}, ["--repiar"]);
  assert.equal(r.exitCode, 2);
  assert.match(r.stderr, /unknown argument --repiar/);
  assert.deepEqual(r.runs, []);
});

// The real entry point, in a sandbox: a temporary HOME with no lock, and a PATH
// whose docker and ps are stubs that record any call, so a broken refusal shows
// as a recorded call and still reaches no harness.
test("(j) lock, cli: the real entry point refuses with no lock, exit 2, printing no check line and calling nothing", () => {
  const home = lockHome();
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  const log = path.join(home, "stub.log");
  const stub = '#!/bin/sh\necho "${0##*/} $*" >> "$STUB_LOG"\nexit 1\n';
  for (const name of ["docker", "ps"]) fs.writeFileSync(path.join(bin, name), stub, { mode: 0o755 });
  const r = spawnSync(process.execPath, [SCRIPT], {
    encoding: "utf8", timeout: 60_000, env: { PATH: bin, HOME: home, STUB_LOG: log, HARNESS_HOLDER: "harness-host" },
  });
  console.log(`exit=${r.status} stderr=${r.stderr.trim()}`);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /^polar-preflight: slot 1 refused: no lock/);
  assert.equal(fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "", "", "docker and ps must not be called");
});

// ─── (k) deposit UTXOs with no ledger row (dev-safety R6) ─────────────────
// A UTXO at a deposit address that is in neither subscription_payment nor
// subscription_pending_attribution is one the detector would credit at its next
// scan (detector.ts:115, :189-204). These run the real sqlite3 against a fixture
// treasury DB built from migration 036, and the fake docker for the wallet.

import * as preflight from "./polar-preflight.mjs";

const MIGRATION_036 = path.join(ROOT, "app", "api", "src", "db", "migrations", "036_member_subscription.sql");
const DEPOSIT_A = "bcrt1qdepositaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const DEPOSIT_B = "bcrt1qdepositbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const OTHER_ADDR = "bcrt1pnotadepositcccccccccccccccccccccccccccccc";
const TX_UNLEDGERED = "11".repeat(32);
const TX_PAYMENT = "22".repeat(32);
const TX_PENDING = "33".repeat(32);
const TX_OTHER = "44".repeat(32);

function sqliteRun(db, sql) {
  const r = spawnSync("sqlite3", [db], { input: sql, encoding: "utf8" });
  assert.equal(r.status, 0, `fixture sqlite3 failed: ${r.stderr}`);
  return r.stdout;
}

// A fake HOME whose slot-1 treasury DB (dataDir(1, "treasury")/db) holds two
// members, one onchain payment and one pending attribution. WAL mode, as the
// API sets it (db/index.ts:16); closed cleanly, so no -wal or -shm is left.
function ledgerHome({ dropPending = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "preflight-ledger-"));
  const dir = path.join(home, ".bitcorn-dev", "treasury", "db");
  fs.mkdirSync(dir, { recursive: true });
  const db = path.join(dir, "bitcorn.sqlite");
  sqliteRun(db, "PRAGMA journal_mode=WAL;\n" + fs.readFileSync(MIGRATION_036, "utf8"));
  sqliteRun(db, `
    INSERT INTO subscription (member_pubkey, deposit_address, derivation_path, paid_through, created_at, current_tier)
      VALUES ('${PUB.Merchant1}', '${DEPOSIT_A}', 'label-a', 0, 0, 'prepay'),
             ('${PUB.Farmer1}', '${DEPOSIT_B}', 'label-b', 0, 0, 'prepay');
    INSERT INTO subscription_payment (member_pubkey, txid, vout, amount_sats, received_at, confirmed_at, period_extension_days, kind)
      VALUES ('${PUB.Merchant1}', '${TX_PAYMENT}', 0, 50000, 0, 0, 30, 'onchain');
    INSERT INTO subscription_pending_attribution (txid, vout, amount_sats, member_pubkey, received_at, confirmed_at, reason)
      VALUES ('${TX_PENDING}', 1, 100, '${PUB.Farmer1}', 0, 0, 'underpaid');
    ${dropPending ? "DROP TABLE subscription_pending_attribution;" : ""}
  `);
  return { home, db };
}

const utxo = (address, outpoint) => ({
  address_type: 0, address, amount_sat: 50000, pk_script: "00", outpoint, confirmations: 3,
});
const utxosOut = (list) => ok(JSON.stringify({ utxos: list }));
const K_UTXOS = K.utxos;
const LEDGER_CHECK = "deposit-utxos-unledgered";

// The whole preflight, healthy apart from what a case sets, with the real
// sqlite3 runner (runPreflight's default) and the fixture HOME. Each run gets
// its own temp root for the check's copy, which must be empty afterwards,
// whatever the outcome: the copy is deleted on success and on failure.
async function runLedger({ home, wallet, sqlite, copyFile, repair = false }) {
  const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "preflight-tmproot-"));
  const responses = { ...healthy(), [K_UTXOS]: wallet };
  const calls = [];
  const lines = [];
  const sleeps = [];
  const { exitCode } = await runPreflight({
    docker: async (args) => {
      calls.push(args);
      const key = args.join(" ");
      if (!(key in responses)) throw new Error(`unplanned docker call: ${key}`);
      const r = responses[key];
      if (r instanceof Error) throw r;
      return r;
    },
    ps: async () => ok(QUIET_PS),
    readCompose: async () => COMPOSE, readSettings: readGoodSettings,
    sleep: async (ms) => { sleeps.push(ms); },
    now: () => new Date("2026-11-13T16:00:00.000Z"),
    print: (line) => lines.push(line),
    env: {},
    repair,
    home,
    tmpdir,
    ...(sqlite ? { sqlite } : {}),
    ...(copyFile ? { copyFile } : {}),
  });
  console.log(lineOf(lines, LEDGER_CHECK) ?? "(no deposit-utxos-unledgered line)");
  assert.deepEqual(fs.readdirSync(tmpdir), [], "the check left its temporary copy behind");
  return { exitCode, lines, calls, sleeps };
}

test("(k) an outpoint at a deposit address with no ledger row is reported: WARN, its outpoint, unledgered=1, exit 0", async () => {
  const { home } = ledgerHome();
  const { exitCode, lines } = await runLedger({ home, wallet: utxosOut([utxo(DEPOSIT_A, `${TX_UNLEDGERED}:0`)]) });
  assert.equal(statusOf(lines, LEDGER_CHECK), "WARN");
  assert.match(lineOf(lines, LEDGER_CHECK), / unledgered=1 /);
  assert.match(lineOf(lines, LEDGER_CHECK), new RegExp(`outpoints=\\[${TX_UNLEDGERED}:0\\]$`));
  assert.equal(lines.at(-1), "2026-11-13T16:00:00.000Z summary pass=13 fail=0 repaired=0 warn=1 cannot-look=0 exit=0");
  assert.equal(exitCode, 0);
});

test("(k) an outpoint in subscription_payment is not reported", async () => {
  const { home } = ledgerHome();
  const { exitCode, lines } = await runLedger({ home, wallet: utxosOut([utxo(DEPOSIT_A, `${TX_PAYMENT}:0`)]) });
  assert.equal(statusOf(lines, LEDGER_CHECK), "PASS");
  assert.match(lineOf(lines, LEDGER_CHECK), / at-deposit=1 unledgered=0 outpoints=\[\]$/);
  assert.equal(exitCode, 0);
});

test("(k) an outpoint in subscription_pending_attribution is not reported", async () => {
  const { home } = ledgerHome();
  const { exitCode, lines } = await runLedger({ home, wallet: utxosOut([utxo(DEPOSIT_B, `${TX_PENDING}:1`)]) });
  assert.equal(statusOf(lines, LEDGER_CHECK), "PASS");
  assert.match(lineOf(lines, LEDGER_CHECK), / at-deposit=1 unledgered=0 outpoints=\[\]$/);
  assert.equal(exitCode, 0);
});

test("(k) mixed: only the unledgered deposit outpoint is reported; a non-deposit address is ignored", async () => {
  const { home } = ledgerHome();
  const wallet = utxosOut([
    utxo(DEPOSIT_A, `${TX_UNLEDGERED}:0`),
    utxo(DEPOSIT_A, `${TX_PAYMENT}:0`),
    utxo(DEPOSIT_B, `${TX_PENDING}:1`),
    utxo(OTHER_ADDR, `${TX_OTHER}:0`),
  ]);
  const { exitCode, lines } = await runLedger({ home, wallet });
  assert.equal(statusOf(lines, LEDGER_CHECK), "WARN");
  assert.match(lineOf(lines, LEDGER_CHECK), / deposit-addresses=2 at-deposit=3 unledgered=1 outpoints=\[[0-9a-f]{64}:0\]$/);
  assert.match(lineOf(lines, LEDGER_CHECK), new RegExp(TX_UNLEDGERED));
  assert.equal(exitCode, 0);
});

test("(k) WARN does not hide a real failure: with a FAIL elsewhere the exit is still 1", async () => {
  const { home } = ledgerHome();
  const responses = { ...healthy(), [K_UTXOS]: utxosOut([utxo(DEPOSIT_A, `${TX_UNLEDGERED}:0`)]), [K.peers]: peersOut(SPOKE_KEYS.slice(0, 2)) };
  const lines = [];
  const { exitCode } = await runPreflight({
    docker: async (args) => responses[args.join(" ")] ?? bad("unplanned"),
    ps: async () => ok(QUIET_PS), readCompose: async () => COMPOSE, readSettings: readGoodSettings, sleep: async () => {},
    print: (line) => lines.push(line), env: {}, home,
  });
  assert.equal(statusOf(lines, LEDGER_CHECK), "WARN");
  assert.equal(statusOf(lines, "treasury-peers"), "FAIL");
  assert.equal(exitCode, 1);
});

// Loud failure: each case must be CANNOT-LOOK and a failing exit, never a PASS,
// a WARN or a zero. The exit is 2, the script's could-not-look code, which wins
// over 1 (header, EXIT CODES).
const assertLoud = ({ exitCode, lines }, reason) => {
  assert.equal(statusOf(lines, LEDGER_CHECK), "CANNOT-LOOK");
  assert.doesNotMatch(lineOf(lines, LEDGER_CHECK), /unledgered=/);
  assert.match(lineOf(lines, LEDGER_CHECK), reason);
  assert.equal(exitCode, 2);
};
const ONE_UNLEDGERED = utxosOut([utxo(DEPOSIT_A, `${TX_UNLEDGERED}:0`)]);

test("(k) loud: no treasury DB at the slot's path is CANNOT-LOOK, not a zero", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "preflight-ledger-"));
  assertLoud(await runLedger({ home, wallet: ONE_UNLEDGERED }), /treasury db could not be read: ENOENT/);
});

test("(k) loud: a file that is not a database is CANNOT-LOOK", async () => {
  const { home, db } = ledgerHome();
  fs.writeFileSync(db, "this is not a database\n".repeat(200));
  assertLoud(await runLedger({ home, wallet: ONE_UNLEDGERED }), /treasury db exited \d+: .*not a database/);
});

test("(k) loud: a DB with no subscription_pending_attribution table is CANNOT-LOOK", async () => {
  const { home } = ledgerHome({ dropPending: true });
  assertLoud(await runLedger({ home, wallet: ONE_UNLEDGERED }), /no such table: subscription_pending_attribution/);
});

test("(k) loud: sqlite3 that cannot run is CANNOT-LOOK", async () => {
  const { home } = ledgerHome();
  const sqlite = (args) => runCommand("/nonexistent/sqlite3", args);
  assertLoud(await runLedger({ home, wallet: ONE_UNLEDGERED, sqlite }), /treasury db could not run/);
});

test("(k) loud: listunspent exiting non-zero is CANNOT-LOOK", async () => {
  const { home } = ledgerHome();
  assertLoud(await runLedger({ home, wallet: bad("rpc error: wallet locked") }), /listunspent exited 1: rpc error/);
});

test("(k) loud: listunspent that does not run is CANNOT-LOOK", async () => {
  const { home } = ledgerHome();
  assertLoud(await runLedger({ home, wallet: new Error("spawn docker ETIMEDOUT") }), /listunspent could not run/);
});

test("(k) loud: listunspent output with no utxos array, or a utxo with no outpoint, is CANNOT-LOOK", async () => {
  const { home } = ledgerHome();
  assertLoud(await runLedger({ home, wallet: ok("{}") }), /listunspent has no array utxos/);
  assertLoud(await runLedger({ home, wallet: ok(JSON.stringify({ utxos: [{ address: DEPOSIT_A }] })) }),
    /listunspent has no string outpoint/);
});

test("(k) Treasury not running: the check is CANNOT-LOOK blocked-by=containers and reads nothing", async () => {
  const { home } = ledgerHome();
  const responses = {
    ...healthy(),
    [K_UTXOS]: ONE_UNLEDGERED,
    [K.inspect]: inspectOut(CONTAINERS, { "polar-n1-Treasury": { State: { Status: "exited" } } }),
  };
  const lines = [];
  const calls = [];
  const sqliteCalls = [];
  await runPreflight({
    docker: async (args) => { calls.push(args); return responses[args.join(" ")] ?? bad("unplanned"); },
    ps: async () => ok(QUIET_PS), readCompose: async () => COMPOSE, readSettings: readGoodSettings, sleep: async () => {},
    print: (line) => lines.push(line), env: {}, home,
    sqlite: async (args) => { sqliteCalls.push(args); return bad("must not be called"); },
  });
  assert.equal(statusOf(lines, LEDGER_CHECK), "CANNOT-LOOK");
  assert.match(lineOf(lines, LEDGER_CHECK), /blocked-by=containers$/);
  assert.deepEqual(sqliteCalls, []);
  assert.ok(!calls.some((a) => a.includes("listunspent")));
});

test("(k) read-only: a write through the check's own open fails, and the row count is unchanged", async () => {
  const { db } = ledgerHome();
  const count = () => sqliteRun(db, "SELECT count(*) FROM subscription_pending_attribution;").trim();
  assert.equal(count(), "1");
  const insert = `INSERT INTO subscription_pending_attribution (txid, vout, amount_sats, member_pubkey, received_at, confirmed_at, reason)
    VALUES ('${"55".repeat(32)}', 0, 1, '${PUB.Farmer1}', 0, 0, 'probe')`;
  const r = await runCommand("sqlite3", preflight.sqliteReadArgs(db, insert));
  console.log(`exit=${r.code} stderr=${r.stderr.trim()}`);
  assert.notEqual(r.code, 0, "the write succeeded");
  assert.match(r.stderr, /readonly/, "failed for another reason");
  assert.equal(count(), "1");
});

test("(k) read-only: with no -wal the check creates no -wal or -shm and leaves the DB's bytes unchanged", async () => {
  const { home, db } = ledgerHome();
  const sha = () => crypto.createHash("sha256").update(fs.readFileSync(db)).digest("hex");
  const before = sha();
  assert.deepEqual(fs.readdirSync(path.dirname(db)), ["bitcorn.sqlite"]);
  const plain = await runLedger({ home, wallet: ONE_UNLEDGERED });
  const repaired = await runLedger({ home, wallet: ONE_UNLEDGERED, repair: true });
  assert.equal(statusOf(plain.lines, LEDGER_CHECK), "WARN");
  assert.equal(statusOf(repaired.lines, LEDGER_CHECK), "WARN");
  assert.deepEqual(fs.readdirSync(path.dirname(db)), ["bitcorn.sqlite"]);
  assert.equal(sha(), before);
});

// ─── (k) copy-then-read: the check never opens the live files ─────────────

const DEPOSIT_C = "bcrt1qdepositcccccccccccccccccccccccccccccc";
const TX_WAL_ONLY = "66".repeat(32);

// A live DB the way the restored baseline holds it: base rows in the main file,
// one more subscription row (deposit address C) only in an un-checkpointed
// -wal, and its -shm. Made by copying a source DB's three files while a sqlite3
// session that wrote the row, with auto-checkpoint off, still has them open.
function walHome() {
  const src = ledgerHome();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "preflight-walhome-"));
  const dir = path.join(home, ".bitcorn-dev", "treasury", "db");
  fs.mkdirSync(dir, { recursive: true });
  sqliteRun(src.db, [
    "PRAGMA wal_autocheckpoint=0;",
    "INSERT INTO subscription (member_pubkey, deposit_address, derivation_path, paid_through, created_at, current_tier)" +
      ` VALUES ('${PUB["External-Peer-1"]}', '${DEPOSIT_C}', 'label-c', 0, 0, 'prepay');`,
    `.system cp ${src.db} ${src.db}-wal ${src.db}-shm ${dir}/`,
    "",
  ].join("\n"));
  const db = path.join(dir, "bitcorn.sqlite");
  // The fixture is what it claims: three files, and the main file alone has 2 rows.
  assert.deepEqual(fs.readdirSync(dir).sort(), ["bitcorn.sqlite", "bitcorn.sqlite-shm", "bitcorn.sqlite-wal"]);
  assert.equal(sqliteRun(`file:${db}?immutable=1`, "SELECT count(*) FROM subscription;").trim(), "2");
  return { home, db };
}

// sha256 and nanosecond mtime of the live main file, -wal and -shm.
const liveState = (db) => Object.fromEntries(["", "-wal", "-shm"].map((suffix) => {
  const file = `${db}${suffix}`;
  return [path.basename(file), {
    sha256: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
    mtimeNs: String(fs.statSync(file, { bigint: true }).mtimeNs),
  }];
}));

test("(k) copy-then-read: a row only in the live -wal is seen, and the live db, -wal and -shm are unchanged", async () => {
  const { home, db } = walHome();
  const before = liveState(db);
  const { exitCode, lines } = await runLedger({ home, wallet: utxosOut([utxo(DEPOSIT_C, `${TX_WAL_ONLY}:0`)]) });
  assert.equal(statusOf(lines, LEDGER_CHECK), "WARN");
  assert.match(lineOf(lines, LEDGER_CHECK), / deposit-addresses=3 at-deposit=1 unledgered=1 /);
  assert.match(lineOf(lines, LEDGER_CHECK), new RegExp(`outpoints=\\[${TX_WAL_ONLY}:0\\]$`));
  assert.equal(exitCode, 0);
  const after = liveState(db);
  console.log(JSON.stringify(after));
  assert.deepEqual(after, before);
});

// A writer between a copy's start and its end: a real sqlite3 INSERT into the
// live pending table, run right after the main file is copied, on the copies
// named by `torn` (1-based). Each write is its own row, for the UNIQUE index.
function tornCopy(db, torn) {
  let copies = 0;
  return (src, dst) => {
    fs.copyFileSync(src, dst);
    if (src !== db) return;
    copies += 1;
    // An unbounded retry would otherwise spin: the check's only await here is
    // the test's no-op sleep, so a test timeout could never fire.
    if (copies > 10) throw new Error(`retried forever: copy ${copies}`);
    if (!torn(copies)) return;
    const txid = copies.toString(16).padStart(64, "7");
    sqliteRun(db, "INSERT INTO subscription_pending_attribution (txid, vout, amount_sats, member_pubkey, received_at, confirmed_at, reason)" +
      ` VALUES ('${txid}', 0, 1, '${PUB.Farmer1}', 0, 0, 'writer');`);
  };
}

test("(k) copy retry: a writer active during the first copy only: the second attempt reads, copy-attempts=2", async () => {
  const { home, db } = ledgerHome();
  const r = await runLedger({ home, wallet: ONE_UNLEDGERED, copyFile: tornCopy(db, (n) => n === 1) });
  assert.equal(statusOf(r.lines, LEDGER_CHECK), "WARN");
  assert.match(lineOf(r.lines, LEDGER_CHECK), / copy-attempts=2 deposit-addresses=2 at-deposit=1 unledgered=1 /);
  assert.equal(r.exitCode, 0);
  assert.deepEqual(r.sleeps.filter((ms) => ms !== 30_000), [250], "one 250 ms wait, between attempts 1 and 2");
});

test("(k) copy retry: a writer always active is still CANNOT-LOOK after 3 attempts, exit 2, never a count", { timeout: 20_000 }, async () => {
  const { home, db } = ledgerHome();
  const r = await runLedger({ home, wallet: ONE_UNLEDGERED, copyFile: tornCopy(db, () => true) });
  assertLoud(r, /treasury db changed during the copy on all 3 attempts \(last: db \d+:\d+ -> \d+:\d+, wal absent -> absent\): a writer is active/);
  assert.deepEqual(r.sleeps.filter((ms) => ms !== 30_000), [250, 250], "two 250 ms waits, none after the last attempt");
});

test("(k) copy-then-read: a copy that fails is CANNOT-LOOK, and the temp directory is still removed", async () => {
  const { home } = ledgerHome();
  const copyFile = () => { throw new Error("ENOSPC: no space left on device"); };
  assertLoud(await runLedger({ home, wallet: ONE_UNLEDGERED, copyFile }), /treasury db could not be copied: ENOSPC/);
});

test("(k) copy-then-read: sqlite3 is given the copy, never a live path", async () => {
  const { home, db } = walHome();
  const seen = [];
  const sqlite = async (args) => { seen.push(args); return runCommand("sqlite3", args); };
  await runLedger({ home, wallet: ONE_UNLEDGERED, sqlite });
  assert.equal(seen.length, 1);
  const target = seen[0].at(-2);
  console.log(`sqlite3 read: ${target}`);
  assert.ok(!target.startsWith(path.dirname(db)), `sqlite3 opened a live path: ${target}`);
  assert.equal(path.basename(target), "bitcorn.sqlite");
  assert.ok(seen[0].includes("-readonly"));
});

test("(k) --repair adds no write: the check's only calls are listunspent and one read-only sqlite3", async () => {
  const { home } = ledgerHome();
  const sqliteCalls = [];
  const sqlite = async (args) => { sqliteCalls.push(args); return runCommand("sqlite3", args); };
  const responses = { ...healthy(), [K_UTXOS]: ONE_UNLEDGERED };
  const calls = [];
  const lines = [];
  await runPreflight({
    docker: async (args) => { calls.push(args); return responses[args.join(" ")] ?? bad("unplanned"); },
    ps: async () => ok(QUIET_PS), readCompose: async () => COMPOSE, readSettings: readGoodSettings, sleep: async () => {},
    print: (line) => lines.push(line), env: {}, home, sqlite, repair: true,
  });
  assert.equal(statusOf(lines, LEDGER_CHECK), "WARN");
  const treasuryCalls = calls
    .filter((a) => a[0] === "exec" && a[3] === "polar-n1-Treasury" && a[4] === "lncli")
    .map((a) => a.slice(7).join(" "));
  assert.deepEqual([...new Set(treasuryCalls)].sort(), ["getinfo", "listchannels --active_only", "listpeers", "listunspent"]);
  assert.equal(sqliteCalls.length, 1);
  assert.ok(sqliteCalls[0].includes("-readonly"));
  assert.match(sqliteCalls[0].at(-1), /^SELECT json_object\(/);
});
