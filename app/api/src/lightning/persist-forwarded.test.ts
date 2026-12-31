// guards: integrity
// Reading only the new forwards never loses one: the walk starts before the
// newest stored forward, and a wrong future date does not move it past the rest.
// catches: a disk that fills halfway through a page, after which the page's older fees are never read again

import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, expect, it, vi } from "vitest";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bitcorn-forwards-"));
process.env.DB_DIR = TMP;
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

/** LND's forwarding log, answered as ln-service does: a page at a time between the dates. */
const lnd = vi.hoisted(() => ({ log: [] as Array<{ at: number; fee: number }>, given: 0, page: 2 }));
vi.mock("./lnd", () => ({
  isLndAvailable: () => true,
  getLndForwards: async (o: { after?: string; before?: string; token?: string }) => {
    const { after, before, offset } = o.token ? JSON.parse(o.token) : { ...o, offset: 0 };
    const page = lnd.log
      .filter((f) => (!after || f.at >= Date.parse(after)) && (!before || f.at <= Date.parse(before)))
      .slice(offset, offset + lnd.page);
    lnd.given += page.length;
    return {
      forwards: page.map((f) => ({
        created_at: new Date(f.at).toISOString(), fee: f.fee, tokens: 1_000, incoming_channel: "1x1x1", outgoing_channel: "2x2x2",
      })),
      next: page.length ? JSON.stringify({ after, before, offset: offset + page.length }) : undefined,
    };
  },
}));

(await import("../db/migrate")).runMigrations();
const { db } = await import("../db");
const { syncForwardingHistory } = await import("./persist-forwarded");
const income = () => (db.prepare("SELECT SUM(fee) AS v FROM payments_forwarded").get() as { v: number }).v;

it("a later round reads only what is new, and misses nothing", async () => {
  const now = Date.now();
  const day = 86_400_000;
  lnd.log = [5, 4, 3, 2, 1].map((days) => ({ at: now - days * day, fee: 10 }));
  await syncForwardingHistory();
  expect(income()).toBe(50);

  // A forward dated next year, from a moment the clock was wrong.
  db.prepare("INSERT INTO payments_forwarded (incoming_channel, outgoing_channel, tokens, fee, created_at) VALUES ('1x1x1','2x2x2',1000,0,?)")
    .run(now + 365 * day);
  // One that LND wrote down late, just before the newest one stored, and a new one.
  lnd.log.splice(4, 0, { at: now - day - 60_000, fee: 3 });
  lnd.log.push({ at: now - 5_000, fee: 7 });
  lnd.given = 0;
  await syncForwardingHistory();
  expect(income()).toBe(60);
  expect(lnd.given).toBe(3);
});

it("when SQLite undoes a page halfway, nothing later is stored without what was before it", async () => {
  db.exec("DELETE FROM payments_forwarded");
  // What SQLite does when the disk is full: it ends the whole transaction.
  db.exec("CREATE TEMP TRIGGER full BEFORE INSERT ON payments_forwarded WHEN NEW.fee = 7 BEGIN SELECT RAISE(ROLLBACK, 'full'); END");
  const day = 86_400_000;
  lnd.page = 3;
  lnd.log = [{ at: Date.now() - 3 * day, fee: 5 }, { at: Date.now() - 2 * day, fee: 7 }, { at: Date.now() - day, fee: 11 }];
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(syncForwardingHistory()).rejects.toThrow();
  quiet.mockRestore();

  db.exec("DROP TRIGGER full");
  await syncForwardingHistory();
  expect(income()).toBe(23);
});
