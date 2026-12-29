// guards: money, integrity
// Bitcoin bought and still at the exchange (Ethan, 2026-12-28, "Approve all 5"):
// every failed withdrawal keeps its own notice; a withdrawal is written down before
// it is sent and never sent twice; a buy belongs to the account it was made in; and
// nothing goes to an address of a wallet the node no longer has.
//
// The real runTick, exchange.ts, both adapters and both clients. Stubbed: global
// fetch, as a small Coinbase with two accounts and a small Kraken; the price; LND.

import fs from "fs";
import path from "path";
import { generateKeyPairSync } from "crypto";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  process.env.AUTOBUY_ENABLED = "true";
  process.env.AUTOBUY_MAX_SINGLE_BUY_USD = "1000";
  process.env.AUTOBUY_MAX_7D_USD = "2000";
  process.env.AUTOBUY_MAX_30D_USD = "5000";
  process.env.AUTOBUY_FAILURE_PAUSE_THRESHOLD = "9";
  return { secret: "", wallet: { pubkey: "02node", addresses: ["bcrt1qnode"] as string[] | null, up: true, synced: true, made: 0, keys: ["bcrt1qnode"], listed: 0 } };
});
const PEM = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;

const price = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../price/btcUsdCache", () => ({ getBtcUsd: price.get }));
vi.mock("./credentials", () => ({ decrypt: () => h.secret }));
// The real one keeps the first database it is given; it has its own tests.
vi.mock("./krakenNonce", () => ({ krakenNonceSource: () => ({ run: (fn: (n: string) => unknown) => fn("1") }) }));
vi.mock("../lightning/lnd", () => ({
  createLndChainAddress: async () => ({ address: `bcrt1qnew${++h.wallet.made}` }),
  getLndInfo: async () => { if (!h.wallet.up) throw new Error("LND is starting"); return { public_key: h.wallet.pubkey, synced_to_chain: h.wallet.synced }; },
  ownsLndChainAddress: async (address: string) => h.wallet.up && h.wallet.keys.includes(address),
  getLndChainAddresses: async () => { h.wallet.listed++; if (!h.wallet.up || !h.wallet.addresses) throw new Error("unsupported"); return h.wallet.addresses; },
}));

import { ensureWithdrawAddress, runTick } from "./scheduler";
import { seedToken, spotRate } from "./__fixtures__/powerLawGates";

const MIGRATIONS = path.join(__dirname, "../db/migrations");
/** Mon 2030-01-07 12:00:00 UTC; Monday is the withdrawal day. */
const T0 = 1894017600;
const TICK = 900;
const DAY = 86400;
const WEEK = 7 * DAY;
const METHOD_ID = "d4ec4d52-b159-428e-ba64-f45455a978a1";
const ADDRESS_ID = "ABR6SXP-SF6CY-VJMONY";

type Send = { id: string; account: string; to: string; btc: number; idem?: string; status: string; at: number };
let db: Database.Database;
let sends: Send[];
/** What the exchange does with the next withdrawal it is asked for. */
let answer: "ok" | "refused" | "lost" | "stop";
/** The Coinbase account the stored key opens. */
let account: string;
/** order id → the account it was made in. */
let orders: Record<string, string>;
let withdrawalListUp: boolean;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
/** The app stops here: nothing after the call runs. */
class Stopped extends Error {}

function take(to: string, btc: number, idem?: string): Send | Response {
  if (answer === "refused") return json({ error: "busy" }, 429);
  // Coinbase: "If a previous transaction with the same idem parameter exists for this
  // sender, that previous transaction is returned and a new one is not created."
  const before = idem === undefined ? undefined : sends.find((s) => s.idem === idem && s.account === account);
  const sent = before ?? { id: `FTsend${sends.length + 1}`, account, to, btc, idem, status: "pending", at: Date.now() };
  if (!before) sends.push(sent);
  if (answer === "lost") throw new TypeError("fetch failed: socket hang up");
  if (answer === "stop") throw new Stopped();
  return sent;
}

