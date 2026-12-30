// guards: trust
// harness-slot.test.mjs — node:test suite for scripts/harness-slot.mjs.
//
// Run the pinned Node 24 binary (.nvmrc) by its path, not whatever `node` is
// first on PATH:
//   ~/.nvm/versions/node/v$(cat .nvmrc)/bin/node --test scripts/harness-slot.test.mjs
//
// Nothing here touches the harness: no docker, no Polar, no .env.dev.* file.
// The lock tests (H14) use a temporary HOME. Every test that runs a script does
// so in a sandbox: that HOME, and a PATH holding only sh, xargs, kill and
// recording stubs for docker, npm, dotenv, lsof and loopd, so a script that
// should have been refused cannot start anything real even if the refusal broke.
// The Polar network list is a fixture shaped like ~/.polar/networks/networks.json,
// and the home directory is fixed at /home/user so slot 1 can be compared with
// the literal scripts at 523e6ab, read from git. A git that cannot run fails the
// pin; it never passes it.
//
// No CI job runs this, and the Stop hook does not watch scripts/. Run it by hand,
// under the heavy lock: node scripts/harness-slot.mjs heavy run -- <node24> --test …

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  acquireLock,
  assertNoReserved,
  dataDir,
  envFile,
  forceReleaseLock,
  HEAVY_HOSTS,
  injectedEnv,
  killPorts,
  parseWorkerStub,
  workerStubPort,
  lockDir,
  lockMain,
  lockRefusal,
  lockStatus,
  loopserverContainer,
  parseSlot,
  readLock,
  releaseLock,
  RESERVED_PORTS,
  resolveNetwork,
  ROLES,
  scriptCommand,
  SCRIPTS,
  slotPorts,
} from "./harness-slot.mjs";
import * as slotModule from "./harness-slot.mjs"; // for exports a named import would fail to load without

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOME = "/home/user";
const BASE = "523e6ab";

// ─── fixtures ─────────────────────────────────────────────────────────────

const lnd = (name, grpc, rest, p2p) => ({ name, implementation: "LND", ports: { rest, grpc, p2p } });
const backend = (rpc, p2p, zmqBlock, zmqTx) =>
  ({ name: "backend1", implementation: "bitcoind", ports: { rpc, p2p, zmqBlock, zmqTx } });

// Network 1 as ubuntu-pc's networks.json has it (Phase 1 read): named
// bitcorn-dev, not bitcorn-dev-1.
const NET1 = {
  id: 1, name: "bitcorn-dev", status: 1, path: "/home/user/.polar/networks/1",
  nodes: {
    bitcoin: [backend(18444, 19445, 28335, 29336)],
    lightning: [
      lnd("Farmer1", 10004, 8084, 9738), lnd("Treasury", 10005, 8085, 9739),
      lnd("Merchant1", 10006, 8086, 9740), lnd("External-Peer-1", 10007, 8087, 9741),
    ],
  },
};
const NET2 = {
  id: 2, name: "bitcorn-dev-2", status: 1, path: "/home/user/.polar/networks/2",
  nodes: {
    bitcoin: [backend(18445, 19446, 28337, 29338)],
    lightning: [
      lnd("Farmer1", 10008, 8088, 9742), lnd("Treasury", 10009, 8089, 9743),
      lnd("Merchant1", 10010, 8090, 9744), lnd("External-Peer-1", 10011, 8091, 9745),
    ],
  },
};
const NETWORKS = { version: "3.0.0", networks: [NET1, NET2] };
const ctx = (slot, networks = NETWORKS) => ({ home: HOME, network: () => resolveNetwork(slot, networks) });
const stubCtx = (slot) => ({ ...ctx(slot), workerStub: true }); // HARNESS_WORKER_STUB=1
const withNode = (net, from, to) => ({
  ...net,
  nodes: { ...net.nodes, lightning: net.nodes.lightning.map((n) => (n.name === from ? { ...n, name: to } : n)) },
});

function scriptsAtBase() {
  const r = spawnSync("git", ["show", `${BASE}:package.json`], { cwd: ROOT, encoding: "utf8" });
  assert.equal(r.status, 0, `git show ${BASE}:package.json could not run: ${r.error ?? r.stderr}`);
  return JSON.parse(r.stdout).scripts;
}
const scriptsNow = () => JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts;

// ─── H7: slot 1 is today ──────────────────────────────────────────────────

test("H7 pin: slot 1's values are today's literal values, every row", () => {
  assert.deepEqual(slotPorts(1), {
    api: [3101, 3102, 3103],
    web: [5173, 5174, 5175],
    loopserver: 11009,
    loopdRpc: [11010, 11020, 11030],
    loopdRest: [8801, 8802, 8803],
  });
  assert.deepEqual(ROLES.map((r) => dataDir(1, r.role, HOME)), [
    "/home/user/.bitcorn-dev/treasury",
    "/home/user/.bitcorn-dev/member-a",
    "/home/user/.bitcorn-dev/member-b",
  ]);
  assert.equal(loopserverContainer(1), "bitcorn-loopserver");
  assert.deepEqual(resolveNetwork(1, NETWORKS), {
    id: 1, name: "bitcorn-dev",
    lndGrpcPort: { Farmer1: 10004, Treasury: 10005, Merchant1: 10006, "External-Peer-1": 10007 },
  });
  assert.deepEqual(ROLES.map((r) => envFile(1, r.role)), [".env.dev.treasury", ".env.dev.member-a", ".env.dev.member-b"]);
  // dev-safety R2 (decisions/2026-11-13-dev-safety-rulings-r1-to-r5-…, R2) supersedes D15 for this one
  // value: slot 1 injects API_LISTEN_HOST=127.0.0.1 and nothing else.
  for (const i of ROLES.keys()) {
    assert.deepEqual(injectedEnv(1, i, ctx(1)), { API_LISTEN_HOST: "127.0.0.1" }, "R2: slot 1 injects only API_LISTEN_HOST");
  }
});

// dev-safety R2 (decisions/2026-11-13-dev-safety-rulings-r1-to-r5-…, R2): the API lines now carry
// API_LISTEN_HOST=127.0.0.1 after `cd app/api && `; every other byte is still 523e6ab's. The spec's own
// H8 text is corrected by a vault pass, not here.
const R2_PREFIX = "cd app/api && ";
const withListenHost = (text) => {
  assert.equal(text.split(R2_PREFIX).length, 2, `exactly one ${JSON.stringify(R2_PREFIX)} in ${JSON.stringify(text)}`);
  return text.replace(R2_PREFIX, `${R2_PREFIX}API_LISTEN_HOST=127.0.0.1 `);
};

test(`H8 pin: with the slot unset, every slot-1 command line is byte-identical to ${BASE}, the API lines plus R2's host`, () => {
  const base = scriptsAtBase();
  // dev:loopserver follows H9 and dev:kill follows H11; both are pinned below.
  // dev:workerStub is new since BASE, and refused without its switch (pinned below).
  const pinned = SCRIPTS.filter((s) => s !== "dev:loopserver" && s !== "dev:kill" && s !== "dev:workerStub");
  const api = new Set(ROLES.map((r) => r.api));
  for (const script of pinned) {
    const expected = api.has(script) ? withListenHost(base[script]) : base[script];
    assert.equal(scriptCommand(script, 1, ctx(1)), expected, `${script} differs from ${BASE}${api.has(script) ? " + R2" : ""}`);
  }
});

// Root scripts added since BASE by other arcs, each pinned to its exact text and
// the commit that added it. Anything else new still fails "the set changed".
const ADDED_SINCE_BASE = {
  "lock:refresh": "node scripts/lock-refresh.mjs", // 452b992, lockfile arc (develop)
  // workflow-app worker stub (2026-12-04): runs scripts/worker-stub.mjs through this module.
  "dev:workerStub": "node scripts/node-version-check.mjs && node scripts/harness-slot.mjs run dev:workerStub",
};

// Node version check (2026-11-30, fix/node-version-check): every dev:* script
// but the two teardowns runs scripts/node-version-check.mjs first, so a Node
// other than .nvmrc's is refused before anything starts. The teardowns stay
// bare: they start no Node runtime of the app, and are what clears a hung boot.
const NODE_CHECK = "node scripts/node-version-check.mjs && ";
const UNCHECKED = new Set(["dev:kill", "dev:loopserver-stop"]);

test("H8 wiring: each dev:* script runs the Node check and then this module under its own name, or is unchanged text", () => {
  const base = scriptsAtBase();
  const now = scriptsNow();
  assert.deepEqual(Object.keys(now), [...Object.keys(base), ...Object.keys(ADDED_SINCE_BASE)], "the set of npm scripts changed");
  for (const [name, text] of Object.entries(now)) {
    const check = name.startsWith("dev:") && !UNCHECKED.has(name) ? NODE_CHECK : "";
    if (name in ADDED_SINCE_BASE) assert.equal(text, ADDED_SINCE_BASE[name], `${name} differs from its pinned text`);
    else if (SCRIPTS.includes(name)) assert.equal(text, `${check}node scripts/harness-slot.mjs run ${name}`, name);
    else if (!name.startsWith("_comment")) assert.equal(text, `${check}${base[name]}`, `${name} should be unchanged`);
  }
});

test("H8: no command passes dotenv-cli -o, which would let the env file override the slot's values", () => {
  for (const slot of [1, 2]) {
    for (const s of SCRIPTS) {
      for (const c of [ctx(slot), stubCtx(slot)]) {
        if (s === "dev:workerStub" && !c.workerStub) continue; // refused without the switch
        const command = scriptCommand(s, slot, c);
        assert.doesNotMatch(command, /\bdotenv\b[^&;|]*\s(-o|--override)\b/, `${s} slot ${slot}${c.workerStub ? " (stub on)" : ""}`);
      }
    }
  }
});

