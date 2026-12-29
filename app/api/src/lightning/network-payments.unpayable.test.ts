// guards: money, consent-text
// A payment request without an amount, or one that has expired: refused with a
// sentence when it is read and again when it is paid, before LND and without a row.

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-unpayable-"));
process.env.DB_DIR = TMP;
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const ln = vi.hoisted(() => ({ decoded: {} as any, pay: vi.fn(async () => ({ id: "aa", tokens: 1, fee: 0 })) }));
vi.mock("ln-service", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  decodePaymentRequest: async () => ln.decoded,
  payViaPaymentRequest: ln.pay,
}));
vi.mock("./lnd", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lnd")>()),
  getLndClient: () => ({ lnd: {} }),
}));

(await import("../db/migrate")).runMigrations();
const { db } = await import("../db");
const { decodeInvoice, payNetworkInvoice } = await import("./network-payments");

const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const request = (over: Record<string, unknown> = {}) =>
  ({ id: "aa".repeat(32), destination: "03" + "cd".repeat(32), tokens: 1_000, mtokens: "1000000", expires_at: at(60_000), ...over });

beforeEach(() => { ln.pay.mockClear(); });

describe.each([
  ["no amount", { tokens: 0, mtokens: "0" }, /doesn't say how much/],
  ["expired", { expires_at: at(-1_000) }, /has expired/],
])("%s", (_name, over, sentence) => {
  it.each([["read", decodeInvoice], ["paid", payNetworkInvoice]] as const)("refused when %s", async (_when, call) => {
    ln.decoded = request(over);
    await expect(call("lnbcrt1")).rejects.toMatchObject({ name: "SendRefused", message: expect.stringMatching(sentence) });
    expect(ln.pay).not.toHaveBeenCalled();
    expect(db.prepare("SELECT COUNT(*) AS n FROM network_payments").get()).toEqual({ n: 0 });
  });
});

it("one with an amount and time left is read, and so is one without an expiry", async () => {
  ln.decoded = request();
  expect(await decodeInvoice("lnbcrt1")).toMatchObject({ tokens: 1_000 });
  ln.decoded = request({ expires_at: undefined });
  expect(await decodeInvoice("lnbcrt1")).toMatchObject({ tokens: 1_000 });
});
