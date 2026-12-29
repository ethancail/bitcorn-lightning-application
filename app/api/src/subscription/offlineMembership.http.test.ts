// guards: money, trust, integrity
// What a member's node says about its own membership while BitCorn is away,
// through the real status route, the real verifying fetch and a treasury on a
// real socket.
// catches: somebody who has paid, or may have, being shown where to pay again; and
// a node that was off for a day showing an error because its own token ran out.

import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-offline-"));
process.env.DB_DIR = path.join(TMP, "db");
const h = vi.hoisted(() => {
  const TREASURY = "02" + "aa".repeat(32);
  process.env.TREASURY_PUBKEY = TREASURY;
  return {
    TREASURY,
    ME: "02" + "cc".repeat(32),
    OTHER: "02" + "dd".repeat(32),
    base: "",
    signer: TREASURY,
    wallet: (async () => ({ transactions: [] })) as () => Promise<{ transactions: any[] }>,
  };
});
vi.mock("../lightning/lnd", async (importActual) => ({
  ...(await importActual<typeof import("../lightning/lnd")>()),
  lndVerifyMessage: vi.fn(async () => h.signer),
  getLndChainTransactions: vi.fn(() => h.wallet()),
}));
vi.mock("./jwtVerify", async (importActual) => ({
  ...(await importActual<typeof import("./jwtVerify")>()),
  verifyEntitlementToken: vi.fn(async (bearer: string) => ({ sub: bearer, scope: "payment", iat: 0, exp: 0 })),
}));
vi.mock("./tokenRefresh", async (importActual) => ({
  ...(await importActual<typeof import("./tokenRefresh")>()),
  getCachedToken: () => ({ member_pubkey: h.ME, jwt: h.ME }),
  getResolvedTreasuryBaseUrl: () => h.base,
}));
vi.mock("./transitionObserver", () => ({ observeTierForTransition: vi.fn() }));
vi.mock("./priceCap", async (importActual) => ({
  ...(await importActual<typeof import("./priceCap")>()),
  SUBSCRIPTION_PRICE_CAP_SATS: 1_000_000,
}));

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ADDR = "bcrt1qmymembershipaddress";
const CREDITED = "aa".repeat(32);

type Answer = (res: http.ServerResponse) => void;
let answer: Answer;
let treasury: http.Server;
let member: http.Server;
let db: import("better-sqlite3").Database;
let notReady: object;

