#!/usr/bin/env node
// polar-preflight.mjs — pre-flight for the Polar regtest gate.
//
// Run:  node scripts/polar-preflight.mjs            (report only, writes nothing)
//       node scripts/polar-preflight.mjs --repair   (opt-in, see below)
//       HARNESS_SLOT=2 node scripts/polar-preflight.mjs   (a slot other than 1)
//
// SLOT: HARNESS_SLOT, default 1, as in scripts/harness-slot.mjs. Every slot
// resolves its network from ~/.polar/networks/networks.json through
// resolveNetwork. Slot 1 is network 1 (id 1) and prints no `slot` line, so with
// a network 1 that declares no extension its output is what it was before slot 1
// read the file. Slot N is the network named bitcorn-dev-N, and prints a `slot`
// line first. A slot that does not resolve, slot 1 included (2026-12-18: an
// unreadable networks.json fails closed), is CANNOT-LOOK for every check. The
// Polar-GUI check stays host-wide in every slot (D10): with several networks on
// one host, a running Polar can rewrite any of their compose files.
//
// LOCK (H14; 2026-11-23): the CLI refuses, exit 2, before any check, unless
// HARNESS_HOLDER holds the slot's lock (~/.bitcorn-dev/locks/slot-N.lock) or
// setup.lock (a repair checking its network before it hands setup over to the
// slot); under setup it is still refused when another holder has the slot.
// Acquire with scripts/harness-slot.mjs lock acquire. The report-only run
// needs a lock too: it is part of the gate.
//
// NODE (2026-11-30): before even the argument check, the CLI refuses, exit 2,
// under any Node but .nvmrc's, by scripts/node-version-check.mjs's rule: a
// full version must equal process.version exactly, a major alone must match
// the major, and a malformed .nvmrc is itself the refusal.
//
// The procedure this serves is docs/dev-setup.md § Polar regtest gate. It runs
// immediately before each gate and again after it, not once per session,
// because a stale tip can arise while the nodes are up. One run takes about 30
// seconds: the restart-count window.
//
// EXIT CODES (three-valued, as in scripts/loopd-guard-exec.sh):
//   0  every check passed (a check repaired under --repair counts as passed)
//   1  at least one check failed
//   2  the script could not look: docker unreachable, a container missing, or a
//      command errored or printed output that does not parse
//   2 wins over 1. A run with both a FAIL and a CANNOT-LOOK exits 2.
//   WARN never sets the exit code: only deposit-utxos-unledgered prints it.
//
// OUTPUT: one line per check, then a summary:
//   <UTC ISO-8601> <PASS|FAIL|REPAIRED|WARN|CANNOT-LOOK> <check> <observed value>
//   <UTC ISO-8601> summary pass=N fail=N repaired=N warn=N cannot-look=N exit=N
// The summary is lowercase on purpose: "no PASS line" stays true for a plain
// grep. A check that could not run never prints PASS; when an earlier step
// fails, whatever depends on it prints CANNOT-LOOK rather than being skipped.
// docker-endpoint gates every check, including the two that do not use docker,
// so an unreachable daemon can never leave a PASS in the output.
//
// --repair MAKES EXACTLY TWO WRITES, each followed by a re-check:
//   1. Mines one block, only when every LND was read, at least one reports
//      synced_to_chain false, and every unsynced LND's block_height and
//      block_hash both equal bitcoind's best height and hash. One mismatch and
//      the run mines nothing. At most one block per run.
//   2. Runs lncli connect on Treasury, by hostname, only for an expected peer
//      missing from its listpeers. An unexpected peer stays a FAIL. After a
//      mined block it first gives the missing peers about 10 seconds to return:
//      peer-returned:<node> is a peer the block brought back (a stale tip),
//      repair-peer:<node> one it had to connect (a stale IP, or a slower return).
// It never restarts or stops a container or the daemon, never edits the compose
// file or bitcoind's settings.json, and never opens or closes a channel. A failed write is FAIL (the script
// did look). A re-check it cannot read is CANNOT-LOOK, beside the repair's FAIL.
//
// EXPECTED SET: pinned from ~/.polar/networks/1/docker-compose.yml, and the same
// five nodes, under the slot's network id, in every slot (D16), plus any
// extension LND the slot's network declares (D16 as amended by R-76 and R-79:
// EXTRA_LND in scripts/harness-slot.mjs pins the names and slots; today only
// Farmer2, on slot 1's network). A declared extension joins the `containers`
// set and gets a synced-to-chain line, and --repair's mining rule counts it with
// the other LNDs. It is never a spoke: Treasury's expected peers and channels
// stay the three. Each declared extension gets one more check, after
// treasury-channels (EXTENSION below). An extension container the network does
// not declare is `unexpected`, a FAIL, as any other extra container is. No pubkey
// is pinned; each node's comes from its own getinfo at run time. Peers and
// channels compare as sets as well as counts: a right count made of the wrong
// members is a FAIL.
//
// EXTENSION (R-76, R-79): extension:Farmer2, report-only under --repair too,
// PASSes only when all hold: Farmer2 has no open channel (listchannels) and no
// pending one (pendingchannels: opening, closing, force-closing); Farmer2 is not
// a Treasury peer; Farmer1's active channels are exactly {Treasury,
// External-Peer-1}; and on the External-Peer-1 channel Farmer1 is not the
// initiator (External-Peer-1 opened it). That is network 1's baseline for the
// lightning-tx Polar gates (docs/dev-setup.md, "Network 1's extension").
//
// EXEC USERS: `-u bitcoin` because cookie auth only works as that user (root
// gets "Could not locate RPC credentials"), `-u lnd` so lncli finds its files.
//
// DOCKER ENDPOINT: the docker CLI inherits this process's environment and
// resolves the active context or DOCKER_HOST itself. No endpoint is written here.
//
// LOGS: this script reads none.
//
// BITCOIND SETTINGS (2026-11-23): bitcoind-settings reads the settings.json
// network 1's bitcoind reads — found from the compose file: backend1's volume
// onto /home/bitcoin/.bitcoin, then regtest/settings.json — and FAILs, naming
// the file and the documented repair (docs/dev-setup.md, "bitcoind
// settings.json"), when it is absent, empty, does not parse, or is not a JSON
// object: bitcoind will not start on it. A full disk emptied it on 2026-11-21.
// It reads the file only; --repair does not touch it.
//
// TREASURY DB (dev-safety R6): deposit-utxos-unledgered reads the slot's
// treasury DB, dataDir(slot, "treasury")/db/bitcorn.sqlite, and never opens the
// live files, --repair included: any SQLite open of a WAL-mode DB, read-only
// too, can create or write its -shm. It copies bitcorn.sqlite and, if present,
// its -wal (never the -shm, which SQLite rebuilds) into a fresh temp directory,
// reads the copy with the sqlite3 CLI, read-only, and deletes the directory,
// on failure too. The live files' size and mtime are compared before and after
// the copy; a change means a writer was active, and the copy may be torn. A torn
// copy is retried, up to 3 attempts 250 ms apart (a slot's API may be running);
// a third torn copy is CANNOT-LOOK, never a count. The line reports
// copy-attempts. It reports each Treasury
// UTXO at a subscription deposit address whose (txid, vout) is in neither
// subscription_payment nor subscription_pending_attribution: the detector's own
// already-credited test (app/api/src/subscription/detector.ts, alreadyRecorded),
// so each is one the API's next scan would credit. The check is non-blocking:
// any count above zero is WARN, with the outpoints, and leaves the exit code
// alone. It is expected in a gate that deliberately reproduces a restore
// replay; otherwise it means the teardown sweep (docs/dev-setup.md § Teardown:
// sweep the deposit addresses) was skipped. A side it cannot read is still
// CANNOT-LOOK, a failure, never a zero.
//
// Spec and decision (vault): specs/2026-10-29-polar-gate-preflight-and-procedure-spec.md,
// decisions/2026-10-29-polar-gate-procedure-preflight-and-stale-ip.md.
// Tests: scripts/polar-preflight.test.mjs.

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BITCOIN_NODE, LND_NODE_NAMES, dataDir, parseSlot, preflightLockRefusal, resolveNetwork } from "./harness-slot.mjs";
import { NVMRC_PATH, checkNodeVersion } from "./node-version-check.mjs";

