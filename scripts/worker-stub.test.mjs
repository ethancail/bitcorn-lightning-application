// guards: trust, protocol
// worker-stub.test.mjs — node:test suite for scripts/worker-stub.mjs, the dev
// harness's loopback stand-in for the Worker's four read routes.
//
// Run:  node --test scripts/worker-stub.test.mjs   (Node built-ins only; CI runs it in the API job)
//
// Each test guards one property the stub must keep, and was shown red against
// its mutant before this file was committed (see the commit message):
//   T1 never proxies                    (trust)     mutant: unknown paths fetched from an env upstream
//   T2 never binds beyond loopback      (trust)     mutant: LISTEN_HOST = "0.0.0.0"
//   T3 unreachable from a member build  (trust)     mutant: compose's COINBASE_WORKER_URL set to the stub
//   T4 writes fail closed               (protocol)  mutant: POST / answered with a sessionToken
//   T5 never logs a header              (trust)     mutant: the request log line carries req.headers
// T1, T2, T4 and T5 run the stub as its own process, as `npm run dev:workerStub` does.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STUB = path.join(ROOT, "scripts", "worker-stub.mjs");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const READS = ["/prices", "/prices/corn-history", "/daybreak/edition", "/treasury-info"];

// Every Worker route the stub must NOT serve: the writes and signers, the
// secret-gated editor read, the rail's reads (ruling 4), the valuation routes,
// and the reads under a method other than GET.
const REFUSED = [
  ["POST", "/"],
  ["GET", "/daybreak/editor"],
  ["POST", "/daybreak/editor/save"],
  ["POST", "/daybreak/editor/publish"],
  ["POST", "/daybreak/draft"],
  ["POST", "/valuation/manual"],
  ["POST", "/valuation/refresh"],
  ["GET", "/valuation/current"],
  ["GET", "/base/contract-info"],
  ["GET", "/base/balance?address=0x0000000000000000000000000000000000000000&token=USDC"],
  ["POST", "/base/contract-state"],
  ["POST", "/base/events"],
  ["GET", "/fees"],
  ["GET", "/recommended-peers"],
  ...READS.map((p) => ["POST", p]),
];

// Starts the stub as its own process on an ephemeral port and waits for its
// listening line. Resolves { port, address, output(), stop() }; rejects if the
// process exits first.
function startStub(args = ["--port", "0"], env = {}) {
  const child = spawn(process.execPath, [STUB, ...args], {
    cwd: ROOT, env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited;
  };
  const listening = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`stub did not listen within 10 s; output: ${out}`)), 10_000);
    child.stdout.on("data", () => {
      const m = /listening on (\S+):(\d+)/.exec(out);
      if (m) { clearTimeout(timer); resolve({ address: m[1], port: Number(m[2]) }); }
    });
    exited.then(({ code, signal }) => { clearTimeout(timer); reject(Object.assign(new Error(`stub exited ${code ?? signal} before listening; output: ${out}`), { code })); });
  });
  return { listening, exited, stop, output: () => out };
}

function hit(port, method, target, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: target, headers }, (res) => {
      let body = "";
      res.on("data", (d) => { body += d; });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    if (method === "POST") req.end("{}"); else req.end();
  });
}

// A request in absolute form ("GET http://host/path"), the shape a client sends to a proxy.
function absoluteForm(port, url) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1", () => s.write(`GET ${url} HTTP/1.1\r\nHost: stub\r\nConnection: close\r\n\r\n`));
    let raw = "";
    s.on("data", (d) => { raw += d; });
    s.on("end", () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(raw)?.[1])));
    s.on("error", reject);
  });
}

const settle = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── T1 ───────────────────────────────────────────────────────────────────