// ─── H7: slot 2 ───────────────────────────────────────────────────────────

test("H7 slot 2: every row", () => {
  assert.deepEqual(slotPorts(2), {
    api: [3111, 3112, 3113],
    web: [5183, 5184, 5185],
    loopserver: 11109,
    loopdRpc: [11110, 11120, 11130],
    loopdRest: [8901, 8902, 8903],
  });
  assert.deepEqual(ROLES.map((r) => dataDir(2, r.role, HOME)), [
    "/home/user/.bitcorn-dev/slot-2/treasury",
    "/home/user/.bitcorn-dev/slot-2/member-a",
    "/home/user/.bitcorn-dev/slot-2/member-b",
  ]);
  assert.equal(loopserverContainer(2), "bitcorn-loopserver-2");
  assert.deepEqual(resolveNetwork(2, NETWORKS), {
    id: 2, name: "bitcorn-dev-2",
    lndGrpcPort: { Farmer1: 10008, Treasury: 10009, Merchant1: 10010, "External-Peer-1": 10011 },
  });
  assert.deepEqual(ROLES.map((r) => envFile(2, r.role)),
    [".env.dev.slot-2.treasury", ".env.dev.slot-2.member-a", ".env.dev.slot-2.member-b"]);
  assert.deepEqual(injectedEnv(2, 1, ctx(2)), {
    PORT: "3112",
    DB_DIR: "/home/user/.bitcorn-dev/slot-2/member-a/db",
    SECRETS_DIR: "/home/user/.bitcorn-dev/slot-2/member-a/secrets",
    LND_GRPC_HOST: "127.0.0.1:10008",
    LND_DIR: "/home/user/.polar/networks/2/volumes/lnd/Farmer1",
    LOOP_GRPC_PORT: "11120",
    LOOP_TLS_CERT_PATH: "/home/user/.bitcorn-dev/slot-2/member-a/loopd/regtest/tls.cert",
    LOOP_MACAROON_PATH: "/home/user/.bitcorn-dev/slot-2/member-a/loopd/regtest/loop.macaroon",
    BITCOIN_NETWORK: "regtest",
    LOOP_GRPC_HOST: "127.0.0.1",
    API_LISTEN_HOST: "127.0.0.1", // dev-safety R2
  });
});

test("H8 slot 2: the command lines carry slot 2's values", () => {
  const c = ctx(2);
  assert.equal(scriptCommand("dev:webB", 2, c),
    "cd app/web && VITE_API_BASE=http://localhost:3113 npm run dev -- --port 5185 --strictPort");
  assert.equal(scriptCommand("dev:loopd-T", 2, c),
    "~/.bitcorn-dev/loopserver/loopd --network=regtest --loopdir=/home/user/.bitcorn-dev/slot-2/treasury/loopd " +
    "--rpclisten=localhost:11110 --restlisten=localhost:8901 --lnd.host=127.0.0.1:10009 " +
    "--lnd.macaroonpath=/home/user/.polar/networks/2/volumes/lnd/Treasury/data/chain/bitcoin/regtest/admin.macaroon " +
    "--lnd.tlspath=/home/user/.polar/networks/2/volumes/lnd/Treasury/tls.cert --server.host=localhost:11109 --server.notls");
  assert.equal(scriptCommand("dev:treasury", 2, c),
    "cd app/api && PORT=3111 DB_DIR=/home/user/.bitcorn-dev/slot-2/treasury/db " +
    "SECRETS_DIR=/home/user/.bitcorn-dev/slot-2/treasury/secrets LND_GRPC_HOST=127.0.0.1:10009 " +
    "LND_DIR=/home/user/.polar/networks/2/volumes/lnd/Treasury LOOP_GRPC_PORT=11110 " +
    "LOOP_TLS_CERT_PATH=/home/user/.bitcorn-dev/slot-2/treasury/loopd/regtest/tls.cert " +
    "LOOP_MACAROON_PATH=/home/user/.bitcorn-dev/slot-2/treasury/loopd/regtest/loop.macaroon " +
    "BITCOIN_NETWORK=regtest LOOP_GRPC_HOST=127.0.0.1 API_LISTEN_HOST=127.0.0.1 " + // API_LISTEN_HOST: dev-safety R2
    "dotenv -e ../../.env.dev.slot-2.treasury -- npm run dev");
  assert.equal(scriptCommand("dev:loopserver-stop", 2, c),
    "docker stop bitcorn-loopserver-2 2>/dev/null && echo 'loopserver stopped'");
});

// ─── H7: reserved ports ───────────────────────────────────────────────────