// The expected set for one Polar network, by its id. Container names embed the
// id (polar-n<id>-<Node>); the node names are D16's five in every slot, then the
// extension LNDs the network declares (`extras`, names from resolveNetwork),
// marked `extra` so spokes() leaves them out.
export function preflightTargets(networkId, extras = []) {
  const prefix = `polar-n${networkId}-`;
  const node = (name, extra) => ({ name, container: `${prefix}${name}`, host: name, ...(extra ? { extra: true } : {}) });
  const lndNodes = [...LND_NODE_NAMES.map((name) => node(name, false)), ...extras.map((name) => node(name, true))];
  const treasury = `${prefix}Treasury`;
  const backend = `${prefix}${BITCOIN_NODE}`;
  return {
    prefix,
    backend,
    treasury,
    lndNodes,
    extras: [...extras],
    containers: [backend, ...lndNodes.map((n) => n.container)],
    treasuryNode: lndNodes.find((n) => n.container === treasury),
    composePath: path.join(os.homedir(), ".polar", "networks", String(networkId), "docker-compose.yml"),
  };
}

// Slot 1, network 1, with no extension declared: still exported under its old names.
const SLOT1 = preflightTargets(1);
export const LND_NODES = SLOT1.lndNodes;
export const CONTAINERS = SLOT1.containers;

const COMMAND_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024; // past Node's 1 MiB default, for a long `ps -ww`
const RESTART_WINDOW_MS = 30_000;
const RECHECK_ATTEMPTS = 15;
const RECHECK_INTERVAL_MS = 2_000;
// How long a peer may take to come back by itself after --repair's block, in reads.
const PEER_RETURN_ATTEMPTS = 5;
const MAX_VALUE_CHARS = 200;

// Matched against argv[0] only, so a shell or editor that merely names the file
// is not mistaken for Polar. The first arm is the AppImage runtime; the second
// is the Electron binary inside its FUSE mount, which also catches a renamed
// AppImage. Misses an extracted run and a deb or rpm install.
const POLAR_PROCESS =
  /^\s*\d+\s+(?:\S*\/)?polar-linux-[^\s/]*\.AppImage(?:\s|$)|^\s*\d+\s+\/\S*\/\.mount_[^\s/]*\/(?:polar|AppRun)(?:\s|$)/i;

// ─── injectable runners ───────────────────────────────────────────────────

// Resolves {code, stdout, stderr} for any exit code. Rejects when the command
// never produced one: ENOENT, a timeout, output past the buffer.
export function runCommand(file, args) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { encoding: "utf8", timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES },
      (error, stdout, stderr) => {
        if (!error) return resolve({ code: 0, stdout, stderr });
        if (typeof error.code === "number" && !error.killed) {
          return resolve({ code: error.code, stdout, stderr });
        }
        reject(error);
      },
    );
  });
}

const defaultDocker = (args) => runCommand("docker", args);
const defaultSqlite = (args) => runCommand("sqlite3", args);
const defaultPs = () => runCommand("ps", ["-ww", "-eo", "pid=,args="]);
const defaultReadCompose = (file) => fs.promises.readFile(file, "utf8");
const defaultReadSettings = (file) => fs.promises.readFile(file, "utf8");
const defaultReadNetworks = async () =>
  JSON.parse(await fs.promises.readFile(path.join(os.homedir(), ".polar", "networks", "networks.json"), "utf8"));
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ─── reading, where every failure is CANNOT-LOOK ──────────────────────────

