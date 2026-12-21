// guards: trust, protocol, integrity
// Sanctions screening on the node (stablecoin/sanctions.ts): what may replace
// the last good copy of OFAC's list, what the send check and the wallet link
// answer from it, and the hit row. One refuse and one permit per rule, through
// the real handleRequest. OFAC's file is a small fixture; fetch is stubbed and
// nothing here reaches the network.

import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";
import type http from "http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-sanctions-test-"));
process.env.DB_DIR = path.join(TMP, "db");
process.env.SECRETS_DIR = path.join(TMP, "secrets");

// Mixed case, as OFAC writes them; the second carries a label other than ETH.
const LISTED = "0x1CAb8177ACe78b1B6B1c393371F4f2dCAE40CbEB";
const LISTED_USDT = "0x252A8bd2319D8a555b872990601221B3a2053BCE";
const UNLISTED = "0x" + "a1".repeat(20);
const OWN = "0x" + "b2".repeat(20);
const DAY = 24 * 60 * 60 * 1000;

const entry = (label: string, id: string) =>
  `<sdnEntry><uid>1</uid><idList><id><idType>Digital Currency Address - ${label}</idType>` +
  `<idNumber>${id}</idNumber></id></idList></sdnEntry>`;
const GOOD_XML =
  `<?xml version="1.0" standalone="yes"?><sdnList><publshInformation>` +
  `<Publish_Date>12/18/2026</Publish_Date><Record_Count>3</Record_Count></publshInformation>` +
  entry("XBT", "bc1q2c3vwu7wxq308lsun24rjlsh6ff") + entry("ETH", LISTED) + entry("USDT", LISTED_USDT) +
  `</sdnList>\n`;

/** OFAC's answer in 50-byte pieces, so tags and addresses are split across chunks. */
function ofacAnswers(xml: string) {
  const bytes = Buffer.from(xml);
  const pieces: Buffer[] = [];
  for (let i = 0; i < bytes.length; i += 50) pieces.push(bytes.subarray(i, i + 50));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, status: 200, body: (async function* () { yield* pieces; })() })),
  );
}

let handleRequest: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
let sanctions: typeof import("./stablecoin/sanctions");
let db: import("better-sqlite3").Database;
let logged: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  logged = vi.spyOn(console, "error").mockImplementation(() => {});
  ({ handleRequest } = await import("./index"));
  sanctions = await import("./stablecoin/sanctions");
  (await import("./db/migrate")).runMigrations();
  ({ db } = await import("./db"));
  db.prepare(
    `INSERT OR REPLACE INTO lnd_node_info (id, pubkey, network, node_role, updated_at)
     VALUES (1, ?, 'regtest', 'member', 0)`,
  ).run("02" + "cd".repeat(32));
});

afterAll(() => vi.unstubAllGlobals());

beforeEach(() => {
  logged.mockClear();
  ofacAnswers(""); // a check without a usable list starts a read
  db.exec("DELETE FROM sanctions_list; DELETE FROM sanctions_hit; DELETE FROM siwe_challenge_nonce;");
});

const storeList = (ageMs: number) =>
  sanctions.storeSanctionsList(
    { addresses: [LISTED.toLowerCase()], publishDate: "12/18/2026" },
    Date.now() - ageMs,
  );
const storedList = () => db.prepare("SELECT * FROM sanctions_list").all();
const hits = () => db.prepare("SELECT address, role, context, amount_units, list_publish_date FROM sanctions_hit").all();

function post(url: string, body: unknown): Promise<{ status: number; body: any }> {
  const stream = new PassThrough();
  const req = Object.assign(stream, {
    method: "POST",
    url,
    headers: { host: "192.168.1.5:3101", origin: "http://192.168.1.5:3200", "content-type": "application/json" },
    socket: { remoteAddress: "127.0.0.1" },
  }) as unknown as http.IncomingMessage;
  return new Promise((resolve, reject) => {
    let status = 0;
    const res = {
      setHeader() {},
      getHeader() {},
      writeHead(s: number) { status = s; return res; },
      end(c?: any) { resolve({ status, body: c ? JSON.parse(c.toString()) : null }); },
    } as unknown as http.ServerResponse;
    handleRequest(req, res).catch(reject);
    setImmediate(() => stream.end(JSON.stringify(body)));
  });
}
const screen = (recipient: string) =>
  post("/api/stablecoin/screen", { recipient_address: recipient, sender_address: OWN, amount_units: "5000000" });
const challenge = (wallet: string) => post("/api/stablecoin/wallet/challenge", { wallet_address: wallet });

describe("what may replace the last good copy", () => {
  it.each([
    ["an empty file", ""],
    ["no publish date", GOOD_XML.replace(/<Publish_Date>.*<\/Publish_Date>/, "")],
    ["no 0x addresses", GOOD_XML.replace(/0x/g, "1x")],
    ["a download cut off after the first listed address", GOOD_XML.slice(0, GOOD_XML.indexOf(LISTED) + 60)],
    ["fewer entries than OFAC says", GOOD_XML.replace(entry("USDT", LISTED_USDT), "")],
  ])("refuse: %s keeps the copy and its age, and is logged as an error", async (_name, xml) => {
    storeList(3 * DAY);
    const before = storedList();
    ofacAnswers(xml);
    await sanctions.refreshSanctionsList();
    expect(storedList()).toEqual(before);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("NOT updated"));
  });

  it("permit: a complete file replaces it, with every 0x address whatever its currency label", async () => {
    storeList(3 * DAY);
    ofacAnswers(GOOD_XML);
    await sanctions.refreshSanctionsList();
    expect(storedList()).toEqual([
      {
        id: 1,
        addresses_json: JSON.stringify([LISTED.toLowerCase(), LISTED_USDT.toLowerCase()]),
        publish_date: "12/18/2026",
        checked_at: expect.any(Number),
      },
    ]);
  });
});

describe("the check before a send", () => {
  it("refuse: a listed recipient in mixed case, with one hit row", async () => {
    storeList(0);
    expect((await screen(LISTED)).body).toEqual({ result: "listed", listed: "recipient" });
    expect(hits()).toEqual([
      {
        address: LISTED.toLowerCase(),
        role: "recipient",
        context: "send",
        amount_units: "5000000",
        list_publish_date: "12/18/2026",
      },
    ]);
  });

  it("refuse: a list last read over 7 days ago does not clear an unlisted address", async () => {
    storeList(7 * DAY + 60_000);
    expect((await screen(UNLISTED)).body).toEqual({ result: "unavailable", listed: null });
  });

  it("permit: an unlisted address on a 6-day-old copy, with no row", async () => {
    storeList(6 * DAY);
    expect((await screen(UNLISTED)).body).toEqual({ result: "clear", listed: null });
    expect(hits()).toEqual([]);
  });
});

describe("linking a wallet", () => {
  const nonces = () => db.prepare("SELECT wallet_address FROM siwe_challenge_nonce").all();

  it("refuse: a listed wallet gets no challenge to sign", async () => {
    storeList(0);
    const r = await challenge(LISTED);
    expect(r.status).toBe(403);
    expect(r.body.error).toBe("wallet_sanctioned");
    expect(r.body.message).toBeUndefined();
    expect(nonces()).toEqual([]);
  });

  it("permit: an unlisted wallet gets one", async () => {
    storeList(0);
    expect((await challenge(UNLISTED)).status).toBe(200);
    expect(nonces()).toEqual([{ wallet_address: UNLISTED }]);
  });
});