test("H7 reserved, through the formulas: no slot from 1 to 40 computes 3109 or 13009, and slot 21 is refused", () => {
  for (let slot = 1; slot <= 40; slot++) {
    if (slot === 21) {
      assert.throws(() => slotPorts(21), /slot 21 refused: its computed port 13009 is lnagent's tunnel port/);
      continue;
    }
    const p = slotPorts(slot);
    const all = [...p.api, ...p.web, p.loopserver, ...p.loopdRpc, ...p.loopdRest];
    assert.ok(!all.includes(3109) && !all.includes(13009), `slot ${slot}: ${all}`);
  }
});

test("H7 reserved, directly: the guard refuses 3109 and 13009 fed to it, and passes their neighbours", () => {
  assert.throws(() => assertNoReserved([3108, 3109], 5), /slot 5 refused: its computed port 3109 is the app's reserved/);
  assert.throws(() => assertNoReserved([13009], 5), /13009/);
  assert.doesNotThrow(() => assertNoReserved([3108, 3110, 13008, 13010], 5));
});

// ─── H7: the Polar network ────────────────────────────────────────────────

test("H7 network: slot 2 is refused when bitcorn-dev-2 is absent, with no fallback to network 1", () => {
  const only1 = { networks: [NET1] };
  assert.throws(() => resolveNetwork(2, only1), /slot 2: no Polar network with the name bitcorn-dev-2/);
  assert.throws(() => scriptCommand("dev:loopd-T", 2, ctx(2, only1)), /slot 2: no Polar network/);
});

test("H7 network: slot 1 resolves to id 1, named bitcorn-dev, and not to a network named bitcorn-dev-1", () => {
  const decoy = { ...NET2, id: 7, name: "bitcorn-dev-1" };
  assert.equal(resolveNetwork(1, NETWORKS).id, 1);
  assert.equal(resolveNetwork(1, { networks: [decoy, NET1] }).id, 1);
});

test("H7 D16: a network whose node names differ from the five is refused, in slot 1 and slot N", () => {
  assert.throws(() => resolveNetwork(2, { networks: [withNode(NET2, "Farmer1", "Farmer2")] }),
    /slot 2: Polar network 2 \(bitcorn-dev-2\) has nodes \[.*Farmer2.*\], not the five/);
  assert.throws(() => resolveNetwork(1, { networks: [withNode(NET1, "Merchant1", "carol")] }), /not the five/);
  const extra = { ...NET2, nodes: { ...NET2.nodes, lightning: [...NET2.nodes.lightning, lnd("dave", 1, 2, 3)] } };
  assert.throws(() => resolveNetwork(2, { networks: [extra] }), /not the five/);
});

// D16 as amended by R-76 and R-79: slot 1's network may declare Farmer2 (EXTRA_LND).
// The refuse case is the undeclared `dave` above.
test("H7 D16 amended: slot 1's network that declares Farmer2 resolves, with Farmer2's gRPC port in extras", () => {
  const declared = { ...NET1, nodes: { ...NET1.nodes, lightning: [...NET1.nodes.lightning, lnd("Farmer2", 10008, 8088, 9742)] } };
  assert.deepEqual(resolveNetwork(1, { networks: [declared] }), {
    id: 1, name: "bitcorn-dev",
    lndGrpcPort: { Farmer1: 10004, Treasury: 10005, Merchant1: 10006, "External-Peer-1": 10007, Farmer2: 10008 },
    extras: [{ name: "Farmer2", grpc: 10008 }],
  });
});

// ─── H7, D14, D15: the env files by slot ──────────────────────────────────

test("H7 env files: slot 1 selects today's .env.dev.<role> and injects only R2's host; slot 2 selects .env.dev.slot-2.<role>", () => {
  for (const [i, r] of ROLES.entries()) {
    const one = scriptCommand(r.api, 1, ctx(1));
    const two = scriptCommand(r.api, 2, ctx(2));
    // API_LISTEN_HOST: dev-safety R2, which supersedes D15 for that value only.
    assert.match(one, new RegExp(`^cd app/api && API_LISTEN_HOST=127\\.0\\.0\\.1 dotenv -e \\.\\./\\.\\./\\.env\\.dev\\.${r.role} +-- npm run dev$`));
    assert.match(two, new RegExp(`dotenv -e \\.\\./\\.\\./\\.env\\.dev\\.slot-2\\.${r.role} -- npm run dev$`));
    assert.match(two, new RegExp(`PORT=${3111 + i} `));
  }
});

// dev-safety R2 (decisions/2026-11-13-dev-safety-rulings-r1-to-r5-…, R2): slot 1 now injects
// API_LISTEN_HOST, so "slot 1's inject neither" holds for these two values only, not "inject nothing".
test("ruling (b): slot 2's API lines inject BITCOIN_NETWORK=regtest and LOOP_GRPC_HOST=127.0.0.1; slot 1's inject neither (R2's host aside)", () => {
  for (const r of ROLES) {
    const one = scriptCommand(r.api, 1, ctx(1));
    const two = scriptCommand(r.api, 2, ctx(2));
    assert.match(two, / BITCOIN_NETWORK=regtest .* dotenv -e /, `${r.api} slot 2`);
    assert.match(two, / LOOP_GRPC_HOST=127\.0\.0\.1 .*dotenv -e /, `${r.api} slot 2`);
    assert.doesNotMatch(one, /BITCOIN_NETWORK|LOOP_GRPC_HOST/, `${r.api} slot 1`);
    assert.match(one, /^cd app\/api && API_LISTEN_HOST=127\.0\.0\.1 dotenv -e /, `${r.api} slot 1: R2's host, and only it`);
  }
});

test("R2: every slot's API environment injects API_LISTEN_HOST=127.0.0.1, slot 1 and slot N; no other line carries it", () => {
  for (const slot of [1, 2, 3]) {
    const c = ctx(slot, { networks: [NET1, NET2, { ...NET2, id: 3, name: "bitcorn-dev-3" }] });
    for (const [i, r] of ROLES.entries()) {
      assert.equal(injectedEnv(slot, i, c).API_LISTEN_HOST, "127.0.0.1", `${r.api} slot ${slot}: injectedEnv`);
      assert.match(scriptCommand(r.api, slot, c), / API_LISTEN_HOST=127\.0\.0\.1 dotenv -e /, `${r.api} slot ${slot}: command line`);
    }
    for (const s of SCRIPTS.filter((s) => !ROLES.some((r) => r.api === s))) {
      const sc = s === "dev:workerStub" ? { ...c, workerStub: true } : c; // refused without its switch
      assert.doesNotMatch(scriptCommand(s, slot, sc), /API_LISTEN_HOST/, `${s} slot ${slot}`);
    }
  }
});

// ─── H9: loopserver ───────────────────────────────────────────────────────

test("H9 slot 1: dev:loopserver on network 1's bridge, mapped to 127.0.0.1:11009", () => {
  assert.equal(scriptCommand("dev:loopserver", 1, ctx(1)),
    "if docker container inspect bitcorn-loopserver >/dev/null 2>&1; then docker start bitcorn-loopserver; " +
    "else docker run -d --name bitcorn-loopserver " +
    "--network polar-network-1_default -p 127.0.0.1:11009:11009 " +
    "-v /home/user/.polar/networks/1/volumes/lnd/External-Peer-1:/lnd:ro " +
    "lightninglabs/loopserver:v0.9.221-beta daemon --maxamt=5000000 " +
    "--lnd.host=polar-n1-External-Peer-1:10009 --lnd.macaroondir=/lnd/data/chain/bitcoin/regtest --lnd.tlspath=/lnd/tls.cert " +
    "--bitcoin.host=polar-n1-backend1:18443 --bitcoin.user=polaruser --bitcoin.password=polarpass " +
    "--bitcoin.zmqpubrawblock=tcp://polar-n1-backend1:28334 --bitcoin.zmqpubrawtx=tcp://polar-n1-backend1:28335; fi " +
    "&& echo 'loopserver started on 127.0.0.1:11009 — check `docker logs bitcorn-loopserver` (persists on crash)'");
});

test("H9 ZMQ: rawblock dials the container's 28334 and rawtx its 28335, never the host's 28335/29336", () => {
  for (const [slot, id] of [[1, 1], [2, 2]]) {
    const c = scriptCommand("dev:loopserver", slot, ctx(slot));
    assert.match(c, new RegExp(`--bitcoin\\.zmqpubrawblock=tcp://polar-n${id}-backend1:28334 `));
    assert.match(c, new RegExp(`--bitcoin\\.zmqpubrawtx=tcp://polar-n${id}-backend1:28335; fi `));
    assert.doesNotMatch(c, /29336/);
  }
});

test("H9 binding: every slot's loopserver maps only 127.0.0.1:<slot port> to 11009, on its bridge, not host networking", () => {
  for (const [slot, port, id] of [[1, 11009, 1], [2, 11109, 2]]) {
    const c = scriptCommand("dev:loopserver", slot, ctx(slot));
    const mappings = c.match(/ -p \S+/g);
    assert.deepEqual(mappings, [` -p 127.0.0.1:${port}:11009`], `slot ${slot}`);
    assert.match(c, new RegExp(`--network polar-network-${id}_default `));
    assert.doesNotMatch(c, /--network host|:1100\b/);
  }
});

// ─── H11: dev:kill ────────────────────────────────────────────────────────

test("H11: slot 1's and slot 2's kill lists do not overlap, carry the loopd REST ports, and no loopserver port", () => {
  const one = killPorts(1);
  const two = killPorts(2);
  console.log(`slot 1 kill list: ${one}\nslot 2 kill list: ${two}`);
  assert.deepEqual(one.filter((p) => two.includes(p)), [], "overlap");
  for (const [list, rest] of [[one, [8801, 8802, 8803]], [two, [8901, 8902, 8903]]]) {
    for (const p of rest) assert.ok(list.includes(p), `REST ${p}`);
    for (const p of [11009, 11109]) assert.ok(!list.includes(p), `loopserver ${p}`);
  }
});

test("H11/H15: dev:kill's kill and --print command lines for slot 1, both selecting listeners only", () => {
  const ports = "3101,3102,3103,5173,5174,5175,11010,11020,11030,8801,8802,8803";
  assert.equal(scriptCommand("dev:kill", 1, ctx(1)),
    `lsof -t -nP -iTCP:${ports} -sTCP:LISTEN | xargs -r kill -9 2>/dev/null; ` +
    "echo 'dev ports cleared (incl loopd; stop loopserver with npm run dev:loopserver-stop)'");
  assert.equal(scriptCommand("dev:kill", 1, ctx(1), ["--print"]),
    `lsof -t -nP -iTCP:${ports} -sTCP:LISTEN || echo 'no listener on slot 1 ports'`);
  assert.doesNotMatch(scriptCommand("dev:kill", 1, ctx(1), ["--print"]), /kill/);
  assert.throws(() => scriptCommand("dev:kill", 1, ctx(1), ["--all"]), /dev:kill takes only --print/);
});

// ─── the slot and the shell ───────────────────────────────────────────────

test("HARNESS_SLOT: unset is 1; a whole number from 1 is taken; anything else is refused", () => {
  assert.equal(parseSlot(undefined), 1);
  assert.equal(parseSlot("2"), 2);
  for (const bad of ["", "0", "-1", "abc", "2.5", " 2"]) assert.throws(() => parseSlot(bad), /HARNESS_SLOT/, bad);
});

test("shell text: a home directory the command lines would have to quote is refused", () => {
  assert.throws(() => dataDir(1, "treasury", "/home/a b"), /do not quote/);
  assert.equal(scriptCommand("dev:webT", 1, ctx(1), ["--open", "a b"]),
    "cd app/web && VITE_API_BASE=http://localhost:3101 npm run dev -- --port 5173 --strictPort --open 'a b'");
});

test("cli: command prints the resolved line and run is refused for an unknown script", () => {
  const script = path.join(ROOT, "scripts", "harness-slot.mjs");
  const env = { ...process.env, HARNESS_SLOT: "1" };
  const printed = spawnSync(process.execPath, [script, "command", "dev:webA"], { encoding: "utf8", env });
  assert.equal(printed.status, 0, printed.stderr);
  assert.equal(printed.stdout, "cd app/web && VITE_API_BASE=http://localhost:3102 npm run dev -- --port 5174 --strictPort\n");
  const unknown = spawnSync(process.execPath, [script, "run", "dev:nope"], { encoding: "utf8", env });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /no slot command for "dev:nope"/);
  const bad = spawnSync(process.execPath, [script, "command", "dev:webA"], { encoding: "utf8", env: { ...env, HARNESS_SLOT: "x" } });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /HARNESS_SLOT must be/);
});

test("(h) running under the Node major pinned in .nvmrc", () => {
  const pinned = fs.readFileSync(path.join(ROOT, ".nvmrc"), "utf8").trim().split(".")[0];
  assert.equal(process.versions.node.split(".")[0], pinned);
  console.log(`process.version ${process.version}`);
});

// ─── H14: the lock ────────────────────────────────────────────────────────

const MODULE = path.join(ROOT, "scripts", "harness-slot.mjs");
const T0 = new Date("2026-11-10T20:00:00Z");
const at = (minutes) => new Date(T0.getTime() + minutes * 60_000);
// Every temp folder this file makes, removed at the end, pass or fail.
const tempDirs = [];
const tempDir = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});
const tmpHome = () => tempDir("harness-lock-");
const lockPath = (home, name) => path.join(lockDir(home), name);
const history = (home) => {
  const file = lockPath(home, "history.log");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
};
const take = (home, target, holder = "harness-host", now = T0) =>
  acquireLock({ home, target, holder, go: "Ethan, orchestrator chat 2026-11-10", now, host: "test-host" });

test("H14 acquire (L1): a first acquire writes the five fields; a second is refused naming the holder, the file unchanged", () => {
  const home = tmpHome();
  console.log(take(home, 1));
  const text = fs.readFileSync(lockPath(home, "slot-1.lock"), "utf8");
  console.log(`cat slot-1.lock:\n${text}`);
  assert.deepEqual(JSON.parse(text), {
    holder: "harness-host", go: "Ethan, orchestrator chat 2026-11-10",
    acquired_at: "2026-11-10T20:00:00Z", host: "test-host", slot: 1,
  });
  assert.throws(() => take(home, 1, "drive-mode", at(1)), /slot 1 is already locked by "harness-host" since 2026-11-10T20:00:00Z/);
  assert.equal(fs.readFileSync(lockPath(home, "slot-1.lock"), "utf8"), text, "the second acquire must not touch the file");
  assert.equal(history(home).length, 1, "a refused acquire writes no history line");
});