function coinbase(method: string, u: URL, body: any): Response {
  const p = u.pathname;
  if (p === "/api/v3/brokerage/accounts") {
    return json({ accounts: [{ uuid: `btc-${account}`, currency: "BTC", type: "ACCOUNT_TYPE_CRYPTO", available_balance: { value: "1", currency: "BTC" } }], has_next: false });
  }
  if (p === "/api/v3/brokerage/orders/historical/batch") {
    const ids = u.searchParams.getAll("order_ids");
    return json({ orders: ids.filter((id) => orders[id] === account).map((order_id) => ({ order_id })), has_next: false });
  }
  if (p.startsWith("/api/v3/brokerage/orders/historical/")) {
    const id = p.split("/").pop()!;
    if (orders[id] !== account) return json({ error: "NOT_FOUND" }, 404);
    return json({ order: { order_id: id, status: "FILLED", filled_size: "0.002", filled_value: "100" } });
  }
  const m = /^\/v2\/accounts\/btc-(\w+)\/transactions(?:\/(\w+))?$/.exec(p);
  if (m && m[1] === account && method === "POST") {
    const r = take(body.to, Number(body.amount), body.idem);
    return r instanceof Response ? r : json({ data: { id: r.id } });
  }
  if (m && m[2]) {
    const s = sends.find((x) => x.id === m[2] && x.account === m[1]);
    return s ? json({ data: { id: s.id, status: s.status } }) : json({ errors: [{ id: "not_found" }] }, 404);
  }
  throw new Error(`unrouted ${method} ${p}`);
}

function kraken(method: string, u: URL, body: any, form: URLSearchParams): Response {
  switch (`${method} ${u.pathname}`) {
    case "POST /0/private/BalanceEx": return json({ error: [], result: { ZUSD: { balance: "1000", hold_trade: "0" }, XXBT: { balance: "1", hold_trade: "0" } } });
    case "POST /0/private/QueryOrders": {
      const id = form.get("txid")!;
      return json({ error: [], result: orders[id] === account ? { [id]: { status: "closed", vol_exec: "0.002", cost: "100", fee: "1" } } : {} });
    }
    case "GET /funding/v1/methods/withdraw": return json({ methods: [{ method_id: METHOD_ID, minimum_amount: "0.0002" }] });
    case `GET /funding/v1/fees/${METHOD_ID}`: {
      const a = { asset: { class: "currency", name: "BTC" }, amount: "0.00001" };
      return json({ fee: a, gross_amount: a, net_amount: a, withdrawal_fee_token: "t" });
    }
    case "POST /funding/v1/withdrawals": {
      const r = take(body.expected_address, Number(body.amount.asset_amount.amount));
      if (r instanceof Response) return r;
      const a = { asset_amount: { asset: { class: "currency", name: "BTC" }, amount: String(r.btc) } };
      return json({ withdrawal_id: r.id, net_amount: a, gross_amount: a, fee: a });
    }
    case "GET /funding/v1/withdrawals": {
      if (!withdrawalListUp) return json({ error: "busy" }, 503);
      const asset = { class: "currency", name: "BTC" };
      return json({ withdrawals: sends.filter((s) => s.account === account).reverse().map((s) => ({
        withdrawal_id: s.id, status: s.status, address_id: ADDRESS_ID, create_time: new Date(s.at).toISOString(),
        amount: { asset, amount: String(s.btc) }, fee: { asset, amount: "0" },
      })) });
    }
  }
  throw new Error(`unrouted ${method} ${u.pathname}`);
}