test("T1 never proxies: every request is answered locally, and an upstream named everywhere it could be read sees no connection", async () => {
  // The source can reach nothing: its only imports are these four built-ins,
  // and it calls no client API.
  const src = read("scripts/worker-stub.mjs");
  const imports = [...src.matchAll(/^import\s[^;]*?from\s+"([^"]+)";/gms)].map((m) => m[1]).sort();
  assert.deepEqual(imports, ["node:fs", "node:http", "node:path", "node:url"], "imports");
  for (const call of [/\bfetch\s*\(/, /\bhttp\.(request|get)\s*\(/, /\bconnect\s*\(/, /\bprocess\.env\b/]) {
    assert.doesNotMatch(src, call, `the stub source must not contain ${call}`);
  }

  // And at run time: a sentinel listener stands in for any upstream, and every
  // variable a proxy could read names it.
  let connections = 0;
  const sentinel = net.createServer((s) => { connections++; s.destroy(); });
  await new Promise((r) => sentinel.listen(0, "127.0.0.1", r));
  const upstream = `http://127.0.0.1:${sentinel.address().port}`;
  const env = Object.fromEntries(
    ["COINBASE_WORKER_URL", "WORKER_URL", "UPSTREAM_URL", "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY"]
      .map((k) => [k, upstream]),
  );
  const stub = startStub(["--port", "0"], env);
  try {
    const { port } = await stub.listening;
    for (const p of READS) {
      const r = await hit(port, "GET", p);
      assert.equal(r.status, 200, `GET ${p}`);
      JSON.parse(r.body);
    }
    for (const [method, p] of [...REFUSED, ["GET", "/no-such-route"], ["GET", "/prices/../treasury-info/x"]]) {
      assert.equal((await hit(port, method, p)).status, 404, `${method} ${p}`);
    }
    assert.equal(await absoluteForm(port, `${upstream}/prices`), 404, "absolute-form request");
    await settle(200);
    assert.equal(connections, 0, `the upstream sentinel saw ${connections} connection(s); output: ${stub.output()}`);
  } finally {
    await stub.stop();
    sentinel.close();
  }
});

// ─── T2 ───────────────────────────────────────────────────────────────────

test("T2 never binds beyond loopback: it listens on 127.0.0.1, refuses a host argument, and this machine's own address is refused", async () => {
  const external = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === "IPv4" && !a.internal);
  assert.ok(external, "could not run: this machine has no non-loopback IPv4 address to try (a could-not-run is a failure, not a pass)");

  const stub = startStub();
  try {
    const { address, port } = await stub.listening;
    assert.equal(address, "127.0.0.1", "the listening address");
    const reached = await new Promise((resolve) => {
      const s = net.connect(port, external.address, () => { s.destroy(); resolve("connected"); });
      s.on("error", (e) => resolve(e.code));
    });
    assert.equal(reached, "ECONNREFUSED", `a connection to ${external.address}:${port} (this machine, not loopback)`);
  } finally {
    await stub.stop();
  }

  for (const args of [["--port", "0", "--host", "0.0.0.0"], ["--host", "0.0.0.0", "--port", "0"], ["--port", "0", "--host", "::"]]) {
    const refused = startStub(args);
    await assert.rejects(refused.listening, (e) => e.code === 2, `args ${args.join(" ")}`);
    assert.match(refused.output(), /usage: worker-stub\.mjs --port/, `args ${args.join(" ")}`);
  }
});

// ─── T3 ───────────────────────────────────────────────────────────────────

const PROD_WORKER_URL = "https://bitcorn-onramp.ethancail.workers.dev";

test("T3 unreachable from a member build: outside the API image's build context, absent from both composes and from the API's source", () => {
  // The API image is built from ./app/api alone, so nothing under scripts/ can be in it.
  const publish = read(".github/workflows/docker-publish.yml");
  const contexts = [...publish.matchAll(/^\s*context:\s*(\S+)\s*$/gm)].map((m) => m[1]);
  assert.ok(contexts.includes("./app/api"), `the API image's build context: ${contexts}`);
  for (const c of contexts) {
    const rel = path.relative(path.join(ROOT, c), STUB);
    assert.ok(rel.startsWith(".."), `the stub must be outside build context ${c} (relative path ${rel})`);
  }

  // The API Dockerfile copies only these from the context.
  const dockerfile = read("app/api/Dockerfile");
  const sources = [...dockerfile.matchAll(/^COPY\s+(?!--from)(.+?)\s+\S+\s*$/gm)].flatMap((m) => m[1].split(/\s+/));
  assert.ok(sources.length > 0, "could not run: no COPY line read from app/api/Dockerfile");
  for (const s of sources) {
    assert.ok(["package.json", "package-lock.json", "tsconfig.json", "src", "proto"].includes(s), `Dockerfile COPY source ${s}`);
  }

  // Both composes point the API at the production Worker, and carry no preload.
  for (const file of ["docker-compose.yml", "bitcorn-lightning-node/docker-compose.yml"]) {
    const text = read(file);
    const urls = [...text.matchAll(/^\s*COINBASE_WORKER_URL:\s*"?([^"\s]+)"?\s*$/gm)].map((m) => m[1]);
    assert.deepEqual(urls, [PROD_WORKER_URL], `${file}: COINBASE_WORKER_URL`);
    assert.doesNotMatch(text, /worker-stub|HARNESS_WORKER_STUB|NODE_OPTIONS|127\.0\.0\.1:8[0-9]90\b/, file);
  }

  // The API's own source knows nothing of the stub or its switch.
  const offenders = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/worker-stub|HARNESS_WORKER_STUB/.test(fs.readFileSync(p, "utf8"))) offenders.push(path.relative(ROOT, p));
    }
  };
  walk(path.join(ROOT, "app", "api", "src"));
  assert.deepEqual(offenders, [], "app/api/src files naming the stub or its switch");
});

// ─── T4 ───────────────────────────────────────────────────────────────────

test("T4 writes fail closed: every write, signer, secret-gated or unstubbed route is 404 not_stubbed, while the four reads are served", async () => {
  const stub = startStub();
  try {
    const { port } = await stub.listening;
    for (const p of READS) assert.equal((await hit(port, "GET", p)).status, 200, `control: GET ${p} is served`);
    for (const [method, p] of REFUSED) {
      const r = await hit(port, method, p, { "Content-Type": "application/json" });
      assert.equal(r.status, 404, `${method} ${p}: status`);
      assert.deepEqual(JSON.parse(r.body), { error: "not_stubbed" }, `${method} ${p}: body`);
    }
  } finally {
    await stub.stop();
  }
});

// ─── T5 ───────────────────────────────────────────────────────────────────

test("T5 never logs a header: a request's Authorization token and query appear nowhere in the stub's output", async () => {
  const token = "Bearer tst.SENTINEL-JWT-7f3a.sig";
  const query = "SENTINEL-QUERY-91c2";
  const stub = startStub();
  try {
    const { port } = await stub.listening;
    for (const p of [...READS, "/base/balance", "/"]) {
      await hit(port, "GET", `${p}?address=${query}`, { Authorization: token, Cookie: `c=${query}` });
    }
    await settle(100);
    const out = stub.output();
    assert.match(out, /\[worker-stub\] \S+ GET \/prices -> 200/, "control: requests are logged");
    assert.ok(!out.includes("SENTINEL-JWT"), `the Authorization token reached the log:\n${out}`);
    assert.ok(!out.includes(query), `the query or a cookie reached the log:\n${out}`);
  } finally {
    await stub.stop();
  }
});