test("H14 release (L2): a non-holder release is refused and leaves the file; the holder's removes it and prints the one-line report", () => {
  const home = tmpHome();
  take(home, 1);
  assert.throws(() => releaseLock({ home, target: 1, holder: "drive-mode", now: at(5) }),
    /slot 1 is held by "harness-host", not "drive-mode"/);
  assert.ok(fs.existsSync(lockPath(home, "slot-1.lock")), "a refused release must leave the lock");
  const report = releaseLock({ home, target: 1, holder: "harness-host", now: at(62) });
  console.log(report);
  assert.equal(report, 'harness lock released: slot 1, holder harness-host, held 2026-11-10T20:00:00Z to ' +
    '2026-11-10T21:02:00Z (1h02m) on test-host; go "Ethan, orchestrator chat 2026-11-10"');
  assert.doesNotMatch(report, /\n/, "the report is one line");
  assert.ok(!fs.existsSync(lockPath(home, "slot-1.lock")));
  assert.throws(() => releaseLock({ home, target: 1, holder: "harness-host" }), /slot 1: no lock to release/);
});

test("H14 forced release: removes the file, whoever holds it, and logs a force-release line with the reason", () => {
  const home = tmpHome();
  take(home, 1, "drive-mode");
  console.log(forceReleaseLock({ home, target: 1, reason: "stale: drive-mode's session ended", now: at(30) }));
  assert.ok(!fs.existsSync(lockPath(home, "slot-1.lock")));
  const last = history(home).at(-1);
  console.log(`history: ${last}`);
  assert.equal(last, '2026-11-10T20:30:00Z force-release lock="slot 1" holder="drive-mode" ' +
    'acquired_at="2026-11-10T20:00:00Z" reason="stale: drive-mode\'s session ended"');
});

test("H14 empty values (L7): an empty or missing --go, and an empty --reason, are refused and write nothing", () => {
  for (const go of ["", "   ", undefined]) {
    const home = tmpHome();
    assert.throws(() => acquireLock({ home, target: 1, holder: "harness-host", go }), /--go must be given and not empty/, `go=${JSON.stringify(go)}`);
    assert.ok(!fs.existsSync(lockDir(home)), `go=${JSON.stringify(go)}: no lock file and no history may be written`);
  }
  const cli = tmpHome();
  assert.throws(() => lockMain(["acquire", "--slot", "1", "--holder", "harness-host", "--go", ""], { home: cli }), /--go must be given and not empty/);
  assert.throws(() => lockMain(["acquire", "--slot", "1", "--holder", "harness-host"], { home: cli }), /--go must be given and not empty/);
  assert.ok(!fs.existsSync(lockDir(cli)));
  const home = tmpHome();
  take(home, 1);
  for (const reason of ["", "  ", undefined]) {
    assert.throws(() => forceReleaseLock({ home, target: 1, reason }), /--reason must be given and not empty/, `reason=${JSON.stringify(reason)}`);
  }
  assert.throws(() => lockMain(["release", "--slot", "1", "--force", "--reason", ""], { home }), /--reason must be given and not empty/);
  assert.ok(fs.existsSync(lockPath(home, "slot-1.lock")), "a refused forced release must leave the lock");
  assert.equal(history(home).length, 1, "only the acquire's line");
});

test("H14 history (L8): one line for each acquire, release and forced release, in order", () => {
  const home = tmpHome();
  take(home, 1, "harness-host", at(0));
  releaseLock({ home, target: 1, holder: "harness-host", now: at(10) });
  take(home, 1, "drive-mode", at(20));
  forceReleaseLock({ home, target: 1, reason: "stale", now: at(30) });
  take(home, "setup", "harness-host", at(40));
  releaseLock({ home, target: "setup", holder: "harness-host", now: at(50) });
  const lines = history(home);
  console.log(lines.join("\n"));
  const expected = [
    /^2026-11-10T20:00:00Z acquire lock="slot 1" holder="harness-host" go="Ethan, orchestrator chat 2026-11-10" host="test-host"$/,
    /^2026-11-10T20:10:00Z release lock="slot 1" holder="harness-host" acquired_at="2026-11-10T20:00:00Z" held="0h10m"$/,
    /^2026-11-10T20:20:00Z acquire lock="slot 1" holder="drive-mode" /,
    /^2026-11-10T20:30:00Z force-release lock="slot 1" holder="drive-mode" acquired_at="2026-11-10T20:20:00Z" reason="stale"$/,
    /^2026-11-10T20:40:00Z acquire lock="setup" holder="harness-host" /,
    /^2026-11-10T20:50:00Z release lock="setup" holder="harness-host" /,
  ];
  assert.equal(lines.length, expected.length, `history has ${lines.length} lines`);
  expected.forEach((re, i) => assert.match(lines[i], re, `line ${i + 1}`));
});

test("H14 exclusion (L5): with a slot lock held, a setup acquire is refused", () => {
  const home = tmpHome();
  take(home, 2, "drive-mode");
  assert.throws(() => take(home, "setup"), /setup refused: slot locks are held \(slot 2 by "drive-mode"\)/);
  assert.ok(!fs.existsSync(lockPath(home, "setup.lock")));
});

test("H14 exclusion (L6): with setup.lock held, a slot acquire by another holder is refused", () => {
  const home = tmpHome();
  take(home, "setup", "harness-host");
  for (const slot of [1, 2]) {
    assert.throws(() => take(home, slot, "drive-mode"), new RegExp(`slot ${slot} refused: setup.lock is held by "harness-host"`));
    assert.ok(!fs.existsSync(lockPath(home, `slot-${slot}.lock`)));
  }
});

// THE HANDOFF (2026-11-23: a repair released setup before taking slot 1, leaving network 1 unlocked 16 m 40 s).
test("handoff: setup's own holder may take a slot under it; another holder may not; setup is still refused over any slot", () => {
  const home = tmpHome();
  take(home, "setup", "repair-arc");
  console.log(take(home, 1, "repair-arc", at(1)));
  assert.ok(fs.existsSync(lockPath(home, "slot-1.lock")), "the same holder holds setup and slot 1 at once");
  assert.ok(fs.existsSync(lockPath(home, "setup.lock")));
  assert.throws(() => take(home, 2, "drive-mode", at(2)), /slot 2 refused: setup\.lock is held by "repair-arc"/);
  assert.ok(!fs.existsSync(lockPath(home, "slot-2.lock")));
  // setup is taken before the slot, never after: with the holder's own slot held, a new setup is refused.
  releaseLock({ home, target: "setup", holder: "repair-arc", now: at(3) });
  assert.throws(() => take(home, "setup", "repair-arc", at(4)), /setup refused: slot locks are held \(slot 1 by "repair-arc"\)/);
  // an unreadable setup.lock matches no holder, not even the unreadable holder string
  const garbled = tmpHome();
  fs.mkdirSync(lockDir(garbled), { recursive: true });
  fs.writeFileSync(lockPath(garbled, "setup.lock"), "{ not json\n");
  assert.throws(() => take(garbled, 1, "(unreadable lock file)"), /slot 1 refused: setup\.lock is held by "\(unreadable lock file\)"/);
});

test("handoff: hold setup, take the slot, release setup — history.log never shows a moment with neither lock", () => {
  const home = tmpHome();
  take(home, "setup", "repair-arc", at(0));
  take(home, 1, "repair-arc", at(1));
  releaseLock({ home, target: "setup", holder: "repair-arc", now: at(2) });
  const lines = history(home);
  console.log(lines.join("\n"));
  const events = lines.map((l) => l.match(/ (acquire|release) lock="([^"]+)" holder="([^"]+)"/).slice(1).join(" "));
  assert.deepEqual(events, ["acquire setup repair-arc", "acquire slot 1 repair-arc", "release setup repair-arc"]);
  assert.ok(events.indexOf("acquire slot 1 repair-arc") < events.indexOf("release setup repair-arc"), "slot acquired before setup released");
  assert.equal(readLock(home, 1).holder, "repair-arc", "the slot is held when setup is gone");
  assert.equal(readLock(home, "setup"), null);
});

test("handoff back-out: setup taken by the slot's own holder between the create and the second check is no conflict", () => {
  const home2 = tmpHome();
  const race2 = { afterCreate: () => realWriteSetupAs(home2, "repair-arc") };
  acquireLock({ home: home2, target: 1, holder: "repair-arc", go: "x", now: T0, host: "test-host", race: race2 });
  assert.equal(readLock(home2, 1).holder, "repair-arc", "the slot is kept");
  const home3 = tmpHome();
  const race3 = { afterCreate: () => realWriteSetupAs(home3, "other-arc") };
  assert.throws(() => acquireLock({ home: home3, target: 1, holder: "repair-arc", go: "x", now: T0, host: "test-host", race: race3 }),
    /slot 1 refused: setup\.lock is held by "other-arc"/);
  assert.equal(readLock(home3, 1), null, "another holder's setup still backs the slot out");
});