class CannotLook extends Error {}

const oneLine = (text) => String(text).replace(/\s+/g, " ").trim().slice(0, MAX_VALUE_CHARS);

// CANNOT-LOOK is an expected outcome and comes back as data. Any other throw is
// a bug in this script and stays a throw, so it can never be read as a result.
async function attempt(fn) {
  try {
    return { value: await fn() };
  } catch (error) {
    if (error instanceof CannotLook) return { reason: error.message };
    throw error;
  }
}

async function read(run, what) {
  let result;
  try {
    result = await run();
  } catch (error) {
    throw new CannotLook(`${what} could not run: ${oneLine(error.message)}`);
  }
  if (result.code !== 0) {
    throw new CannotLook(`${what} exited ${result.code}: ${oneLine(result.stderr || result.stdout)}`);
  }
  return result.stdout;
}

function parse(text, what) {
  try {
    return JSON.parse(text);
  } catch {
    throw new CannotLook(`${what} output does not parse`);
  }
}

function field(object, key, type, what) {
  if (typeof object?.[key] !== type) throw new CannotLook(`${what} has no ${type} ${key}`);
  return object[key];
}

function list(object, key, what) {
  if (!Array.isArray(object?.[key])) throw new CannotLook(`${what} has no array ${key}`);
  return object[key];
}

async function readJson(docker, args, what) {
  return parse(await read(() => docker(args), what), what);
}

const lndArgs = (node, ...rest) =>
  ["exec", "-u", "lnd", node.container, "lncli", "--network", "regtest", ...rest];

async function readEndpoint(docker, env) {
  const server = await readJson(docker, ["version", "--format", "{{json .Server.Version}}"], "docker version");
  if (typeof server !== "string") throw new CannotLook("docker version gave no server version");
  if (env.DOCKER_HOST) return `DOCKER_HOST=${env.DOCKER_HOST} server=${server}`;
  const context = await read(() => docker(["context", "show"]), "docker context show");
  return `context=${oneLine(context)} server=${server}`;
}

async function listContainers(docker, t) {
  const args = ["ps", "-a", "--filter", `name=^${t.prefix}`, "--format", "{{json .Names}}"];
  const stdout = await read(() => docker(args), "docker ps");
  return stdout.split("\n").filter(Boolean).map((line) => {
    const name = parse(line, "docker ps");
    if (typeof name !== "string") throw new CannotLook("docker ps gave a name that is not a string");
    return name;
  });
}