let nextOrder = 0;
/** A buy past its hold, made on `madeAt` in the account the key opens then. */
function bought(btc: number, over: Record<string, unknown> = {}): string {
  const id = `OTX${++nextOrder}AAA-AAAAA-AAAAAA`;
  orders[id] = account;
  const row = {
    scheduled_for: 1, status: "sweep_assigned", coinbase_order_id: id, filled_btc: btc, filled_usd: 100, intended_buy_usd: 100,
    filled_at: 1000, created_at: 1000, updated_at: 1000, provider: provider(), ...over,
  };
  db.prepare(`INSERT INTO autobuy_runs (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
  return id;
}
const provider = () => (db.prepare("SELECT provider AS p FROM autobuy_config").get() as { p: "coinbase" | "kraken" }).p;
function use(p: "coinbase" | "kraken"): void {
  h.secret = p === "kraken" ? "kQH5HW/8p1uGOVjbgWA7FunAmGO8lsSUXNsu3eow76sz84Q18fWxnyRzBHCd3pd5nE9qa99HAZtuZuj6F1huXg==" : PEM;
  db.prepare("UPDATE autobuy_config SET provider = ?").run(p);
}
/** Connect a key that opens `to`, as the credential routes store it. */
function newKey(to: string, sec: number): void {
  account = to;
  for (const t of ["coinbase_credentials", "kraken_credentials"]) db.prepare(`UPDATE ${t} SET connected_at = ?`).run(sec);
}
async function tickAt(sec: number): Promise<void> {
  vi.setSystemTime(sec * 1000);
  await runTick(db);
}
/** A tick in which the app stops the moment the withdrawal has left. */
async function stopsAfterSending(sec: number): Promise<void> {
  answer = "stop";
  // The process is gone: whatever the code would write after the call is not written.
  const real = db.prepare.bind(db);
  let gone = false;
  const inner = globalThis.fetch;
  vi.stubGlobal("fetch", async (...a: Parameters<typeof fetch>) => {
    try { return await inner(...a); } catch (e) { if (e instanceof Stopped) { gone = true; } throw e; }
  });
  vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
    if (gone) throw new Stopped();
    return real(sql);
  }) as never);
  await expect(tickAt(sec)).rejects.toThrow(Stopped);
  vi.mocked(db.prepare).mockRestore();
  vi.stubGlobal("fetch", inner);
  answer = "ok";
}

const runs = () => (db.prepare("SELECT status FROM autobuy_runs ORDER BY id").all() as { status: string }[]).map((r) => r.status);
const notices = (type: string) => (db.prepare("SELECT context_json FROM autobuy_alerts WHERE status = 'active' AND type = ? ORDER BY id").all(type) as { context_json: string }[]).map((a) => JSON.parse(a.context_json));
const failed = () => notices("AUTOBUY_SWEEP_FAILED");
const config = () => db.prepare("SELECT enabled, paused_reason, withdraw_address, withdraw_address_whitelisted_at AS approved FROM autobuy_config").get() as any;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0 * 1000);
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  db = new Database(":memory:");
  for (const f of fs.readdirSync(MIGRATIONS).filter((x) => x.endsWith(".sql")).sort()) {
    try { db.exec(fs.readFileSync(path.join(MIGRATIONS, f), "utf8")); } catch (e: any) {
      if (!/duplicate column|already exists/.test(e.message)) throw e;
    }
  }
  sends = []; answer = "ok"; account = "A"; orders = {}; withdrawalListUp = true;
  Object.assign(h.wallet, { pubkey: "02node", addresses: ["bcrt1qnode"], up: true, synced: true, made: 0, keys: ["bcrt1qnode"], listed: 0 });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const text = init.body ? String(init.body) : "";
    const body = text.startsWith("{") ? JSON.parse(text) : null;
    return u.host === "api.coinbase.com" ? coinbase(init.method ?? "GET", u, body) : kraken(init.method ?? "GET", u, body, new URLSearchParams(text));
  });
  seedToken(db, { scope: "full", expiresAtMs: (T0 + 400 * DAY) * 1000 });
  price.get.mockImplementation(() => spotRate(400_000));
  db.prepare(
    `UPDATE autobuy_config SET enabled = 1, paused_reason = NULL, base_unit_usd = 100, frequency = 'monthly', withdraw_address = 'bcrt1qnode',
       withdraw_address_whitelisted_at = 1, sweep_day_of_week = 1, next_run_at = ?`,
  ).run(T0 + 300 * DAY);
  db.prepare("INSERT INTO coinbase_credentials (id, key_name, encrypted_private_key, nonce, connected_at) VALUES (1, 'k', x'00', x'00', 1)").run();
  db.prepare("INSERT INTO kraken_credentials (id, api_key, encrypted_secret, nonce, connected_at, withdraw_method_id, withdraw_address_id) VALUES (1, 'K', x'00', x'00', 1, ?, ?)").run(METHOD_ID, ADDRESS_ID);
  use("coinbase");
});
afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const both = describe.each(["coinbase", "kraken"] as const);

both("%s: a withdrawal that failed", (p) => {
  beforeEach(() => use(p));

  it("keeps its notice, with its own amount, through a second failure and a withdrawal that goes well", async () => {
    bought(0.05);
    answer = "refused";
    await tickAt(T0);
    bought(0.002);
    await tickAt(T0 + WEEK);
    answer = "ok";
    bought(0.003);
    await tickAt(T0 + 2 * WEEK);
    sends[0].status = p === "kraken" ? "success" : "completed";
    await tickAt(T0 + 2 * WEEK + TICK);
    expect(runs()).toEqual(["failed_withdraw", "failed_withdraw", "withdraw_confirmed"]);
    expect(failed().map((c) => [c.btc_amount, c.provider ?? "coinbase", c.sent_at])).toEqual([[0.05, p, T0], [0.002, p, T0 + WEEK]]);
  });
});

it("a failed withdrawal after a change of exchange names its own exchange, and leaves the other's notice alone", async () => {
  use("kraken");
  bought(0.05);
  answer = "refused";
  await tickAt(T0);
  use("coinbase");
  bought(0.002);
  await tickAt(T0 + WEEK);
  expect(failed().map((c) => [c.btc_amount, c.provider ?? "coinbase"])).toEqual([[0.05, "kraken"], [0.002, "coinbase"]]);
});

describe("a withdrawal Coinbase cancels later", () => {
  it.each(["canceled", "expired"])("'%s': told, and no longer in progress", async (word) => {
    bought(0.05);
    await tickAt(T0);
    expect(runs()).toEqual(["withdraw_placed"]);
    sends[0].status = word;
    await tickAt(T0 + TICK);
    expect(runs()).toEqual(["failed_withdraw"]);
    expect(failed()).toMatchObject([{ btc_amount: 0.05 }]);
  });
});

both("%s: the app stops just after sending a withdrawal", (p) => {
  beforeEach(() => use(p));

  it("it is sent once, and followed to its end", async () => {
    bought(0.05);
    await stopsAfterSending(T0);
    await tickAt(T0 + TICK);
    await tickAt(T0 + WEEK);
    expect(sends).toHaveLength(1);
    sends[0].status = p === "kraken" ? "success" : "completed";
    await tickAt(T0 + WEEK + TICK);
    expect(runs()).toEqual(["withdraw_confirmed"]);
    expect(failed()).toEqual([]);
  });

  it("another process takes the same buys while this one is still asking: this one sends nothing", async () => {
    bought(0.05);
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", async (...a: Parameters<typeof fetch>) => {
      db.prepare("UPDATE autobuy_runs SET status = 'withdraw_placed'").run();
      return inner(...a);
    });
    await tickAt(T0);
    expect(sends).toEqual([]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM autobuy_sweeps").get()).toEqual({ n: 0 });
  });

  it("a buy that comes free meanwhile isn't counted into it", async () => {
    bought(0.05);
    await stopsAfterSending(T0);
    bought(0.002);
    await tickAt(T0 + TICK);
    expect(runs()).toEqual(["withdraw_placed", "sweep_assigned"]);
  });
});

describe("the app stops before the withdrawal has left", () => {
  const stopsBefore = async () => {
    await stopsAfterSending(T0);
    sends = []; // the exchange never got it
  };

  it("Coinbase is asked again, under the same id", async () => {
    bought(0.05);
    await stopsBefore();
    await tickAt(T0 + TICK);
    await tickAt(T0 + 2 * TICK);
    expect(sends).toMatchObject([{ btc: 0.05, to: "bcrt1qnode" }]);
    expect(sends[0].idem).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("Kraken has no such protection: not in its list, never sent again, and the member is told", async () => {
    use("kraken");
    bought(0.05);
    await stopsBefore();
    withdrawalListUp = false;
    await tickAt(T0 + TICK);
    expect(failed()).toEqual([]); // the list couldn't be read: nothing is known yet
    withdrawalListUp = true;
    await tickAt(T0 + 2 * TICK);
    await tickAt(T0 + WEEK);
    expect(sends).toEqual([]);
    expect(failed()).toMatchObject([{ btc_amount: 0.05, error_code: "withdraw_outcome_unknown" }]);
  });
});

both("%s: a key connected after the buy", (p) => {
  beforeEach(() => use(p));

  it("opens another account: that buy isn't withdrawn from it, and the member is told; its own buys are", async () => {
    bought(0.05);
    newKey("B", T0 - DAY);
    bought(0.002, { created_at: T0 - DAY + 60 });
    await tickAt(T0);
    expect(sends).toMatchObject([{ btc: 0.002, account: "B" }]);
    expect(runs()).toEqual(["failed_withdraw", "withdraw_placed"]);
    expect(notices("AUTOBUY_OLD_ACCOUNT_BTC")).toMatchObject([{ btc_amount: 0.05 }]);
  });

  it("opens the same account: withdrawn as usual", async () => {
    bought(0.05);
    newKey("A", T0 - DAY);
    await tickAt(T0);
    expect(sends).toMatchObject([{ btc: 0.05 }]);
    expect(notices("AUTOBUY_OLD_ACCOUNT_BTC")).toEqual([]);
  });

  it("another account while a buy isn't filled yet: closed as not known, and told", async () => {
    bought(0.05, { status: "buy_placed", filled_btc: null, filled_at: null });
    newKey("B", T0 - DAY);
    await tickAt(T0);
    expect(runs()).toEqual(["buy_not_known"]);
    expect(notices("AUTOBUY_BUY_NOT_KNOWN")).toMatchObject([{ ordered_usd: 100, sent_at: 1000 }]);
  });

  it("connected while the order was on its way, and not listed yet: nothing is concluded until it can be", async () => {
    const id = bought(0.05, { status: "buy_placed", filled_btc: null, filled_at: null, created_at: T0 - 5 });
    newKey("A", T0);
    delete orders[id];
    await tickAt(T0 + 10);
    expect(runs()).toEqual(["buy_placed"]);
    orders[id] = "A";
    await tickAt(T0 + TICK);
    expect(runs()).toEqual(["awaiting_withdraw_hold"]);
  });

  it("another account while a withdrawal is under way: no longer in progress, and told", async () => {
    bought(0.05);
    await tickAt(T0);
    newKey("B", T0 + 60);
    await tickAt(T0 + TICK);
    expect(runs()).toEqual(["failed_withdraw"]);
    expect(failed()).toMatchObject([{ btc_amount: 0.05, error_code: "withdraw_outcome_unknown", old_account: true }]);
  });

  it("another account after a stop in the middle of a withdrawal: not sent again from it", async () => {
    bought(0.05);
    await stopsAfterSending(T0);
    newKey("B", T0 + 60);
    await tickAt(T0 + TICK);
    expect(sends).toHaveLength(1);
    expect(failed()).toMatchObject([{ error_code: "withdraw_outcome_unknown", old_account: true }]);
  });
});

describe("the Lightning wallet", () => {
  const learn = () => tickAt(T0 - DAY); // a Sunday

  both("%s: is another one now", (p) => {
    it("nothing goes to the old address; Auto-Buy stops, says so, and takes a new address", async () => {
      use(p);
      await learn();
      bought(0.05);
      h.wallet.pubkey = "02other";
      await tickAt(T0);
      expect(sends).toEqual([]);
      expect(config()).toEqual({ enabled: 0, paused_reason: "wallet_changed", withdraw_address: "", approved: null });
      expect(notices("AUTOBUY_WALLET_CHANGED")).toHaveLength(1);
      expect(db.prepare("SELECT withdraw_address_id AS id FROM kraken_credentials").get()).toEqual({ id: null });

      // The new address is the new wallet's: a later tick doesn't stop it again.
      await ensureWithdrawAddress(db);
      db.prepare("UPDATE autobuy_config SET enabled = 1, paused_reason = NULL, withdraw_address_whitelisted_at = 1").run();
      db.prepare("UPDATE kraken_credentials SET withdraw_method_id = ?, withdraw_address_id = ?").run(METHOD_ID, ADDRESS_ID);
      h.wallet.addresses = ["bcrt1qnew1"];
      await tickAt(T0 + TICK);
      expect(sends).toMatchObject([{ btc: 0.05, to: "bcrt1qnew1" }]);
    });
  });

  it.each([["has others", ["bcrt1qsomethingelse"]], ["hasn't made any yet", []]])("changed before the update: the new wallet %s, so it counts as changed", async (_n, addresses) => {
    bought(0.05);
    Object.assign(h.wallet, { addresses, keys: [] });
    await tickAt(T0);
    expect(sends).toEqual([]);
    expect(config().paused_reason).toBe("wallet_changed");
  });

  it("an existing node goes on after the update: the address is the wallet's, or LND can't list them", async () => {
    bought(0.05);
    await tickAt(T0);
    Object.assign(h.wallet, { addresses: null, keys: [] }); // before LND 0.16: neither question is there
    db.prepare("UPDATE autobuy_config SET withdraw_address_pubkey = NULL").run();
    bought(0.002);
    await tickAt(T0 + WEEK);
    expect(sends.map((s) => s.btc)).toEqual([0.05, 0.002]);
    expect(config().enabled).toBe(1);
  });

  it("known, then restored from its words: the same node, whose wallet doesn't have the address any more. Waits while it scans, then stops, unsent", async () => {
    await learn();
    bought(0.05);
    Object.assign(h.wallet, { synced: false, addresses: [], keys: [] });
    await tickAt(T0);
    expect(config().enabled).toBe(1);
    Object.assign(h.wallet, { synced: true, addresses: ["bcrt1qused"] });
    await tickAt(T0 + TICK);
    expect(sends).toEqual([]);
    expect(config()).toMatchObject({ enabled: 0, paused_reason: "wallet_changed" });
  });

  it.each([
    ["can't sign, but lists the address", ["bcrt1qnode"]],
    ["can neither sign nor list (before 0.16, or too slow)", null],
  ])("known, and an LND that %s: goes on", async (_n, addresses) => {
    await learn();
    bought(0.05);
    Object.assign(h.wallet, { addresses, keys: [] });
    await tickAt(T0);
    expect(sends).toHaveLength(1);
    expect(config().enabled).toBe(1);
  });

  // A wallet restored from its words finds its addresses block by block, and LND answers meanwhile.
  it("the node's own wallet, still catching up: not stopped, and the withdrawal waits until its address is there", async () => {
    bought(0.05);
    Object.assign(h.wallet, { synced: false, addresses: [], keys: [] });
    await tickAt(T0);
    expect(sends).toEqual([]);
    expect(config()).toMatchObject({ enabled: 1, withdraw_address: "bcrt1qnode" });
    Object.assign(h.wallet, { synced: true, addresses: ["bcrt1qnode"] });
    await tickAt(T0 + TICK);
    expect(sends).toHaveLength(1);
  });

  it("thousands of addresses, a list LND never gets through: the node learns its own wallet all the same, once, and notices a later change", async () => {
    h.wallet.addresses = null;
    await learn();
    await tickAt(T0 - DAY + TICK);
    expect(h.wallet.listed).toBe(0);
    bought(0.05);
    Object.assign(h.wallet, { pubkey: "02other", keys: [] });
    await tickAt(T0);
    expect(sends).toEqual([]);
    expect(config().paused_reason).toBe("wallet_changed");
  });

  it("LND isn't up yet: the withdrawal waits for it", async () => {
    bought(0.05);
    h.wallet.up = false;
    await tickAt(T0);
    expect(sends).toEqual([]);
    expect(config().enabled).toBe(1);
    h.wallet.up = true;
    await tickAt(T0 + TICK);
    expect(sends).toHaveLength(1);
  });

  it("changed after a stop in the middle of a withdrawal: not sent again to the old address", async () => {
    await learn();
    bought(0.05);
    await stopsAfterSending(T0);
    h.wallet.pubkey = "02other";
    await tickAt(T0 + TICK);
    expect(sends).toHaveLength(1);
    expect(failed()).toMatchObject([{ error_code: "withdraw_outcome_unknown" }]);
  });
});