test("H14 lockRefusal: no lock, unset holder, wrong holder, setup held, and the matching holder", () => {
  const home = tmpHome();
  const refusal = (slot, holder) => lockRefusal(slot, holder, home) ?? "(no refusal: allowed)";
  assert.match(refusal(1, "harness-host"), /^slot 1 refused: no lock\. Acquire it first/);
  take(home, 1);
  assert.match(refusal(1, undefined), /locked by "harness-host", and HARNESS_HOLDER is unset/);
  assert.match(refusal(1, "drive-mode"), /locked by "harness-host", not HARNESS_HOLDER "drive-mode"/);
  assert.equal(lockRefusal(1, "harness-host", home), null);
  assert.match(refusal(2, "harness-host"), /^slot 2 refused: no lock/, "slot 1's lock does not cover slot 2");
  fs.writeFileSync(lockPath(home, "setup.lock"), JSON.stringify({ holder: "polar-setup" })); // the impossible both-held case
  assert.match(refusal(1, "harness-host"), /setup\.lock is held by "polar-setup"/);
});

test("handoff: the dev:* scripts' lockRefusal still refuses under setup, even for setup's own holder holding the slot", () => {
  const home = tmpHome();
  take(home, "setup", "repair-arc");
  take(home, 1, "repair-arc");
  assert.match(lockRefusal(1, "repair-arc", home) ?? "(allowed)", /slot 1 refused: setup\.lock is held by "repair-arc" \(a Polar setup window\)/);
});

test("H14 lock status: lists what is held, read-only", () => {
  const home = tmpHome();
  assert.equal(lockStatus(home), "no locks held");
  take(home, 1);
  take(home, 2, "drive-mode", at(5));
  // R5: a fresh lock, taken on this host, with a listener on its slot's ports, is not SUSPECT, so its line
  // is exactly the pre-R5 line (this is also R5's anti-vacuity case).
  const status = lockMain(["status"], { home, now: at(10), host: "test-host", listening: () => true });
  console.log(status);
  assert.equal(status, 'slot 1: held by harness-host since 2026-11-10T20:00:00Z on test-host; go "Ethan, orchestrator chat 2026-11-10"\n' +
    'slot 2: held by drive-mode since 2026-11-10T20:05:00Z on test-host; go "Ethan, orchestrator chat 2026-11-10"');
  assert.equal(history(home).length, 2, "status writes nothing");
});

// The heavy lock refuses a machine HEAVY_HOSTS does not name, as CI's are not. The
// sandboxed command is told it runs on ubuntu-pc, under that machine's account.
// Through NODE_OPTIONS, so the process it starts to hold heavy is told so too.
const HOST = "ubuntu-pc";
const ON_HOST = `--import=data:text/javascript,${encodeURIComponent(`import os from "node:os"; os.hostname = () => "${HOST}";`)}`;

// The sandbox: a temporary HOME with network 1's networks.json and a stub
// loopd, and a PATH of stubs that only record their argv to $STUB_LOG.
function sandbox() {
  const home = tmpHome();
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  const stub = '#!/bin/sh\necho "${0##*/} $*" >> "$STUB_LOG"\nexit 0\n'; // no basename: PATH has only the stubs
  for (const name of ["docker", "npm", "dotenv", "lsof", "node"]) fs.writeFileSync(path.join(bin, name), stub, { mode: 0o755 });
  for (const [name, target] of [["sh", "/usr/bin/sh"], ["xargs", "/usr/bin/xargs"], ["kill", "/usr/bin/kill"]]) {
    fs.symlinkSync(target, path.join(bin, name));
  }
  fs.mkdirSync(path.join(home, ".bitcorn-dev", "loopserver"), { recursive: true });
  fs.writeFileSync(path.join(home, ".bitcorn-dev", "loopserver", "loopd"), stub, { mode: 0o755 });
  fs.mkdirSync(path.join(home, ".polar", "networks"), { recursive: true });
  fs.writeFileSync(path.join(home, ".polar", "networks", "networks.json"), JSON.stringify({ networks: [NET1] }));
  const log = path.join(home, "stub.log");
  const diskfree = path.join(home, "diskfree");
  fs.writeFileSync(diskfree, "1000000\n");
  const run = (args, extra = {}) => {
    fs.rmSync(log, { force: true });
    const r = spawnSync(process.execPath, [MODULE, ...args], {
      cwd: ROOT, encoding: "utf8", timeout: 20_000,
      // HARNESS_HEAVY_TEST_HOME: `lock acquire --slot` takes heavy first (the lock
      // order), so the sandbox is its heavy home too, never the account's real
      // heavy.lock; at one heavy slot, so its history is the same on any host;
      // and plenty of free disk, so its admission never depends on this host's.
      env: {
        PATH: bin, HOME: home, STUB_LOG: log, HARNESS_HEAVY_TEST_HOME: home, HARNESS_HEAVY_LIMIT: "1",
        HARNESS_HEAVY_TEST_ACCOUNT: HEAVY_HOSTS.get(HOST).account, NODE_OPTIONS: ON_HOST,
        HARNESS_HEAVY_TEST_DISKFREE: diskfree, ...extra,
      },
    });
    const ran = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, ran };
  };
  return { home, run };
}

const ACTING = SCRIPTS; // every script `run` executes starts, stops or kills (dev:kill without --print included)

test("H14 enforcement (L3): with no lock, every script that starts, stops or kills is refused naming \"no lock\", and nothing runs", () => {
  const { run } = sandbox();
  for (const script of ACTING) {
    const r = run(["run", script]);
    assert.equal(r.status, 2, `${script}: exit ${r.status}, stderr ${r.stderr}`);
    assert.match(r.stderr, /refused: no lock/, script);
    assert.equal(r.ran, "", `${script} must start nothing, ran: ${r.ran}`);
  }
  console.log(`no lock, ${ACTING.length} scripts refused, e.g.: ${run(["run", "dev:loopserver"]).stderr.trim()}`);
});

test("H14 enforcement (L4): with the lock held, a mismatched or unset HARNESS_HOLDER is refused naming the holder", () => {
  const { home, run } = sandbox();
  take(home, 1);
  for (const script of ACTING) {
    for (const holder of [{ HARNESS_HOLDER: "drive-mode" }, {}]) {
      const r = run(["run", script], holder);
      assert.equal(r.status, 2, `${script} ${JSON.stringify(holder)}: exit ${r.status}`);
      assert.match(r.stderr, /refused: locked by "harness-host"/, `${script} ${JSON.stringify(holder)}`);
      assert.equal(r.ran, "", `${script} ${JSON.stringify(holder)} must start nothing, ran: ${r.ran}`);
    }
  }
  console.log(`wrong holder: ${run(["run", "dev:treasury"], { HARNESS_HOLDER: "drive-mode" }).stderr.trim()}`);
});

