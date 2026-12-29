// guards: trust, integrity
// The hourly limit on new members at POST /api/subscription/token.
// catches: more new members than the hour has places for, and a member, a known node
// or one from another internet connection being held up when the places are gone;
// a treasury never told, or told about it for good.

import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import type { AddressInfo } from "net";
import type Database from "better-sqlite3";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-sign-up-limit-"));
process.env.DB_DIR = path.join(TMP, "db");
process.env.SECRETS_DIR = path.join(TMP, "secrets");
process.env.TREASURY_PUBKEY = "02" + "11".repeat(32);

const lnd = vi.hoisted(() => ({ addresses: 0 }));
// A signature here is the key it was made with.
vi.mock("../lightning/lnd", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lightning/lnd")>()),
  lndVerifyMessage: async (_message: string, signature: string) => signature,
  createLndChainAddress: async () => {
    const address = `bcrt1qtest${lnd.addresses++}`;
    await new Promise((r) => setTimeout(r, 5));
    return { address };
  },
}));

let db: Database.Database;
let server: http.Server;
let base: string;
let limit: typeof import("./signUpLimit");

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const { handleRequest } = await import("../index");
  (await import("../db/migrate")).runMigrations();
  ({ db } = await import("../db"));
  limit = await import("./signUpLimit");
  server = http.createServer((req, res) => void handleRequest(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});
beforeEach(() => {
  db.exec("DELETE FROM subscription; DELETE FROM contacts; DELETE FROM lnd_channels; DELETE FROM member_private_name;");
  db.prepare("UPDATE subscription_policy SET first_run_acknowledged_at = 1 WHERE id = 1").run();
  lnd.addresses = 0;
});

let made = 0;
const newKey = () => "03" + (++made).toString(16).padStart(64, "0");

async function ask(pubkey: string, ip?: string): Promise<{ status: number; error?: string }> {
  const challenge = `bitcorn:token-request:${pubkey}:${Math.floor(Date.now() / 1000)}`;
  const res = await fetch(`${base}/api/subscription/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(ip ? { "CF-Connecting-IP": ip } : {}) },
    body: JSON.stringify({ challenge, signature: pubkey, name: "Green Acres", name_signature: pubkey }),
  });
  return { status: res.status, error: ((await res.json()) as { error?: string }).error };
}
const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

it("a burst of new keys gets the hour's places and no more, and leaves nothing else behind", async () => {
  const answers = await Promise.all(Array.from({ length: limit.NEW_MEMBERS_PER_HOUR + 10 }, () => ask(newKey())));
  expect(answers.filter((a) => a.status === 200)).toHaveLength(limit.NEW_MEMBERS_PER_HOUR);
  expect(answers.filter((a) => a.status !== 200)).toEqual(Array(10).fill({ status: 429, error: "sign_ups_full" }));
  expect([count("subscription"), count("member_private_name"), lnd.addresses]).toEqual(Array(3).fill(limit.NEW_MEMBERS_PER_HOUR));
});

it("meanwhile a member, a node with a connection and one in Contacts get their token; a newcomer does an hour later", async () => {
  const member = newKey();
  expect((await ask(member)).status).toBe(200);
  while (count("subscription") < limit.NEW_MEMBERS_PER_HOUR) await ask(newKey());
  const newcomer = newKey();
  expect((await ask(newcomer)).status).toBe(429);

  expect((await ask(member)).status).toBe(200);
  const [connected, contact] = [newKey(), newKey()];
  db.prepare(
    `INSERT INTO lnd_channels (channel_id, peer_pubkey, capacity_sat, local_balance_sat, remote_balance_sat, active, private, updated_at)
     VALUES ('1x1x1', ?, 1, 1, 0, 1, 0, 0)`,
  ).run(connected);
  db.prepare("INSERT INTO contacts (pubkey, name, source, created_at, updated_at) VALUES (?, 'x', 'manual', 0, 0)").run(contact.toUpperCase());
  expect((await ask(connected)).status).toBe(200);
  expect((await ask(contact)).status).toBe(200);

  db.prepare("UPDATE subscription SET created_at = created_at - 3600000").run();
  expect((await ask(newcomer)).status).toBe(200);
});

it("the treasury is told once a day that the hour was full, and not when one connection had its share", async () => {
  const start = Date.now() + 100 * 86_400_000; // clear of the tests above
  vi.useFakeTimers({ now: start, toFake: ["Date"] });
  try {
    const told = () => limit.signUpsFullAlert(Date.now())?.at ?? null;
    for (let i = 0; i <= limit.NEW_MEMBERS_PER_NETWORK; i++) await ask(newKey(), "203.0.113.50");
    expect(told()).toBeNull();
    while (count("subscription") < limit.NEW_MEMBERS_PER_HOUR) await ask(newKey());
    await ask(newKey());
    expect(told()).toBe(start);
    vi.setSystemTime(start + 60_000);
    await ask(newKey());
    expect(told()).toBe(start); // the same notice, not a second
    vi.setSystemTime(start + 86_400_000);
    expect(told()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("one internet connection gets only its share of the places", async () => {
  // One home's IPv6 addresses are one connection.
  const home = (i: number) => `2001:db8:7:${i}::${i}`;
  const answers = [];
  for (let i = 1; i <= limit.NEW_MEMBERS_PER_NETWORK + 1; i++) answers.push((await ask(newKey(), home(i))).status);
  expect(answers).toEqual([...Array(limit.NEW_MEMBERS_PER_NETWORK).fill(200), 429]);
  expect((await ask(newKey(), "203.0.113.9")).status).toBe(200);
});
