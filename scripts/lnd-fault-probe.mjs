// Records what a real LND answers to each fault app/api/src/lightning/lndHealth.ts names, and what
// the app makes of it. Polar regtest only: it reaches nodes by their polar-n<N>-* container names.
// How to run it, and what it touches: scripts/README.md.

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: {
    network: { type: "string" },
    node: { type: "string", default: "Farmer1" },
    other: { type: "string", default: "Merchant1" },
    interrupt: { type: "boolean", default: false },
  },
});
if (!/^\d+$/.test(args.network ?? "")) {
  console.error("usage: tsx scripts/lnd-fault-probe.mjs --network <N> [--node Farmer1] [--other Merchant1] [--interrupt]");
  process.exit(2);
}

const container = `polar-n${args.network}-${args.node}`;
const docker = (...a) => execFileSync("docker", a, { encoding: "utf8" }).trim();
const lncli = (...a) => docker("exec", "-u", "lnd", container, "lncli", "--network", "regtest", ...a);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const MACAROON = path.join("data", "chain", "bitcoin", "regtest", "admin.macaroon");
const nodeFile = (node, file) =>
  fs.readFileSync(path.join(os.homedir(), ".polar", "networks", args.network, "volumes", "lnd", node, file));

async function unusedPort() {
  const server = net.createServer().listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

/** The app reads its credentials from here: copies, never the node's own folder. */
const lndDir = fs.mkdtempSync(path.join(os.tmpdir(), "lnd-fault-probe-"));
let paused = false;
process.on("exit", () => {
  fs.rmSync(lndDir, { recursive: true, force: true });
  if (paused) docker("unpause", container);
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => process.exit(2));

async function main() {
  // Docker says 0.0.0.0 for a port open on every address; the node's certificate covers 127.0.0.1, not that.
  const socket = docker("port", container, "10009/tcp").split("\n")[0].replace(/^0\.0\.0\.0:/, "127.0.0.1:");
  // Before the app's modules load: they read these once.
  Object.assign(process.env, { LND_DIR: lndDir, LND_GRPC_HOST: socket, BITCOIN_NETWORK: "regtest" });
  const api = (file) => import(new URL(`../app/api/src/${file}`, import.meta.url).href);
  const { ENV } = await api("config/env.ts");
  const { invalidateLndClient } = await api("lightning/lnd.ts");
  const { runTimeoutBoundLndProbe } = await api("lightning/lndProbeRoute.ts");
  const { lndFaultAlerts, LND_FAULT_ALERT } = await api("api/lndFaultAlerts.ts");
  console.error = () => {}; // lnd.ts prints every error it passes on; the report below has them.

  const cert = nodeFile(args.node, "tls.cert");
  const admin = nodeFile(args.node, MACAROON);
  const bake = (...a) => Buffer.from(lncli("bakemacaroon", ...a), "hex");
  const underScoped = bake("info:read", "onchain:read");
  const expired = bake("--timeout", "1", "info:read", "onchain:read", "offchain:read");
  const changed = Buffer.from(admin);
  changed[changed.length - 1] ^= 0xff;

  async function probe({ macaroon = admin, tlsCert = cert, to = socket, files = true } = {}) {
    fs.rmSync(path.join(lndDir, "data"), { recursive: true, force: true });
    fs.rmSync(path.join(lndDir, "tls.cert"), { force: true });
    if (files) {
      fs.mkdirSync(path.dirname(path.join(lndDir, MACAROON)), { recursive: true });
      fs.writeFileSync(path.join(lndDir, MACAROON), macaroon, { mode: 0o600 });
      fs.writeFileSync(path.join(lndDir, "tls.cert"), tlsCert);
    }
    ENV.lndGrpcHost = to;
    invalidateLndClient(); // the app keeps one client; each case needs its own
    return runTimeoutBoundLndProbe(Date.now());
  }

  let wrong = 0;
  function show(name, report, want) {
    console.log(`\n== ${name}`);
    for (const { scope, kind, code, detail } of report.scopes) {
      const expected = want[scope] ?? want.all;
      if (kind !== expected) wrong += 1;
      console.log(`${scope}: ${kind}${kind === expected ? "" : `  *** expected ${expected} ***`}  gRPC ${code}  ${detail}`);
    }
    const alert = lndFaultAlerts(report, Date.now(), { minOnchainReserveSats: 0 }).find((a) => a.type === LND_FAULT_ALERT);
    console.log(`treasury alert: ${alert ? `${alert.severity}: ${alert.message}` : "none"}`);
  }

  console.log(`${container}: LND ${JSON.parse(lncli("getinfo")).version}`);
  await sleep(2000); // the expired macaroon was good for one second

  show("the node's own credentials", await probe(), { all: "ok" });
  show("no files", await probe({ files: false }), { all: "files_absent" });
  show("macaroon without offchain:read", await probe({ macaroon: underScoped }), { all: "ok", "offchain:read": "permission" });
  show("another node's macaroon", await probe({ macaroon: nodeFile(args.other, MACAROON) }), { all: "auth" });
  show("macaroon with its last byte changed", await probe({ macaroon: changed }), { all: "auth" });
  show("not a macaroon", await probe({ macaroon: Buffer.from("this is definitely not a macaroon") }), { all: "auth" });
  show("expired macaroon", await probe({ macaroon: expired }), { all: "auth" });
  show("another node's tls.cert", await probe({ tlsCert: nodeFile(args.other, "tls.cert") }), { all: "connectivity" });
  show("nothing listening", await probe({ to: `127.0.0.1:${await unusedPort()}` }), { all: "connectivity" });

  if (args.interrupt) {
    docker("pause", container);
    paused = true; // from here the exit handler unpauses it, however this ends
    show("LND paused", await probe(), { all: "unresponsive" });
    docker("unpause", container);
    paused = false;
    show("LND running again", await probe(), { all: "ok" });

    // Every different answer between the stop and the first full reading.
    const restart = spawn("docker", ["restart", "-t", "60", container], { stdio: "ignore" });
    const restarted = new Promise((done) => restart.once("exit", done));
    let done = false;
    restarted.then(() => { done = true; });
    const started = Date.now();
    const seen = new Set();
    for (;;) {
      const report = await probe();
      const healthy = report.scopes.every((s) => s.kind === "ok");
      const key = JSON.stringify(report.scopes);
      if (!healthy && !seen.has(key)) {
        seen.add(key);
        show(`LND restarting, after ${Date.now() - started} ms`, report, Object.fromEntries(
          report.scopes.map((s) => [s.scope, s.kind === "ok" ? "ok" : "connectivity"])));
      }
      if (done && healthy) break;
      if (Date.now() - started > 180_000) throw new Error(`${container} did not come back within 3 minutes`);
      await sleep(20);
    }
    if (restart.exitCode !== 0) throw new Error(`docker restart ended with ${restart.exitCode}`);
    show("LND restarted", await probe(), { all: "ok" });
  }

  console.log(`\n${wrong === 0 ? "every fault named as expected" : `${wrong} named differently than expected`}`);
  return wrong === 0 ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err) => { console.log(`COULD NOT RUN: ${err.message}`); process.exit(2); },
);