test("H14 enforcement: with setup.lock held, a script is refused naming the setup lock", () => {
  const { home, run } = sandbox();
  take(home, "setup", "polar-setup");
  const r = run(["run", "dev:webT"], { HARNESS_HOLDER: "polar-setup" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /slot 1 refused: setup\.lock is held by "polar-setup"/);
  assert.equal(r.ran, "");
});

test("H14 enforcement: with the matching HARNESS_HOLDER, every script runs its command", () => {
  const { home, run } = sandbox();
  take(home, 1);
  const expect = {
    "dev:treasury": /^dotenv -e \.\.\/\.\.\/\.env\.dev\.treasury -- npm run dev$/m,
    "dev:webT": /^npm run dev -- --port 5173 --strictPort$/m,
    "dev:loopserver": /^docker start bitcorn-loopserver$/m, // the docker stub answers `inspect`, so the container exists
    "dev:loopd-A": /^loopd --network=regtest --loopdir=.*\/member-a\/loopd /m,
    "dev:loopserver-stop": /^docker stop bitcorn-loopserver$/m,
    "dev:kill": /^lsof /m,
    "dev:workerStub": /^node scripts\/worker-stub\.mjs --port 8790$/m,
  };
  for (const script of ACTING) {
    // dev:workerStub runs only with its switch on; every other script runs as it did without it.
    const r = run(["run", script], { HARNESS_HOLDER: "harness-host", ...(script === "dev:workerStub" && { HARNESS_WORKER_STUB: "1" }) });
    assert.equal(r.status, 0, `${script}: exit ${r.status}, stderr ${r.stderr}`);
    assert.notEqual(r.ran, "", `${script} ran nothing`);
    if (expect[script]) assert.match(r.ran, expect[script], script);
  }
});

// Catches: starting the Loop layer deletes the container, and its swap history with it.
test("dev:loopserver starts an existing container and creates only a missing one; it never removes one", () => {
  const { home, run } = sandbox();
  take(home, 1);
  const docker = (inspect, start = 0) => fs.writeFileSync(path.join(home, "bin", "docker"),
    `#!/bin/sh\necho "docker $*" >> "$STUB_LOG"\ncase $1 in container) exit ${inspect};; start) exit ${start};; esac\n`, { mode: 0o755 });
  const go = () => {
    const r = run(["run", "dev:loopserver"], { HARNESS_HOLDER: "harness-host" });
    return { ...r, verbs: r.ran.trim().split("\n").map((l) => l.split(" ")[1]) };
  };
  docker(0);
  const existing = go();
  assert.equal(existing.status, 0, existing.stderr);
  assert.deepEqual(existing.verbs, ["container", "start"]);
  docker(1);
  const missing = go();
  assert.equal(missing.status, 0, missing.stderr);
  assert.deepEqual(missing.verbs, ["container", "run"]);
  docker(0, 1); // a start that fails is reported, not replaced by a new container
  const failed = go();
  assert.notEqual(failed.status, 0);
  assert.deepEqual(failed.verbs, ["container", "start"]);
  assert.doesNotMatch(failed.stdout, /loopserver started/);
});

test("R2 end to end: the API process's environment carries API_LISTEN_HOST=127.0.0.1, slot 1 and slot 2", () => {
  const { home, run } = sandbox();
  fs.writeFileSync(path.join(home, ".polar", "networks", "networks.json"), JSON.stringify({ networks: [NET1, NET2] }));
  // dotenv's stub records the environment it was started with, not just its argv.
  fs.writeFileSync(path.join(home, "bin", "dotenv"),
    '#!/bin/sh\necho "dotenv API_LISTEN_HOST=${API_LISTEN_HOST-<unset>} $*" >> "$STUB_LOG"\nexit 0\n', { mode: 0o755 });
  for (const slot of [1, 2]) {
    take(home, slot);
    for (const r of ROLES) {
      const res = run(["run", r.api], { HARNESS_SLOT: String(slot), HARNESS_HOLDER: "harness-host" });
      assert.equal(res.status, 0, `${r.api} slot ${slot}: ${res.stderr}`);
      assert.match(res.ran, /^dotenv API_LISTEN_HOST=127\.0\.0\.1 -e /m, `${r.api} slot ${slot}: ${res.ran}`);
    }
  }
});

// ─── the Worker stub switch (workflow-app rulings, 2026-12-04) ────────────

test("Worker stub, off: no slot's API is given a Worker URL, dev:kill keeps its ports, and dev:workerStub is refused", () => {
  for (const slot of [1, 2]) {
    for (const i of ROLES.keys()) {
      assert.ok(!("COINBASE_WORKER_URL" in injectedEnv(slot, i, ctx(slot))), `slot ${slot} ${ROLES[i].role}`);
    }
    assert.ok(!killPorts(slot).includes(workerStubPort(slot)), `slot ${slot} kill list`);
    assert.throws(() => scriptCommand("dev:workerStub", slot, ctx(slot)), /runs only with HARNESS_WORKER_STUB=1/);
  }
});

test("Worker stub, on: every slot's API gets exactly the loopback stub URL and nothing else changes; dev:kill clears the stub", () => {
  for (const [slot, port] of [[1, 8790], [2, 8890]]) {
    for (const i of ROLES.keys()) {
      assert.deepEqual(injectedEnv(slot, i, stubCtx(slot)),
        { ...injectedEnv(slot, i, ctx(slot)), COINBASE_WORKER_URL: `http://127.0.0.1:${port}` }, `slot ${slot} ${ROLES[i].role}`);
      assert.match(scriptCommand(ROLES[i].api, slot, stubCtx(slot)),
        new RegExp(` COINBASE_WORKER_URL=http://127\\.0\\.0\\.1:${port} dotenv -e `), `slot ${slot} ${ROLES[i].api}`);
    }
    assert.deepEqual(killPorts(slot, true), [...killPorts(slot), port], `slot ${slot} kill list`);
    assert.equal(scriptCommand("dev:workerStub", slot, stubCtx(slot)), `node scripts/worker-stub.mjs --port ${port}`);
  }
});

test("Worker stub port: 8790 + 100(N-1), never reserved, never another slot's port, slots 1 to 40", () => {
  const taken = new Map();
  for (let slot = 1; slot <= 40; slot++) {
    const port = workerStubPort(slot);
    assert.equal(port, 8790 + 100 * (slot - 1));
    assert.ok(!RESERVED_PORTS.has(port), `slot ${slot}: ${port} reserved`);
    if (slot === 21) continue; // slotPorts(21) is refused for 13009 (pinned above)
    for (const p of killPorts(slot)) taken.set(p, slot);
  }
  for (let slot = 1; slot <= 40; slot++) {
    assert.ok(!taken.has(workerStubPort(slot)), `slot ${slot}'s stub port ${workerStubPort(slot)} is slot ${taken.get(workerStubPort(slot))}'s`);
  }
});

test("Worker stub switch values: unset or empty is off, 1 is on, anything else is refused", () => {
  assert.equal(parseWorkerStub(undefined), false);
  assert.equal(parseWorkerStub(""), false);
  assert.equal(parseWorkerStub("1"), true);
  for (const v of ["0", "true", "yes", " 1", "1 "]) {
    assert.throws(() => parseWorkerStub(v), /HARNESS_WORKER_STUB must be 1 or unset/, JSON.stringify(v));
  }
});

test("Worker stub end to end: with the switch on, the API process's environment carries the stub URL; off, the env file's value stands", () => {
  const { home, run } = sandbox();
  fs.writeFileSync(path.join(home, "bin", "dotenv"),
    '#!/bin/sh\necho "dotenv COINBASE_WORKER_URL=${COINBASE_WORKER_URL-<unset>} $*" >> "$STUB_LOG"\nexit 0\n', { mode: 0o755 });
  take(home, 1);
  for (const r of ROLES) {
    const on = run(["run", r.api], { HARNESS_HOLDER: "harness-host", HARNESS_WORKER_STUB: "1" });
    assert.equal(on.status, 0, `${r.api} on: ${on.stderr}`);
    assert.match(on.ran, /^dotenv COINBASE_WORKER_URL=http:\/\/127\.0\.0\.1:8790 -e /m, `${r.api} on: ${on.ran}`);
    const off = run(["run", r.api], { HARNESS_HOLDER: "harness-host" });
    assert.equal(off.status, 0, `${r.api} off: ${off.stderr}`);
    assert.match(off.ran, /^dotenv COINBASE_WORKER_URL=<unset> -e /m, `${r.api} off: ${off.ran}`);
  }
  const bad = run(["run", "dev:treasury"], { HARNESS_HOLDER: "harness-host", HARNESS_WORKER_STUB: "true" });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /HARNESS_WORKER_STUB must be 1 or unset/);
  assert.equal(bad.ran, "", "a refused switch value starts nothing");
});

test("H14 read-only needs no lock: command, lock status and dev:kill --print", () => {
  const { run } = sandbox();
  const printed = run(["command", "dev:loopd-T"]);
  assert.equal(printed.status, 0, printed.stderr);
  assert.match(printed.stdout, /--rpclisten=localhost:11010/);
  const status = run(["lock", "status"]);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(status.stdout, "no locks held\n");
  const print = run(["run", "dev:kill", "--print"]);
  assert.equal(print.status, 0, print.stderr);
  assert.doesNotMatch(print.stderr, /refused/);
});

test("H14 cli: lock acquire, status and release through the entry point; a refusal exits 2", () => {
  const { home, run } = sandbox();
  const go = ["--go", "Ethan, orchestrator chat 2026-11-10"];
  const first = run(["lock", "acquire", "--slot", "1", "--holder", "harness-host", ...go]);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^acquired slot 1 for harness-host: /);
  // The held slot is refused at once, before heavy (F6), in the slot's own words.
  const second = run(["lock", "acquire", "--slot", "1", "--holder", "drive-mode", ...go, "--wait", "1"]);
  assert.equal(second.status, 2);
  assert.match(second.stderr, /harness-slot lock: slot 1 is already locked by "harness-host"/);
  assert.doesNotMatch(second.stderr, /heavy is already locked/);
  // The lock order: a free slot's acquire waits on the heavy the first took with its slot, never reaching the slot.
  const other = run(["lock", "acquire", "--slot", "2", "--holder", "drive-mode", ...go, "--wait", "1"]);
  assert.equal(other.status, 2);
  assert.match(other.stderr, /harness-slot lock: heavy is already locked by "slot-1\/harness-host"/);
  assert.doesNotMatch(other.stderr, /slot 2 is already locked/);
  assert.equal(run(["lock", "acquire", "--slot", "1", "--setup", "--holder", "x", ...go]).status, 2, "--slot and --setup together");
  assert.equal(run(["lock", "acquire", "--slot", "0", "--holder", "x", ...go]).status, 2, "slot 0");
  assert.equal(run(["lock", "acquire", "--setup", "--holder", "x", ...go, "--wait", "1"]).status, 2, "--wait with --setup");
  const release = run(["lock", "release", "--slot", "1", "--holder", "harness-host"]);
  assert.equal(release.status, 0, release.stderr);
  assert.match(release.stdout, /^harness lock released: slot 1, holder harness-host, held .*\nharness lock released: heavy, holder slot-1\/harness-host, /);
  assert.deepEqual(history(home).map((l) => l.match(/ (acquire|release) lock="([^"]+)"/).slice(1).join(" ")),
    ["acquire heavy", "acquire slot 1", "release slot 1", "release heavy"], "heavy first, then the slot; released in reverse");
});

// Catches an arc whose slot lost its heavy waiting on heavy for another slot, while holding the first.
test("lock order: the holder of a slot whose heavy is gone is refused another slot, before any heavy; another holder is not", () => {
  const { home, run } = sandbox();
  acquireLock({ home, target: 1, holder: "drive-mode", go: "x", heavy: { job: "ended" } });
  const acquire = (holder) => run(["lock", "acquire", "--slot", "2", "--holder", holder, "--go", "x", "--wait", "1"]);
  const refused = acquire("drive-mode");
  assert.equal(refused.status, 2, refused.stdout);
  assert.match(refused.stderr, /slot 2 refused: "drive-mode" holds slot 1 .*breaks the lock order/);
  assert.ok(!history(home).some((l) => l.includes('lock="heavy"')), "no heavy was taken");
  const allowed = acquire("harness-host");
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(run(["lock", "release", "--slot", "2", "--holder", "harness-host"]).status, 0);
});

// ─── dev-safety R3–R5: the lock's corrections ─────────────────────────────
//
// Vault: decisions/2026-11-13-dev-safety-rulings-r1-to-r5-keypair-log-by-network-api-listen-host-harness-lock.md.

const GARBAGE = "{ this is not json\n";
const UNREADABLE_HOLDER = "(unreadable lock file)"; // the holder string readLock gives an unparseable file
const lockNames = (home) => fs.readdirSync(lockDir(home)).sort();

