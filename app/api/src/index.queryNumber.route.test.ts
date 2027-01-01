// guards: logic, trust
// catches: a nonsense number in the address answered with a 500 and SQLite's words; an answer sent without nosniff
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import type { AddressInfo } from "net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-query-number-"));
process.env.DB_DIR = TMP;
const WALLET = "0x" + "a".repeat(40);

let server: http.Server;
let base: string;
let setRole: (role: string) => void;

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { handleRequest } = await import("./index");
  const { runMigrations } = await import("./db/migrate");
  const { db } = await import("./db");
  runMigrations();
  setRole = (role) => void db.prepare(
    "INSERT OR REPLACE INTO lnd_node_info (id, pubkey, alias, network, updated_at, node_role) VALUES (1, 'pk', 'test', 'regtest', 1, ?)",
  ).run(role);
  db.prepare("INSERT INTO member_base_wallet (member_pubkey, wallet_address, registered_at, is_active) VALUES ('pk', ?, 1, 1)").run(WALLET);
  for (const n of [1, 2, 3]) {
    db.prepare("INSERT INTO network_payments (payment_hash, direction, status, amount_sats, created_at) VALUES (?, 'send', 'succeeded', 1000, ?)").run(`h${n}`, n);
    db.prepare(
      `INSERT INTO base_settlement_event (block_number, tx_hash, log_index, sender_address, recipient_address,
         amount_units, fee_units, trade_ref, settled_at, discovered_at) VALUES (?, ?, 0, ?, ?, '5000000', '0', ?, 1, 1)`,
    ).run(n, `0x${String(n).repeat(64)}`, WALLET, "0x" + "b".repeat(40), "0x" + "c".repeat(64));
  }
  server = http.createServer(handleRequest).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server?.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

const get = async (url: string) => {
  const res = await fetch(base + url);
  return { status: res.status, body: await res.json() };
};

const LISTS: Array<[role: string, route: string, names: string[]]> = [
  ["treasury", "/api/treasury/rebalance/executions?", ["limit"]],
  ["treasury", "/api/treasury/rotation/executions?", ["limit"]],
  ["treasury", "/api/admin/swaps?", ["limit"]],
  ["member", "/api/swaps/history?", ["limit"]],
  ["member", "/api/liquidity/history?channelId=1x1x1&", ["limit"]],
  ["member", "/api/network/payments?", ["limit", "offset"]],
  ["member", "/api/autobuy/history?", ["limit", "offset"]],
  ["member", "/api/stablecoin/settlements?", ["limit", "before_block", "before_log_index"]],
];

describe("a number in the address", () => {
  it.each(LISTS)("as %s, %s answers a nonsense one as if it weren't there", async (role, route, names) => {
    setRole(role);
    const plain = await get(route);
    expect(plain.status).toBe(200);
    for (const name of names) {
      for (const junk of ["abc", "", "1.5", "NaN", "Infinity", "1x"]) {
        expect({ name, junk, ...(await get(`${route}${name}=${junk}`)) }).toEqual({ name, junk, ...plain });
      }
      expect((await get(`${route}${name}=99999999999999999999`)).status, name).toBe(200);
    }
  });

  it("is obeyed when it is right", async () => {
    setRole("member");
    const times = async (q: string) => (await get(`/api/network/payments?${q}`)).body.map((p: { created_at: number }) => p.created_at);
    expect(await times("limit=2")).toEqual([3, 2]);
    expect(await times("limit=2&offset=2")).toEqual([1]);
    expect(await times("limit=0")).toEqual([]);
  });

  it("asks the settlements list for one row at least", async () => {
    setRole("member");
    expect(await get("/api/stablecoin/settlements?limit=0")).toMatchObject({ status: 200, body: { next_before_block: 3 } });
  });
});

it("every kind of answer says nosniff: a list, no such route, a preflight, a refused name", async () => {
  const header = (path: string, options: http.RequestOptions = {}) => new Promise((resolve, reject) => {
    http.request(base + path, options, (res) => { res.resume(); resolve([res.statusCode, res.headers["x-content-type-options"]]); }).on("error", reject).end();
  });
  expect(await header("/api/network/payments")).toEqual([200, "nosniff"]);
  expect(await header("/nothing-here")).toEqual([404, "nosniff"]);
  expect(await header("/api/node", { method: "OPTIONS" })).toEqual([204, "nosniff"]);
  expect(await header("/api/node", { headers: { Host: "elsewhere.example" } })).toEqual([421, "nosniff"]);
});