const listen = (s: http.Server) => new Promise<string>((r) => s.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(s.address() as any).port}`)));
let memberUrl: string;

beforeAll(async () => {
  (await import("../db/migrate")).runMigrations();
  ({ db } = await import("../db"));
  notReady = (await import("./firstLook")).NOT_READY_BODY;
  const { handleRequest } = await import("../index");
  treasury = http.createServer((_req, res) => answer(res));
  member = http.createServer(handleRequest as http.RequestListener);
  h.base = await listen(treasury);
  memberUrl = await listen(member);
  db.prepare("INSERT INTO lnd_node_info (id, pubkey, network, node_role, updated_at) VALUES (1, ?, 'regtest', 'member', 0)").run(h.ME);
});
afterAll(() => {
  treasury.close();
  member.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

const says = (o: object = {}, who = h.ME): Answer => (res) => {
  const body = JSON.stringify({
    applicable: true, member_pubkey: who, current_tier: "routing_lapsed", paid_through: Date.now() - 40 * DAY,
    price_sats: 50_000, period_days: 30, deposit_address: ADDR, last_payment_at: Date.now() - 70 * DAY, last_payment_txid: CREDITED, ...o,
  });
  res.writeHead(200, { "X-Bitcorn-Status-Signature": "y".repeat(104) }).end(body);
};
const sends = (code: number, body: string): Answer => (res) => void res.writeHead(code).end(body);
const dead: Answer = (res) => void res.socket!.destroy();
const HTML = "<html><body>error code: 502</body></html>";

async function ask(bearer?: string) {
  const res = await fetch(`${memberUrl}/api/subscription/status`, { headers: bearer ? { Authorization: `Bearer ${bearer}` } : {} });
  const text = await res.text();
  return { code: res.status, text, body: JSON.parse(text) };
}
/** BitCorn answers once, then says nothing for `ms`. */
async function lastChecked(ms: number, status: object = {}) {
  answer = says(status);
  expect((await ask()).code).toBe(200);
  db.prepare("UPDATE subscription_last_status SET checked_at = ?").run(Date.now() - ms);
}

beforeEach(() => {
  db.exec("DELETE FROM subscription_last_status; DELETE FROM subscription_deposit_address_pin; DELETE FROM subscription_send_marker");
  h.signer = h.TREASURY;
  h.wallet = async () => ({ transactions: [] });
});

describe("BitCorn gives no answer, and the membership had run out", () => {
  it.each<[string, Answer]>([
    ["the line drops", dead],
    ["Cloudflare's own page", sends(502, HTML)],
    ["the tunnel is down", sends(530, "error code: 1033")],
  ])("%s: the checked address and price, for this node only", async (_, away) => {
    await lastChecked(HOUR);
    answer = away;
    const r = await ask();
    expect(r.code).toBe(503);
    expect(r.body.offline).toMatchObject({ state: "renew", deposit_address: ADDR, price_sats: 50_000 });
    expect((await ask(h.OTHER)).text).not.toContain(ADDR);
  });
});

describe("no address", () => {
  it.each<[string, () => Answer]>([
    ["it is still looking for payments", () => sends(503, JSON.stringify(notReady))],
    ["any error of its own", () => sends(502, JSON.stringify({ error: "status_read_failed" }))],
    ["a page that may not be a gateway's", () => sends(403, HTML)],
    ["its answer broke off", () => (res) => { res.writeHead(503, { "Content-Length": "500" }).write("{"); setTimeout(() => res.socket!.destroy(), 20); }],
  ])("when BitCorn answered: %s", async (_, said) => {
    await lastChecked(HOUR);
    answer = said();
    const r = await ask();
    expect(r.text).not.toContain(ADDR);
    expect(r.body.offline ?? null).toBeNull();
    // The panel's "BitCorn is checking for payments" hangs on this.
    expect(r.body.answered === true).toBe(r.body.detail === (notReady as any).detail);
  });

  const tx = (id: string, agoMs: number, to = ADDR) => ({ id, created_at: new Date(Date.now() - agoMs).toISOString(), is_outgoing: true, output_addresses: [to] });
  const marker = (txid: string | null) => () =>
    db.prepare(
      `INSERT INTO subscription_send_marker (member_pubkey, origin, amount_sats, deposit_address, created_at, txid) VALUES (?, 'auto', 50000, ?, 1, ?)`,
    ).run(h.ME, ADDR, txid);
  it.each<[string, number, object, () => unknown, string | null]>([
    ["this node paid", HOUR, {}, marker("ee".repeat(32)), "waiting"],
    ["this node may have paid", HOUR, {}, marker(null), "waiting"],
    ["its wallet paid outside this app", HOUR, {}, () => (h.wallet = async () => ({ transactions: [tx("ee".repeat(32), 2 * HOUR)] })), "waiting"],
    ["its wallet can't be read", HOUR, {}, () => (h.wallet = async () => { throw new Error("lnd down"); }), "ask"],
    ["BitCorn has been away for minutes only", 5 * MIN, {}, () => {}, null],
    ["this node was off for a month", 30 * DAY, {}, () => {}, "ask"],
    ["it had never been paid for", HOUR, { current_tier: "prepay" }, () => {}, null],
    ["it is still paid up", HOUR, { current_tier: "current", paid_through: Date.now() + DAY }, () => {}, "paid_up"],
    ["the last answer named a price this node won't pay", HOUR, { price_sats: 2_000_000 }, () => {}, "ask"],
  ])("%s", async (_, silent, status, given, state) => {
    await lastChecked(silent, status);
    given();
    answer = dead;
    const r = await ask();
    expect(r.text).not.toContain(ADDR);
    expect(r.body.offline?.state ?? null).toBe(state);
  });

  it("the last answer named another address than the one this node holds", async () => {
    await lastChecked(HOUR);
    await lastChecked(HOUR, { deposit_address: "bcrt1qsomebodyelse" });
    answer = dead;
    const r = await ask();
    expect(r.text).not.toMatch(/bcrt1q/);
    expect(r.body.offline.state).toBe("ask");
  });

  // Catches: "still looking for payments", then a crash, and the older answer
  // standing again for a member whose payment had just been found.
  it("BitCorn's last word was that it is still looking for payments; a checked answer after that counts again", async () => {
    await lastChecked(HOUR);
    answer = sends(503, JSON.stringify(notReady));
    await ask();
    answer = dead;
    const r = await ask();
    expect(r.text).not.toContain(ADDR);
    expect(r.body.offline.state).toBe("ask");
    await lastChecked(HOUR);
    answer = dead;
    expect((await ask()).body.offline.state).toBe("renew");
  });

  it("a payment that already counted doesn't hold it back", async () => {
    await lastChecked(HOUR);
    h.wallet = async () => ({ transactions: [tx(CREDITED, 60 * DAY), tx("bb".repeat(32), 100 * DAY), tx("ee".repeat(32), HOUR, "bcrt1qelsewhere")] });
    answer = dead;
    expect((await ask()).body.offline.state).toBe("renew");
  });
});

describe("the kept answer", () => {
  const kept = () => db.prepare("SELECT member_pubkey, price_sats FROM subscription_last_status").all();

  it("only from an answer that passed the signature check, and only this node's own", async () => {
    h.signer = h.OTHER;
    answer = says();
    await ask();
    expect(kept()).toEqual([]);
    h.signer = h.TREASURY;
    answer = says({}, h.OTHER);
    await ask(h.OTHER);
    expect(kept()).toEqual([]);
    answer = says();
    await ask();
    expect(kept()).toEqual([{ member_pubkey: h.ME, price_sats: 50_000 }]);
    h.signer = h.OTHER;
    answer = says({ price_sats: 1 });
    await ask();
    expect(kept()).toEqual([{ member_pubkey: h.ME, price_sats: 50_000 }]);
  });

  it("goes when BitCorn says this node is no member", async () => {
    await lastChecked(HOUR);
    answer = says({ applicable: false, reason: "no_channel" });
    await ask();
    expect(kept()).toEqual([]);
  });
});

describe("BitCorn refuses the token", () => {
  const refuses = (error: string) => sends(401, JSON.stringify({ error, detail: "JWT" }));
  const paymentsCode = async (bearer?: string) =>
    (await fetch(`${memberUrl}/api/subscription/payments`, { headers: bearer ? { Authorization: `Bearer ${bearer}` } : {} })).status;

  it("this node's own has run out: it isn't connected yet, which is no error", async () => {
    answer = refuses("expired");
    const r = await ask();
    expect(r.code).toBe(503);
    expect(r.body.error).toBe("treasury_unreachable");
    expect(r.body.answered).toBeUndefined(); // not "checking for payments"
    expect(await paymentsCode()).toBe(503);
  });

  it("any other refusal, or of somebody else's token, is passed on", async () => {
    answer = refuses("bad_signature");
    expect((await ask()).code).toBe(401);
    expect(await paymentsCode()).toBe(401);
    answer = refuses("expired");
    expect((await ask(h.OTHER)).code).toBe(401);
    expect(await paymentsCode(h.OTHER)).toBe(401);
  });
});
