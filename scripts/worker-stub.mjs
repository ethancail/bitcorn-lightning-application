#!/usr/bin/env node
// worker-stub.mjs — a loopback stand-in for the Cloudflare Worker's four read
// routes, for the dev harness's slots only (Polar gates and captures).
//
// Run:  node scripts/worker-stub.mjs --port <n>
// Started by `npm run dev:workerStub` (scripts/harness-slot.mjs computes the
// port, 8790 + 100(N-1)); a slot's APIs are pointed at it only when the run
// sets HARNESS_WORKER_STUB=1 (harness-slot injects COINBASE_WORKER_URL).
// Rulings: workflow-app arc chat, 2026-12-04, (1)-(6) as recommended in the
// worker-stub design report.
//
// WHAT IT SERVES — GET only, from scripts/worker-stub-fixtures/, values fixed:
//   /prices                 prices.json          updated_at stamped at serve time
//   /prices/corn-history    corn-history.json
//   /daybreak/edition       daybreak-edition.json  each Z close's fetchedAt stamped at serve time
//   /treasury-info          treasury-info.json   every field null (ruling 3: no
//                                                subscription_public_key, the member's JWT trust anchor)
// Everything else — any other path, any other method, /base/*, POST / (Onramp),
// /daybreak/editor*, /daybreak/draft, /valuation/* — is 404 {"error":"not_stubbed"}.
// Writes stay unstubbed and fail closed.
//
// WHAT IT NEVER DOES (scripts/worker-stub.test.mjs guards each):
//   - proxy: it opens no outgoing connection and reads no upstream from env;
//     its imports are node:http, node:fs, node:path and node:url only;
//   - bind beyond loopback: the host is the constant below, and no argument
//     or variable changes it;
//   - log a header: each request logs its method, pathname and status, never
//     a header (the Authorization header carries the slot's JWT) or the query.
//
// It is not part of any build: the API image's build context is ./app/api
// (.github/workflows/docker-publish.yml), and this file lives outside it.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const LISTEN_HOST = "127.0.0.1";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "worker-stub-fixtures");
const readFixture = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), "utf8"));

// Each route's body, built per request so the serve-time stamps are fresh.
export function routes(now = () => new Date()) {
  const prices = readFixture("prices.json");
  const cornHistory = readFixture("corn-history.json");
  const edition = readFixture("daybreak-edition.json");
  const treasuryInfo = readFixture("treasury-info.json");
  return {
    "/prices": () => {
      const at = now().toISOString();
      return Object.fromEntries(
        Object.entries(prices).map(([k, v]) => [k, v === null ? null : { ...v, updated_at: at }]),
      );
    },
    "/prices/corn-history": () => cornHistory,
    "/daybreak/edition": () => {
      const at = now().toISOString();
      const body = structuredClone(edition);
      const z = body.edition?.content?.workerOwned?.z;
      if (z?.corn) z.corn.fetchedAt = at;
      if (z?.btc) z.btc.fetchedAt = at;
      return body;
    },
    "/treasury-info": () => treasuryInfo,
  };
}

const send = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

export function createStub({ now, log = (line) => console.log(line) } = {}) {
  const table = routes(now);
  return http.createServer((req, res) => {
    // Origin-form only ("/path"). An absolute-form target ("http://host/path")
    // is a proxy request, and this is not a proxy.
    const target = typeof req.url === "string" && req.url.startsWith("/") ? req.url : null;
    const pathname = target === null ? null : target.split("?")[0];
    const handler = req.method === "GET" && pathname !== null && Object.hasOwn(table, pathname) ? table[pathname] : null;
    const status = handler ? 200 : 404;
    if (handler) send(res, 200, handler());
    else send(res, 404, { error: "not_stubbed" });
    log(`[worker-stub] ${new Date().toISOString()} ${req.method} ${pathname ?? "<not origin-form>"} -> ${status}`);
  });
}

export function parseArgs(argv) {
  if (argv.length !== 2 || argv[0] !== "--port" || !/^[0-9]{1,5}$/.test(argv[1]) || Number(argv[1]) > 65535) {
    throw new Error(`usage: worker-stub.mjs --port <0-65535>; got ${JSON.stringify(argv)} (the host is always ${LISTEN_HOST})`);
  }
  return { port: Number(argv[1]) };
}

function main(argv) {
  let port;
  try {
    ({ port } = parseArgs(argv));
  } catch (error) {
    console.error(`worker-stub: ${error.message}`);
    process.exit(2);
  }
  const server = createStub();
  server.on("error", (error) => {
    console.error(`worker-stub: cannot listen on ${LISTEN_HOST}:${port}: ${error.message}`);
    process.exit(1);
  });
  server.listen(port, LISTEN_HOST, () => {
    const { address, port: bound } = server.address();
    console.log(`[worker-stub] listening on ${address}:${bound} — fixtures ${FIXTURES}; GET ${Object.keys(routes()).join(" ")}; all else 404`);
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => server.close(() => process.exit(0)));
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
