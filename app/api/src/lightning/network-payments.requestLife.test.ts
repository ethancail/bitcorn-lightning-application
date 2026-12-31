// guards: money, protocol
// A member's own request asks LND for 24 hours, not the library's 3; and the end time the
// page gives is the one inside the request itself, only while it can still be paid.

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-request-life-"));
process.env.DB_DIR = TMP;
process.env.LND_DIR = TMP;
process.env.BITCOIN_NETWORK = "regtest";
const macaroons = path.join(TMP, "data", "chain", "bitcoin", "regtest");
fs.mkdirSync(macaroons, { recursive: true });
fs.writeFileSync(path.join(TMP, "tls.cert"), "x");
fs.writeFileSync(path.join(macaroons, "admin.macaroon"), "x");
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

/** BOLT 11's own example: made 2017-06-01 10:57:38 UTC, good for 60 seconds. */
const REQUEST =
  "lnbc2500u1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpu9qrsgquk0rl77nj30yxdy8j9vdx85fkpmdla2087ne0xh8nhedh8w27kyke0lp53ut353s06fv3qfegext0eh0ymjpf39tuven09sam30g4vgpfna3rh";
const ENDS = Date.UTC(2017, 5, 1, 10, 57, 38) + 60_000;

const asked = vi.hoisted(() => [] as Array<{ expires_at?: string }>);
vi.mock("ln-service", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  authenticatedLndGrpc: () => ({ lnd: {} }),
  createInvoice: async (args: { expires_at?: string }) => { asked.push(args); return { id: "aa", request: REQUEST }; },
}));

(await import("../db/migrate")).runMigrations();
const { db } = await import("../db");
const { createPaymentInvoice, getNetworkPayments } = await import("./network-payments");

it("a request lasts 24 hours, and says until when as long as it can be paid", async () => {
  const before = Date.now();
  const made = await createPaymentInvoice(1_000);
  const life = Date.parse(asked[0].expires_at!) - before;
  expect(Math.round(life / 60_000)).toBe(24 * 60);

  expect(made.expires_at).toBe(ENDS);
  expect(getNetworkPayments()[0].expires_at).toBe(ENDS);
  db.prepare("UPDATE network_payments SET status = 'succeeded'").run();
  expect(getNetworkPayments()[0].expires_at).toBeNull();
  // One this node can't read must not take the whole list with it.
  db.prepare("UPDATE network_payments SET status = 'pending', payment_request = 'lnbc1'").run();
  expect(getNetworkPayments()[0].expires_at).toBeNull();
});