test("R3 enforcement: an unreadable lock is refused even when HARNESS_HOLDER is the unreadable holder string", () => {
  const home = tmpHome();
  fs.mkdirSync(lockDir(home), { recursive: true });
  fs.writeFileSync(lockPath(home, "slot-1.lock"), GARBAGE);
  const refusal = lockRefusal(1, UNREADABLE_HOLDER, home);
  console.log(`lockRefusal: ${refusal}`);
  assert.notEqual(refusal, null, "an unreadable lock must never be matched by a holder string");
  assert.match(refusal, /unreadable/);
  assert.match(refusal, new RegExp(lockPath(home, "slot-1.lock").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "names the path");
  assert.match(refusal, /--force --reason/, "names the way out");
  // and through `run`, in the sandbox: refused, nothing started
  const s = sandbox();
  fs.mkdirSync(lockDir(s.home), { recursive: true });
  fs.writeFileSync(lockPath(s.home, "slot-1.lock"), GARBAGE);
  for (const script of ACTING) {
    const r = s.run(["run", script], { HARNESS_HOLDER: UNREADABLE_HOLDER });
    assert.equal(r.status, 2, `${script}: exit ${r.status}, stderr ${r.stderr}`);
    assert.match(r.stderr, /refused: .*unreadable/, script);
    assert.equal(r.ran, "", `${script} must start nothing, ran: ${r.ran}`);
  }
});

test("R3 release: plain release refuses an unreadable lock, even as the unreadable holder string; the file is left", () => {
  const home = tmpHome();
  fs.mkdirSync(lockDir(home), { recursive: true });
  fs.writeFileSync(lockPath(home, "slot-1.lock"), GARBAGE);
  assert.throws(() => releaseLock({ home, target: 1, holder: UNREADABLE_HOLDER, now: at(1) }), (error) => {
    console.log(`releaseLock: ${error.message}`);
    return /unreadable/.test(error.message) && /--force --reason/.test(error.message);
  });
  assert.equal(fs.readFileSync(lockPath(home, "slot-1.lock"), "utf8"), GARBAGE, "the unreadable lock must be left as it was");
  assert.deepEqual(lockNames(home), ["slot-1.lock"], "no history line, no tombstone");
  // the way out still works
  console.log(forceReleaseLock({ home, target: 1, reason: "garbage lock file", now: at(2) }));
  assert.ok(!fs.existsSync(lockPath(home, "slot-1.lock")));
});

test("R3 acquire: the lock file is never written in place; it is linked from a complete temp file, which is removed", () => {
  const home = tmpHome();
  const realWrite = fs.writeFileSync;
  const writes = [];
  fs.writeFileSync = (file, ...rest) => { writes.push(String(file)); return realWrite(file, ...rest); };
  try {
    take(home, 1);
  } finally {
    fs.writeFileSync = realWrite;
  }
  console.log(`files written during acquire: ${writes.map((w) => path.basename(w)).join(", ")}`);
  assert.ok(!writes.includes(lockPath(home, "slot-1.lock")), "the lock path must never be opened for writing");
  assert.ok(writes.some((w) => path.dirname(w) === lockDir(home)), "the temp file is written in locks/");
  assert.deepEqual(lockNames(home), ["history.log", "slot-1.lock"], "no temp file left behind");
  assert.equal(readLock(home, 1).holder, "harness-host");
  // a refused acquire cleans up its temp file too
  assert.throws(() => take(home, 1, "drive-mode", at(1)), /is already locked by "harness-host"/);
  assert.deepEqual(lockNames(home), ["history.log", "slot-1.lock"], "a refused acquire leaves no temp file");
});

// workflow-app's browser harness (bitcorn-workflow tests/browser-slot.py:113 @ origin/main 2b2c61e) waits while
// `lock acquire --slot 1` exits 2 with a message matching this, and fails on anything else:
const WORKFLOW_WAIT = /is already locked by |refused: setup\.lock is held by /;
// its _cli(): stdout, else stderr, stripped, with the first "harness-slot lock: " removed
const workflowMessage = (r) => (r.stdout.trim() || r.stderr.trim()).replace("harness-slot lock: ", "");

test("workflow-app compatibility: every wait case exits 2 with a message browser-slot.py:113 waits on", () => {
  const go = ["--go", "browser harness"];
  const acquire = (s) => s.run(["lock", "acquire", "--slot", "1", "--holder", "workflow-app", ...go]);
  const cases = {
    "slot 1 held by another arc": (s) => take(s.home, 1, "drive-mode"),
    "slot 1's lock file unreadable": (s) => {
      fs.mkdirSync(lockDir(s.home), { recursive: true });
      fs.writeFileSync(lockPath(s.home, "slot-1.lock"), GARBAGE);
    },
    "slot 1's lock file empty": (s) => {
      fs.mkdirSync(lockDir(s.home), { recursive: true });
      fs.writeFileSync(lockPath(s.home, "slot-1.lock"), "");
    },
    "setup.lock held": (s) => take(s.home, "setup", "polar-setup"),
    "setup.lock unreadable": (s) => {
      fs.mkdirSync(lockDir(s.home), { recursive: true });
      fs.writeFileSync(lockPath(s.home, "setup.lock"), GARBAGE);
    },
  };
  for (const [name, arrange] of Object.entries(cases)) {
    const s = sandbox();
    arrange(s);
    const r = acquire(s);
    const msg = workflowMessage(r);
    console.log(`${name}: exit ${r.status}: ${msg}`);
    assert.equal(r.status, 2, name);
    assert.match(msg, WORKFLOW_WAIT, name);
  }
  // the back-out case (setup.lock appears between the create and the second check) cannot be staged through
  // the CLI; its message is checked on the function, and main() turns every lock error into exit 2
  const home = tmpHome();
  const race = { afterCreate: () => realWriteSetup(home) };
  assert.throws(() => acquireLock({ home, target: 1, holder: "workflow-app", go: "browser harness", now: T0, host: "test-host", race }),
    (error) => { console.log(`back-out: ${error.message}`); return WORKFLOW_WAIT.test(error.message); });
  assert.deepEqual(lockNames(home), ["setup.lock"], "the backed-out lock is gone, and no temp file or tombstone is left");
});

// setup.lock written directly: the "impossible" both-held state a race produces
function realWriteSetup(home) {
  realWriteSetupAs(home, "polar-setup");
}
function realWriteSetupAs(home, holder) {
  fs.writeFileSync(lockPath(home, "setup.lock"), JSON.stringify({ holder, go: "x", acquired_at: utc(T0), host: "test-host", slot: "setup" }));
}
const utc = (d) => d.toISOString().replace(/\.\d{3}Z$/, "Z");
const otherArcLock = (home, minutes) =>
  fs.writeFileSync(lockPath(home, "slot-1.lock"), `${JSON.stringify({ holder: "other-arc", go: "x", acquired_at: utc(at(minutes)), host: "test-host", slot: 1 }, null, 2)}\n`);

// R4. The seam is the `race` parameter: callbacks the lock functions run at fixed points, so a test can put
// another process's lock operations between this one's check and its remove.

test("R4 release: a force-release plus a re-acquire by other-arc between the check and the remove leaves other-arc's lock", () => {
  const home = tmpHome();
  take(home, 1, "harness-host");
  let raced = false;
  const race = {
    beforeRemove: () => {
      raced = true;
      forceReleaseLock({ home, target: 1, reason: "the session ended", now: at(1) });
      take(home, 1, "other-arc", at(1));
    },
  };
  let outcome = "released";
  try {
    releaseLock({ home, target: 1, holder: "harness-host", now: at(2), race });
  } catch (error) {
    outcome = `refused: ${error.message}`;
  }
  console.log(`release by harness-host after the race: ${outcome}; slot 1 now ${JSON.stringify(readLock(home, 1)?.holder ?? null)}`);
  assert.ok(raced, "the seam must have run, or this proves nothing");
  assert.equal(readLock(home, 1)?.holder, "other-arc", "other-arc's lock must survive");
  assert.match(outcome, /^refused: slot 1 is held by "other-arc", not "harness-host"/);
  assert.deepEqual(lockNames(home), ["history.log", "slot-1.lock"], "no tombstone left behind");
  assert.ok(!history(home).some((l) => / release lock="slot 1" holder="harness-host"/.test(l)), "no release line for a release that did not happen");
});

test("R4 force release: a lock that changed between the check and the remove is put back, and the force is refused", () => {
  const home = tmpHome();
  take(home, 1, "harness-host");
  let raced = false;
  const race = {
    beforeRemove: () => {
      raced = true;
      releaseLock({ home, target: 1, holder: "harness-host", now: at(1) });
      take(home, 1, "other-arc", at(1));
    },
  };
  assert.throws(() => forceReleaseLock({ home, target: 1, reason: "looked stale", now: at(2), race }),
    (error) => { console.log(`force release after the race: ${error.message}`); return /changed between/.test(error.message); });
  assert.ok(raced);
  assert.equal(readLock(home, 1)?.holder, "other-arc", "other-arc's lock must survive");
  assert.deepEqual(lockNames(home), ["history.log", "slot-1.lock"]);
});

test("R4 acquire's back-out: a lock re-taken by other-arc before the back-out is left in place", () => {
  const home = tmpHome();
  let raced = false;
  const race = {
    afterCreate: () => realWriteSetup(home),
    beforeRemove: () => {
      raced = true;
      forceReleaseLock({ home, target: 1, reason: "the session ended", now: at(1) });
      otherArcLock(home, 1); // written directly: setup.lock would refuse other-arc's acquire, but its own race could precede it
    },
  };
  assert.throws(() => acquireLock({ home, target: 1, holder: "harness-host", go: "x", now: T0, host: "test-host", race }),
    (error) => { console.log(`acquire after the race: ${error.message}`); return WORKFLOW_WAIT.test(error.message); });
  assert.ok(raced);
  assert.equal(readLock(home, 1)?.holder, "other-arc", "other-arc's lock must survive the back-out");
});

test("R4 two releasers: the second finds no lock and says so, removing nothing", () => {
  const home = tmpHome();
  take(home, 1, "harness-host");
  const race = { beforeRemove: () => forceReleaseLock({ home, target: 1, reason: "a concurrent force", now: at(1) }) };
  assert.throws(() => releaseLock({ home, target: 1, holder: "harness-host", now: at(2), race }), /slot 1: no lock to release/);
  assert.deepEqual(lockNames(home), ["history.log"]);
});

test("R4 residual: if a third lock lands while the removed one is out, the put-back fails loudly and keeps the removed lock", () => {
  const home = tmpHome();
  take(home, 1, "harness-host");
  const race = {
    beforeRemove: () => {
      forceReleaseLock({ home, target: 1, reason: "the session ended", now: at(1) });
      take(home, 1, "other-arc", at(1));
    },
    afterRename: () => take(home, 1, "third-arc", at(2)),
  };
  assert.throws(() => releaseLock({ home, target: 1, holder: "harness-host", now: at(3), race }), (error) => {
    console.log(`residual: ${error.message}`);
    return /could not be put back/.test(error.message) && /is held by "other-arc"/.test(error.message);
  });
  assert.equal(readLock(home, 1)?.holder, "third-arc");
  const kept = lockNames(home).filter((n) => n.startsWith("slot-1.lock.release."));
  assert.equal(kept.length, 1, "the removed lock is kept as its tombstone");
  assert.equal(JSON.parse(fs.readFileSync(lockPath(home, kept[0]), "utf8")).holder, "other-arc");
});

// R5: lock status flags SUSPECT, and frees nothing.

const statusAt = (home, opts) => lockStatus(home, { now: at(10), host: "test-host", listening: () => true, ...opts });

test("R5: an aged, other-host, no-listener lock is flagged SUSPECT, on all three counts, and is still there after status", () => {
  const home = tmpHome();
  take(home, 1, "drive-mode"); // on "test-host", at T0
  const before = fs.readFileSync(lockPath(home, "slot-1.lock"), "utf8");
  const asked = [];
  const status = lockStatus(home, { now: at(25 * 60), host: "this-host", listening: (ports) => { asked.push(ports); return false; } });
  console.log(status);
  assert.match(status, /^slot 1: held by drive-mode since 2026-11-10T20:00:00Z on test-host; go "Ethan, orchestrator chat 2026-11-10" — SUSPECT: /);
  assert.match(status, /held 25h00m, over 24h/);
  assert.match(status, /host "test-host" is not this host \("this-host"\)/);
  assert.match(status, /no listener on slot 1's ports/);
  assert.match(status, /lock release --slot 1 --force --reason/, "names the way to free it");
  assert.deepEqual(asked, [killPorts(1)], "the slot's ports are the ones dev:kill uses");
  assert.equal(fs.readFileSync(lockPath(home, "slot-1.lock"), "utf8"), before, "status must free nothing");
  assert.equal(history(home).length, 1, "status writes nothing");
});

test("R5: each reason alone flags it; none flags nothing (anti-vacuity)", () => {
  const home = tmpHome();
  take(home, 1);
  assert.doesNotMatch(statusAt(home, {}), /SUSPECT/, "fresh, same host, listener: not suspect");
  assert.doesNotMatch(statusAt(home, { now: at(24 * 60) }), /SUSPECT/, "exactly 24h is not over 24h");
  assert.match(statusAt(home, { now: at(24 * 60 + 1) }), /SUSPECT: held 24h01m, over 24h — /);
  assert.match(statusAt(home, { host: "other" }), /SUSPECT: host "test-host" is not this host \("other"\) — /);
  assert.match(statusAt(home, { listening: () => false }), /SUSPECT: no listener on slot 1's ports — /);
  const unknown = statusAt(home, { listening: () => null });
  assert.doesNotMatch(unknown, /SUSPECT/, "a listener check that could not run is not a reason");
  assert.match(unknown, /listener check could not run/, "but it is said");
});

test("R5: setup.lock is checked for age and host only (it has no ports)", () => {
  const home = tmpHome();
  take(home, "setup", "polar-setup");
  let asked = false;
  const status = lockStatus(home, { now: at(30 * 60), host: "this-host", listening: () => { asked = true; return false; } });
  console.log(status);
  assert.match(status, /^setup: held by polar-setup .* — SUSPECT: held 30h00m, over 24h; host "test-host" is not this host \("this-host"\) — /);
  assert.ok(!asked, "no listener check for setup");
  assert.ok(fs.existsSync(lockPath(home, "setup.lock")));
});

test("R5: the default listener check sees a real listener, and a closed port as none", async () => {
  const { portsListening } = slotModule;
  assert.equal(typeof portsListening, "function", "harness-slot.mjs exports portsListening");
  const server = (await import("node:net")).createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const open = portsListening([port]);
  await new Promise((resolve) => server.close(resolve));
  const closed = portsListening([port]);
  console.log(`port ${port}: listening ${open}, after close ${closed}`);
  assert.equal(open, true);
  assert.equal(closed, false);
});

// ─── H15: dev:kill selects listening sockets only ─────────────────────────
//
// A fake lsof over a socket table, with lsof's selection rules as the window's
// run of the real lsof showed them: -i:<ports> matches a socket whose LOCAL or
// REMOTE port is listed; -sTCP:<state> keeps only sockets in that state. Two
// real, idle child processes stand in for a listener on 3101 and for a process
// (a browser, say) holding a connection to another host's 3101. A real dev:kill
// runs against them in the sandbox, so its kill -9 can reach only these two.

const FAKE_LSOF = `#!${process.execPath}
const fs = require("node:fs");
const table = JSON.parse(fs.readFileSync(process.env.FAKE_LSOF_TABLE, "utf8"));
fs.appendFileSync(process.env.STUB_LOG, "lsof " + process.argv.slice(2).join(" ") + "\\n");
let ports = null, state = null;
for (const arg of process.argv.slice(2)) {
  let m;
  if (arg === "-t" || arg === "-n" || arg === "-P" || arg === "-nP") continue;
  else if ((m = arg.match(/^-t?i(?:TCP)?:([0-9,]+)$/))) ports = m[1].split(",").map(Number);
  else if ((m = arg.match(/^-sTCP:([A-Z_]+)$/))) state = m[1];
  else { console.error("fake lsof: unsupported argument " + arg); process.exit(2); }
}
const pids = [...new Set(table
  .filter((s) => ports && (ports.includes(s.local) || ports.includes(s.remote)))
  .filter((s) => state === null || s.state === state)
  .map((s) => s.pid))];
if (pids.length) console.log(pids.join("\\n"));
process.exit(pids.length ? 0 : 1);
`;

async function killScene() {
  const { home, run } = sandbox();
  fs.writeFileSync(path.join(home, "bin", "lsof"), FAKE_LSOF, { mode: 0o755 });
  const idle = () => spawn(process.execPath, ["-e", "setInterval(() => {}, 1e9)"], { stdio: "ignore" });
  const listener = idle();
  const holder = idle();
  const table = path.join(home, "sockets.json");
  fs.writeFileSync(table, JSON.stringify([
    { pid: listener.pid, state: "LISTEN", local: 3101, remote: null },
    { pid: holder.pid, state: "ESTABLISHED", local: 51234, remote: 3101 },
  ]));
  const exited = (child, ms) => Promise.race([
    once(child, "exit").then(([code, signal]) => signal ?? `code ${code}`),
    new Promise((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
  const cleanup = () => { for (const c of [listener, holder]) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL"); };
  return { home, run, listener, holder, env: { FAKE_LSOF_TABLE: table }, exited, cleanup };
}

test("H15 --print: lists the listener on a slot port and not a process holding a connection to that port", async () => {
  const s = await killScene();
  try {
    const r = s.run(["run", "dev:kill", "--print"], s.env);
    console.log(`listener pid ${s.listener.pid}, connection-holder pid ${s.holder.pid}; --print printed: ${JSON.stringify(r.stdout)}`);
    assert.equal(r.status, 0, r.stderr);
    const listed = r.stdout.trim().split("\n").map(Number);
    assert.ok(listed.includes(s.listener.pid), "the listener must be listed");
    assert.ok(!listed.includes(s.holder.pid), "the non-listening connection holder must not be listed");
  } finally {
    s.cleanup();
  }
});

test("H15 real dev:kill: stops the listener, and the non-listening process holding a connection to the port survives", async () => {
  const s = await killScene();
  try {
    take(s.home, 1);
    console.log(`before: listener ${s.listener.pid} running, connection-holder ${s.holder.pid} running`);
    const r = s.run(["run", "dev:kill"], { ...s.env, HARNESS_HOLDER: "harness-host" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /dev ports cleared/);
    const listenerEnd = await s.exited(s.listener, 5_000);
    const holderEnd = await s.exited(s.holder, 1_000);
    console.log(`after:  listener ${s.listener.pid} ${listenerEnd ? `ended (${listenerEnd})` : "still running"}, ` +
      `connection-holder ${s.holder.pid} ${holderEnd ? `ended (${holderEnd})` : "still running"}`);
    assert.equal(listenerEnd, "SIGKILL", "the listener must be killed");
    assert.equal(holderEnd, null, "the non-listening connection holder must survive");
  } finally {
    s.cleanup();
  }
});