async function inspectContainers(docker, names) {
  const documents = await readJson(docker, ["inspect", ...names], "docker inspect");
  if (!Array.isArray(documents)) throw new CannotLook("docker inspect did not return an array");
  const seen = new Map();
  for (const document of documents) {
    const name = field(document, "Name", "string", "docker inspect").replace(/^\//, "");
    seen.set(name, {
      status: field(document?.State, "Status", "string", `${name} State`),
      restartCount: field(document, "RestartCount", "number", name),
    });
  }
  const absent = names.filter((n) => !seen.has(n));
  if (absent.length > 0) throw new CannotLook(`docker inspect omitted ${absent.join(",")}`);
  return seen;
}

async function readChain(docker, t) {
  const args = ["exec", "-u", "bitcoin", t.backend, "bitcoin-cli", "-regtest", "getblockchaininfo"];
  const chain = await readJson(docker, args, "getblockchaininfo");
  return {
    blocks: field(chain, "blocks", "number", "getblockchaininfo"),
    headers: field(chain, "headers", "number", "getblockchaininfo"),
    bestHash: field(chain, "bestblockhash", "string", "getblockchaininfo"),
    ibd: field(chain, "initialblockdownload", "boolean", "getblockchaininfo"),
  };
}

async function readGetinfo(docker, node) {
  const what = `${node.name} getinfo`;
  const info = await readJson(docker, lndArgs(node, "getinfo"), what);
  return {
    pubkey: field(info, "identity_pubkey", "string", what),
    synced: field(info, "synced_to_chain", "boolean", what),
    height: field(info, "block_height", "number", what),
    hash: field(info, "block_hash", "string", what),
  };
}

async function readPeers(docker, t) {
  const peers = list(await readJson(docker, lndArgs(t.treasuryNode, "listpeers"), "listpeers"), "peers", "listpeers");
  return peers.map((p) => field(p, "pub_key", "string", "listpeers"));
}

async function readChannels(docker, t) {
  const what = "listchannels";
  const output = await readJson(docker, lndArgs(t.treasuryNode, "listchannels", "--active_only"), what);
  return list(output, "channels", what).map((c) => field(c, "remote_pubkey", "string", what));
}

// Any node's channels, with who opened each. activeOnly false lists every open
// channel, active or not.
async function readNodeChannels(docker, node, activeOnly) {
  const what = `${node.name} listchannels`;
  const args = activeOnly ? lndArgs(node, "listchannels", "--active_only") : lndArgs(node, "listchannels");
  return list(await readJson(docker, args, what), "channels", what).map((c) => ({
    remote: field(c, "remote_pubkey", "string", what),
    initiator: field(c, "initiator", "boolean", what),
  }));
}

// Channels opening, closing or force-closing. lncli prints every list, empty
// ones too (EmitUnpopulated); pending_closing_channels is deprecated and not read.
const PENDING_LISTS = ["pending_open_channels", "waiting_close_channels", "pending_force_closing_channels"];
async function readPendingCount(docker, node) {
  const what = `${node.name} pendingchannels`;
  const output = await readJson(docker, lndArgs(node, "pendingchannels"), what);
  return PENDING_LISTS.reduce((sum, key) => sum + list(output, key, what).length, 0);
}

// No arguments: every UTXO, confirmed or not (lncli's default min 0, max MaxInt32).
// An unconfirmed one at a deposit address is credited once it confirms.
async function readUtxos(docker, t) {
  const what = "listunspent";
  const output = await readJson(docker, lndArgs(t.treasuryNode, "listunspent"), what);
  return list(output, "utxos", what).map((u) => ({
    address: field(u, "address", "string", what),
    outpoint: field(u, "outpoint", "string", what),
  }));
}

export const treasuryDbPath = (slot, home) => path.join(dataDir(slot, "treasury", home), "db", "bitcorn.sqlite");

// -readonly: a write through these arguments fails. `file` is always the
// temporary copy, never a live path.
export function sqliteReadArgs(file, sql) {
  return ["-init", "/dev/null", "-readonly", "-batch", "-bail", "-noheader", file, sql];
}

// One row, always: an empty or partial output cannot read as "no rows".
const LEDGER_SQL = "SELECT json_object(" +
  "'deposit_addresses', (SELECT json_group_array(deposit_address) FROM subscription), " +
  "'payment', (SELECT json_group_array(txid || ':' || vout) FROM subscription_payment WHERE txid IS NOT NULL), " +
  "'pending', (SELECT json_group_array(txid || ':' || vout) FROM subscription_pending_attribution))";

// Size and nanosecond mtime of the live main file and -wal; "absent" for a
// missing -wal. A missing main file is CANNOT-LOOK.
function liveState(file) {
  const one = (f, optional) => {
    try {
      const s = fs.statSync(f, { bigint: true });
      return `${s.size}:${s.mtimeNs}`;
    } catch (error) {
      if (optional && error.code === "ENOENT") return "absent";
      throw new CannotLook(`treasury db could not be read: ${oneLine(error.message)}`);
    }
  };
  return { db: one(file, false), wal: one(`${file}-wal`, true) };
}

// A slot's API can be running when the pre-flight runs (docs/dev-setup.md,
// slot N's command list runs it after dev:all), so a torn copy is retried:
// up to COPY_ATTEMPTS copies, COPY_RETRY_MS apart, then CANNOT-LOOK.
const COPY_ATTEMPTS = 3;
const COPY_RETRY_MS = 250;

async function readLedger(sqlite, file, { copyFile, tmpdir, sleep }) {
  const what = "treasury db";
  let torn;
  for (let attempts = 1; attempts <= COPY_ATTEMPTS; attempts++) {
    if (attempts > 1) await sleep(COPY_RETRY_MS);
    const before = liveState(file);
    let dir;
    try {
      try {
        dir = fs.mkdtempSync(path.join(tmpdir, "preflight-treasury-db-"));
      } catch (error) {
        throw new CannotLook(`${what} could not be copied: ${oneLine(error.message)}`);
      }
      const copy = path.join(dir, "bitcorn.sqlite");
      try {
        copyFile(file, copy);
        if (before.wal !== "absent") copyFile(`${file}-wal`, `${copy}-wal`);
      } catch (error) {
        throw new CannotLook(`${what} could not be copied: ${oneLine(error.message)}`);
      }
      const after = liveState(file);
      if (after.db !== before.db || after.wal !== before.wal) {
        torn = `db ${before.db} -> ${after.db}, wal ${before.wal} -> ${after.wal}`;
        continue;
      }
      const ledger = parseLedger(parse(await read(() => sqlite(sqliteReadArgs(copy, LEDGER_SQL)), what), what));
      return { ...ledger, attempts };
    } finally {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  throw new CannotLook(`${what} changed during the copy on all ${COPY_ATTEMPTS} attempts (last: ${torn}): a writer is active`);
}

function parseLedger(ledger) {
  const what = "treasury db";
  const strings = (key) => {
    const values = list(ledger, key, what);
    if (values.some((v) => typeof v !== "string")) throw new CannotLook(`${what} ${key} holds a value that is not a string`);
    return values;
  };
  return {
    addresses: new Set(strings("deposit_addresses")),
    ledgered: new Set([...strings("payment"), ...strings("pending")]),
  };
}

// ─── decisions ────────────────────────────────────────────────────────────

export function resolveExit(statuses) {
  if (statuses.length === 0 || statuses.includes("CANNOT-LOOK")) return 2;
  return statuses.includes("FAIL") ? 1 : 0;
}

function compareSets(expected, observed) {
  const missing = expected.filter((key) => !observed.includes(key));
  const unexpected = observed.filter((key) => !expected.includes(key));
  const ok = missing.length === 0 && unexpected.length === 0 && observed.length === expected.length;
  return { ok, missing, unexpected };
}

const matchesTip = (info, chain) => info.height === chain.blocks && info.hash === chain.bestHash;

function decideMine({ repair, chain, nodes }) {
  if (!repair || !chain || nodes.some((n) => !n.info)) return false;
  const unsynced = nodes.filter((n) => !n.info.synced);
  return unsynced.length > 0 && unsynced.every((n) => matchesTip(n.info, chain));
}

// backend1's service block, its lines after the `backend1:` line.
function backendBlock(text) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => /^ {2}backend1:\s*$/.test(line));
  if (start === -1) throw new CannotLook("compose file has no backend1 service");
  const end = lines.findIndex((line, i) => i > start && /^ {0,2}\S/.test(line));
  return lines.slice(start + 1, end === -1 ? undefined : end);
}

// Scoped to backend1's block, because every LND carries a restart line too.
function composeRestartPolicy(text) {
  for (const line of backendBlock(text)) {
    const match = line.match(/^ {4}restart:\s*["']?([^"'\s#]+)/);
    if (match) return match[1];
  }
  return null;
}

// The datadir inside polarlightning/bitcoind, and the one network it runs.
const BITCOIND_DATADIR = "/home/bitcoin/.bitcoin";

// The settings.json bitcoind reads, on the host: backend1's volume onto its
// datadir (relative to the compose file's directory), then the network
// directory. Bitcoin Core keeps settings.json in the network-specific datadir,
// so with -regtest it is <datadir>/regtest/settings.json; a copy at the
// datadir's top is not read. Polar runs `bitcoind ... -regtest=1`.
export function bitcoindSettingsPath(text, composePath) {
  const block = backendBlock(text);
  if (!block.some((line) => /(?:^|\s)-regtest(?:=1)?(?:\s|$)/.test(line))) {
    throw new CannotLook("compose file's backend1 does not run bitcoind with -regtest");
  }
  const volume = block
    .map((line) => line.match(/^ {6}-\s*["']?([^"'\s:]+):([^"'\s:]+)(?::[a-z,]+)?["']?\s*$/))
    .find((m) => m && m[2].replace(/\/+$/, "") === BITCOIND_DATADIR);
  if (!volume) throw new CannotLook(`compose file's backend1 has no volume onto ${BITCOIND_DATADIR}`);
  return path.join(path.resolve(path.dirname(composePath), volume[1]), "regtest", "settings.json");
}

// The repair, in docs/dev-setup.md § Polar regtest gate, "bitcoind settings.json".
const SETTINGS_REPAIR =
  "repair=docs/dev-setup.md#bitcoind-settingsjson (stop the network, move the file aside, start backend1: bitcoind writes a new one)";

// Bitcoin Core refuses to start on a settings.json that is empty, does not
// parse, or holds anything but a JSON object.
function settingsProblem(text) {
  if (text.trim() === "") return `empty (${Buffer.byteLength(text)} bytes)`;
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return `does not parse (${oneLine(error.message)})`;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "is not a JSON object";
  return null;
}

// ─── the run ──────────────────────────────────────────────────────────────

export async function runPreflight({
  docker = defaultDocker,
  ps = defaultPs,
  readCompose = defaultReadCompose,
  readSettings = defaultReadSettings,
  sleep = defaultSleep,
  now = () => new Date(),
  print = console.log,
  env = process.env,
  repair = false,
  readNetworks = defaultReadNetworks,
  sqlite = defaultSqlite,
  home = os.homedir(),
  copyFile = (src, dst) => fs.copyFileSync(src, dst),
  tmpdir = os.tmpdir(),
} = {}) {
  const statuses = [];
  const report = (status, name, value) => {
    statuses.push(status);
    print(`${now().toISOString()} ${status} ${name} ${value}`);
  };
  const finish = () => {
    const count = (status) => statuses.filter((s) => s === status).length;
    const exitCode = resolveExit(statuses);
    print(
      `${now().toISOString()} summary pass=${count("PASS")} fail=${count("FAIL")} ` +
      `repaired=${count("REPAIRED")} warn=${count("WARN")} cannot-look=${count("CANNOT-LOOK")} exit=${exitCode}`,
    );
    return { exitCode };
  };

  const blockedChecks = (lndNames, extras) => [
    "containers", "polar-not-running", "compose-restart-policy", "bitcoind-settings", "restart-counts-steady", "bitcoind",
    ...lndNames.map((n) => `synced-to-chain:${n}`),
    "treasury-peers", "treasury-channels", ...extras.map((n) => `extension:${n}`), "deposit-utxos-unledgered",
  ];

  // HARNESS_SLOT picks the Polar network (H10), resolved from networks.json in
  // every slot. Slot 1 is network 1 and prints no slot line; slot N is
  // bitcorn-dev-N. A slot that cannot resolve, slot 1 included, looks at nothing.
  let t;
  let slot;
  try {
    slot = parseSlot(env.HARNESS_SLOT);
    const network = resolveNetwork(slot, await readNetworks());
    t = preflightTargets(network.id, (network.extras ?? []).map((e) => e.name));
    if (slot !== 1) report("PASS", "slot", `slot=${slot} network=${network.id} name=${network.name}`);
  } catch (error) {
    report("CANNOT-LOOK", "slot", oneLine(error.message));
    for (const name of ["docker-endpoint", ...blockedChecks(LND_NODE_NAMES, [])]) report("CANNOT-LOOK", name, "blocked-by=slot");
    return finish();
  }
  const blocked = blockedChecks(t.lndNodes.map((n) => n.name), t.extras);

  const endpoint = await attempt(() => readEndpoint(docker, env));
  if (endpoint.reason !== undefined) {
    report("CANNOT-LOOK", "docker-endpoint", endpoint.reason);
    for (const name of blocked) report("CANNOT-LOOK", name, "blocked-by=docker-endpoint");
    return finish();
  }
  report("PASS", "docker-endpoint", endpoint.value);

  const { running, firstSample } = await checkContainers(docker, report, t);
  await checkPolar(ps, report);
  const composeText = await checkCompose(readCompose, report, t);
  await checkBitcoindSettings({ readSettings, report, composeText, t });
  await checkRestartCounts({ docker, sleep, report, firstSample, t });
  const chain = await checkBitcoind({ docker, report, running, t });
  const { nodes, mined } = await checkLnds({ docker, sleep, report, running, chain, repair, t });
  const peersRepaired = await checkPeers({ docker, sleep, report, running, nodes, repair, mined, t });
  await checkChannels({ docker, sleep, report, running, nodes, peersRepaired, t });
  for (const extra of t.extras) await EXTENSION_CHECKS[extra]({ docker, report, running, nodes, t });
  await checkDepositUtxos({ docker, sqlite, copyFile, tmpdir, sleep, report, running, t, slot, home });
  return finish();
}

async function checkContainers(docker, report, t) {
  const name = "containers";
  const listed = await attempt(() => listContainers(docker, t));
  if (listed.reason !== undefined) {
    report("CANNOT-LOOK", name, listed.reason);
    return { running: new Set(), firstSample: null };
  }

  const { missing, unexpected } = compareSets(t.containers, listed.value);
  const present = t.containers.filter((c) => !missing.includes(c));
  const sample = await attempt(async () =>
    present.length > 0 ? inspectContainers(docker, present) : new Map());
  if (sample.reason !== undefined) {
    report("CANNOT-LOOK", name, sample.reason);
    return { running: new Set(), firstSample: null };
  }

  const stopped = present.filter((c) => sample.value.get(c).status !== "running");
  const running = new Set(present.filter((c) => !stopped.includes(c)));
  const value =
    `expected=${t.containers.length} found=${listed.value.length} missing=[${missing}] ` +
    `unexpected=[${unexpected}] not-running=[${stopped}]`;
  if (missing.length > 0) {
    report("CANNOT-LOOK", name, value);
    return { running, firstSample: null };
  }
  report(unexpected.length > 0 || stopped.length > 0 ? "FAIL" : "PASS", name, value);
  return { running, firstSample: sample.value };
}

async function checkPolar(ps, report) {
  const name = "polar-not-running";
  const listing = await attempt(() => read(ps, "ps"));
  if (listing.reason !== undefined) return report("CANNOT-LOOK", name, listing.reason);
  const processes = listing.value.split("\n").filter((line) => /^\s*\d+\s/.test(line));
  if (processes.length === 0) return report("CANNOT-LOOK", name, "ps listed no processes");
  const polar = processes.filter((line) => POLAR_PROCESS.test(line));
  if (polar.length > 0) return report("FAIL", name, `running: ${oneLine(polar[0])}`);
  report("PASS", name, `processes=${processes.length} matched=0`);
}

// Resolves to the compose file's text when it was read (for bitcoind-settings), else null.
async function checkCompose(readCompose, report, t) {
  const name = "compose-restart-policy";
  const file = t.composePath;
  let text = null;
  const policy = await attempt(async () => {
    try {
      text = await readCompose(file);
    } catch (error) {
      throw new CannotLook(`compose file unreadable: ${oneLine(error.message)}`);
    }
    return composeRestartPolicy(text);
  });
  if (policy.reason !== undefined) report("CANNOT-LOOK", name, policy.reason);
  else report(policy.value === "unless-stopped" ? "PASS" : "FAIL", name, `backend1 restart=${policy.value ?? "absent"}`);
  return text;
}

// A full disk emptied network 1's bitcoind settings.json (2026-11-21), and
// bitcoind will not start on it. Report-only, under --repair too: the repair is
// a person's, documented, with the network stopped.
async function checkBitcoindSettings({ readSettings, report, composeText, t }) {
  const name = "bitcoind-settings";
  if (composeText === null) return report("CANNOT-LOOK", name, "blocked-by=compose-restart-policy");
  const file = await attempt(async () => bitcoindSettingsPath(composeText, t.composePath));
  if (file.reason !== undefined) return report("CANNOT-LOOK", name, file.reason);
  let text;
  try {
    text = await readSettings(file.value);
  } catch (error) {
    if (error?.code === "ENOENT") return report("FAIL", name, `file=${file.value} absent ${SETTINGS_REPAIR}`);
    return report("CANNOT-LOOK", name, `file=${file.value} unreadable: ${oneLine(error.message)}`);
  }
  const problem = settingsProblem(text);
  if (problem) return report("FAIL", name, `file=${file.value} ${problem} ${SETTINGS_REPAIR}`);
  report("PASS", name, `file=${file.value} bytes=${Buffer.byteLength(text)} parses=yes`);
}

async function checkRestartCounts({ docker, sleep, report, firstSample, t }) {
  const name = "restart-counts-steady";
  if (!firstSample) return report("CANNOT-LOOK", name, "blocked-by=containers");
  await sleep(RESTART_WINDOW_MS);
  const second = await attempt(() => inspectContainers(docker, t.containers));
  if (second.reason !== undefined) return report("CANNOT-LOOK", name, second.reason);
  const counts = (sample, c) => sample.get(c).restartCount;
  const changed = t.containers
    .filter((c) => counts(firstSample, c) !== counts(second.value, c))
    .map((c) => `${c}:${counts(firstSample, c)}->${counts(second.value, c)}`);
  const value = `window=${RESTART_WINDOW_MS / 1000}s changed=[${changed}]`;
  report(changed.length > 0 ? "FAIL" : "PASS", name, value);
}

async function checkBitcoind({ docker, report, running, t }) {
  const name = "bitcoind";
  if (!running.has(t.backend)) {
    report("CANNOT-LOOK", name, "blocked-by=containers");
    return null;
  }
  const chain = await attempt(() => readChain(docker, t));
  if (chain.reason !== undefined) {
    report("CANNOT-LOOK", name, chain.reason);
    return null;
  }
  const { blocks, headers, bestHash, ibd } = chain.value;
  const value = `blocks=${blocks} headers=${headers} hash=${bestHash} initialblockdownload=${ibd}`;
  report(blocks === headers ? "PASS" : "FAIL", name, value);
  return chain.value;
}

async function readNode(docker, node, running) {
  if (!running.has(node.container)) return { ...node, info: null, reason: "blocked-by=containers" };
  const info = await attempt(() => readGetinfo(docker, node));
  return { ...node, info: info.value ?? null, reason: info.reason };
}

const describeNode = (info, chain) =>
  `synced=${info.synced} height=${info.height} hash=${info.hash}` +
  (chain ? ` bitcoind-match=${matchesTip(info, chain) ? "yes" : "no"}` : "");

async function checkLnds({ docker, sleep, report, running, chain, repair, t }) {
  const before = await Promise.all(t.lndNodes.map((node) => readNode(docker, node, running)));
  let after = null;

  if (repair && before.some((n) => n.info && !n.info.synced)) {
    if (decideMine({ repair, chain, nodes: before })) {
      after = await mineAndRecheck({ docker, sleep, report, running, before, t });
    } else {
      report("FAIL", "repair-stale-tip", "mined=0 reason=stale-tip-condition-not-met");
    }
  }

  for (const [i, node] of before.entries()) {
    const name = `synced-to-chain:${node.name}`;
    const current = after ? after[i] : node;
    if (!current.info) {
      report("CANNOT-LOOK", name, current.reason);
    } else if (current.info.synced) {
      const status = node.info && !node.info.synced ? "REPAIRED" : "PASS";
      report(status, name, describeNode(current.info, after ? null : chain));
    } else {
      report("FAIL", name, describeNode(current.info, after ? null : chain));
    }
  }
  return { nodes: after ?? before, mined: after !== null };
}

async function mineAndRecheck({ docker, sleep, report, running, before, t }) {
  const args = ["exec", "-u", "bitcoin", t.backend, "bitcoin-cli", "-regtest", "generatetodescriptor", "1", "raw(6a)"];
  const mined = await attempt(() => read(() => docker(args), "generatetodescriptor"));
  if (mined.reason !== undefined) {
    report("FAIL", "repair-stale-tip", mined.reason);
    return null;
  }

  // LNDs flip within seconds of the block, not at once.
  let nodes = before;
  for (let i = 0; i < RECHECK_ATTEMPTS; i++) {
    await sleep(RECHECK_INTERVAL_MS);
    nodes = await Promise.all(t.lndNodes.map((node) => readNode(docker, node, running)));
    if (nodes.every((n) => n.info?.synced)) break;
  }
  const done = nodes.every((n) => n.info?.synced);
  report(done ? "REPAIRED" : "FAIL", "repair-stale-tip", `mined=1 re-check=${done ? "all-synced" : "not-all-synced"}`);
  return nodes;
}

// The three nodes Treasury must peer and have a channel with. A declared
// extension node is never one of them.
function spokes(nodes, running, t) {
  const others = nodes.filter((n) => n.container !== t.treasury && !n.extra);
  const blocked = others.filter((n) => !n.info).map((n) => n.name);
  if (!running.has(t.treasury)) return { blockedBy: "blocked-by=containers" };
  if (blocked.length > 0) return { blockedBy: `blocked-by=getinfo:${blocked}` };
  return { others, expected: others.map((n) => n.info.pubkey) };
}

const describeSets = ({ missing, unexpected }, others, observed) => {
  const nameOf = (key) => others.find((n) => n.info.pubkey === key)?.name ?? key;
  return `expected=${others.length} observed=${observed.length} ` +
    `missing=[${missing.map(nameOf)}] unexpected=[${unexpected.map(nameOf)}]`;
};

async function checkPeers({ docker, sleep, report, running, nodes, repair, mined, t }) {
  const name = "treasury-peers";
  const { blockedBy, others, expected } = spokes(nodes, running, t);
  if (blockedBy) {
    report("CANNOT-LOOK", name, blockedBy);
    return false;
  }

  const peers = await attempt(() => readPeers(docker, t));
  if (peers.reason !== undefined) {
    report("CANNOT-LOOK", name, peers.reason);
    return false;
  }
  const before = compareSets(expected, peers.value);
  if (before.ok) {
    report("PASS", name, describeSets(before, others, peers.value));
    return false;
  }
  if (!repair || before.missing.length === 0) {
    report("FAIL", name, describeSets(before, others, peers.value));
    return false;
  }

  // The block may be all a missing peer needed: wait for it before connecting,
  // so the report says which repair brought each one back.
  let missing = before.missing;
  for (let i = 0; mined && missing.length > 0 && i < PEER_RETURN_ATTEMPTS; i++) {
    await sleep(RECHECK_INTERVAL_MS);
    const again = await attempt(() => readPeers(docker, t));
    if (again.reason !== undefined) {
      report("CANNOT-LOOK", name, again.reason);
      return false;
    }
    missing = compareSets(expected, again.value).missing;
  }
  const returned = before.missing.filter((pubkey) => !missing.includes(pubkey));
  for (const pubkey of returned) {
    report("REPAIRED", `peer-returned:${others.find((n) => n.info.pubkey === pubkey).name}`, "present=true connect=not-run");
  }

  const attempted = [];
  for (const pubkey of missing) {
    const node = others.find((n) => n.info.pubkey === pubkey);
    const args = lndArgs(t.treasuryNode, "connect", `${pubkey}@${node.host}:9735`);
    const connected = await attempt(() => read(() => docker(args), "lncli connect"));
    if (connected.reason !== undefined) report("FAIL", `repair-peer:${node.name}`, connected.reason);
    else attempted.push(node);
  }

  const recheck = await attempt(() => readPeers(docker, t));
  if (recheck.reason !== undefined) {
    for (const node of attempted) report("FAIL", `repair-peer:${node.name}`, "re-check unreadable");
    report("CANNOT-LOOK", name, recheck.reason);
    return false;
  }
  for (const node of attempted) {
    const present = recheck.value.includes(node.info.pubkey);
    report(present ? "REPAIRED" : "FAIL", `repair-peer:${node.name}`, `present=${present}`);
  }
  const after = compareSets(expected, recheck.value);
  report(after.ok ? "REPAIRED" : "FAIL", name, describeSets(after, others, recheck.value));
  return returned.length > 0 || attempted.length > 0;
}

async function checkChannels({ docker, sleep, report, running, nodes, peersRepaired, t }) {
  const name = "treasury-channels";
  const { blockedBy, others, expected } = spokes(nodes, running, t);
  if (blockedBy) return report("CANNOT-LOOK", name, blockedBy);

  // A channel goes active a moment after its peer reconnects. This only waits;
  // it repairs nothing.
  const attempts = peersRepaired ? RECHECK_ATTEMPTS : 1;
  let channels;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await sleep(RECHECK_INTERVAL_MS);
    channels = await attempt(() => readChannels(docker, t));
    if (channels.value && compareSets(expected, channels.value).ok) break;
  }
  if (channels.reason !== undefined) return report("CANNOT-LOOK", name, channels.reason);
  const result = compareSets(expected, channels.value);
  report(result.ok ? "PASS" : "FAIL", name, describeSets(result, others, channels.value));
}

// R-76, R-79: network 1's extension baseline. See EXTENSION above. Report-only.
async function checkFarmer2Extension({ docker, report, running, nodes, t }) {
  const name = "extension:Farmer2";
  const byName = (n) => nodes.find((node) => node.name === n);
  const [farmer2, farmer1, treasury, ep1] = ["Farmer2", "Farmer1", "Treasury", "External-Peer-1"].map(byName);
  const needed = [farmer2, farmer1, treasury, ep1];
  if (needed.some((n) => !running.has(n.container))) return report("CANNOT-LOOK", name, "blocked-by=containers");
  const unread = needed.filter((n) => !n.info).map((n) => n.name);
  if (unread.length > 0) return report("CANNOT-LOOK", name, `blocked-by=getinfo:${unread}`);

  const observed = await attempt(async () => ({
    open: (await readNodeChannels(docker, farmer2, false)).length,
    pending: await readPendingCount(docker, farmer2),
    treasuryPeers: await readPeers(docker, t),
    farmer1: await readNodeChannels(docker, farmer1, true),
  }));
  if (observed.reason !== undefined) return report("CANNOT-LOOK", name, observed.reason);

  const { open, pending, treasuryPeers, farmer1: channels } = observed.value;
  const peered = treasuryPeers.includes(farmer2.info.pubkey);
  const sets = compareSets([treasury.info.pubkey, ep1.info.pubkey], channels.map((c) => c.remote));
  const ep1Channel = channels.find((c) => c.remote === ep1.info.pubkey);
  const openedBy = !ep1Channel ? "none" : ep1Channel.initiator ? "Farmer1" : "External-Peer-1";
  const nameOf = (key) => nodes.find((n) => n.info?.pubkey === key)?.name ?? key;
  const value =
    `farmer2-open=${open} farmer2-pending=${pending} farmer2-treasury-peer=${peered ? "yes" : "no"} ` +
    `farmer1-active=${channels.length} missing=[${sets.missing.map(nameOf)}] unexpected=[${sets.unexpected.map(nameOf)}] ` +
    `ep1-channel-opened-by=${openedBy}`;
  const ok = open === 0 && pending === 0 && !peered && sets.ok && openedBy === "External-Peer-1";
  report(ok ? "PASS" : "FAIL", name, value);
}

// One check per EXTRA_LND name (scripts/harness-slot.mjs). A declared name with
// no entry here is a bug in this script, and throws.
const EXTENSION_CHECKS = { Farmer2: checkFarmer2Extension };

// dev-safety R6: report-only, under --repair too, and non-blocking: a count is
// WARN, which resolveExit ignores. See TREASURY DB above.
async function checkDepositUtxos({ docker, sqlite, copyFile, tmpdir, sleep, report, running, t, slot, home }) {
  const name = "deposit-utxos-unledgered";
  if (!running.has(t.treasury)) return report("CANNOT-LOOK", name, "blocked-by=containers");
  let file;
  try {
    file = treasuryDbPath(slot, home);
  } catch (error) {
    return report("CANNOT-LOOK", name, `treasury db path: ${oneLine(error.message)}`);
  }
  const ledger = await attempt(() => readLedger(sqlite, file, { copyFile, tmpdir, sleep }));
  if (ledger.reason !== undefined) return report("CANNOT-LOOK", name, ledger.reason);
  const utxos = await attempt(() => readUtxos(docker, t));
  if (utxos.reason !== undefined) return report("CANNOT-LOOK", name, utxos.reason);

  const { addresses, ledgered, attempts } = ledger.value;
  const atDeposit = utxos.value.filter((u) => addresses.has(u.address));
  const unledgered = atDeposit.filter((u) => !ledgered.has(u.outpoint)).map((u) => u.outpoint);
  const value =
    `db=${file} copy-attempts=${attempts} deposit-addresses=${addresses.size} at-deposit=${atDeposit.length} ` +
    `unledgered=${unledgered.length} outpoints=[${unledgered}]`;
  report(unledgered.length > 0 ? "WARN" : "PASS", name, value);
}

// ─── entry point ──────────────────────────────────────────────────────────

// The Node pin comes first: under the wrong Node nothing else is trusted, the
// argument check included. Then the lock (H14, D11a): the CLI refuses, exit 2,
// before any check runs, unless HARNESS_HOLDER holds the slot's lock or
// setup.lock (preflightLockRefusal). It refuses after the argument check, so an
// unknown flag is still named as one.
export async function main(args = process.argv.slice(2), {
  env = process.env, home = os.homedir(), run = runPreflight, err = console.error,
  version = process.version, readNvmrc = () => fs.readFileSync(NVMRC_PATH, "utf8"),
} = {}) {
  let nodeRefusal;
  try {
    nodeRefusal = checkNodeVersion({
      nvmrc: readNvmrc(), version, command: ["node scripts/polar-preflight.mjs", ...args].join(" "),
    });
  } catch (error) {
    nodeRefusal = `node-version-check: ${error.message}`;
  }
  if (nodeRefusal) {
    err(`polar-preflight: ${nodeRefusal}`);
    return 2;
  }
  const unknown = args.find((arg) => arg !== "--repair");
  if (unknown !== undefined) {
    err(`polar-preflight: unknown argument ${unknown}; the only flag is --repair`);
    return 2;
  }
  let refusal;
  try {
    refusal = preflightLockRefusal(parseSlot(env.HARNESS_SLOT), env.HARNESS_HOLDER, home);
  } catch (error) {
    refusal = error.message;
  }
  if (refusal) {
    err(`polar-preflight: ${refusal}`);
    return 2;
  }
  const { exitCode } = await run({ repair: args.includes("--repair"), env });
  return exitCode;
}

// realpath both ways: a mismatch here would import this file, run nothing and
// exit 0, which is the one outcome a gate must not produce.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(`polar-preflight failed: ${error.stack ?? error}`);
      process.exit(2);
    },
  );
}
