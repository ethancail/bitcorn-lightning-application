// The book of what BitCorn has agreed to pay for. One Durable Object for everyone: it
// answers one request at a time and each method here runs start to finish without
// waiting on anything, so two requests at once can't both take the last place.
//
// Asking proves nothing: anyone can name anyone's wallet. So nothing here lets a stranger
// use up a member's day. The network runs at most one operation per wallet and nonce, and
// only one the wallet's own key signed. A place is therefore held per wallet and nonce,
// and a wallet's day is counted in nonces the network has really used.
//
// Nor is a place kept for someone who only asked. Coinbase's yes ends after two minutes.
// Once it has, and the network's record doesn't hold that operation, it can never run,
// whoever has it: the place is given back. The book does that by itself, on a timer (alarm),
// whoever asks next or doesn't, and whatever else is in the book.
import { DurableObject } from "cloudflare:workers";
import { DAY_MS, LIMITS, type Counted, type Purpose } from "./limits.ts";
import { blockAt, whatRan, type Place } from "./record.ts";
import { baseNode, type Chain } from "./upstream.ts";

/** One internet connection, and the two blocks of addresses around it. */
export type Source = [string, string, string];
/** `nonce` is the wallet's next one, as the chain says. */
export interface Claim { wallet: string; nonce: number; purpose: Purpose; source: Source; gwei: number }
export type Claimed = { id: number } | { refused: "limit_wallet" | "limit_new_wallets" | "limit_source" | "limit_total" };
/** An operation we agreed to. `block` and `until` (in seconds) are as in protocol.ts. */
export interface Agreed { hash: string; block: string; until: number }

const COLUMNS = ["source0", "source1", "source2"] as const;
/** Clocks differ a little, and a node can be a little behind. */
const MARGIN_SECONDS = 60;
const HOUR_MS = 60 * 60 * 1000;
/** Places looked at in one go. Each takes at most 3 calls to the Base node, after 1 for the newest block: 37, and Cloudflare's free plan allows 50. */
const AT_ONCE = 12;
const RETRY_SECONDS = 60;
const seconds = () => Math.floor(Date.now() / 1000);

export class Ledger extends DurableObject {
  private readonly chain: Chain;
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.chain = baseNode(env as { RPC_URL?: string });
    // `asking`: requests Coinbase hasn't answered yet. `look`: when to see what became of the place, in seconds, or 0: there is
    // nothing to see. `searched`: the blocks before this one hold nothing. `until`: when Coinbase's yes ends.
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS claim (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, wallet TEXT NOT NULL, nonce INTEGER NOT NULL,
        purpose TEXT NOT NULL, source0 TEXT NOT NULL, source1 TEXT NOT NULL, source2 TEXT NOT NULL, gwei INTEGER NOT NULL, asking INTEGER NOT NULL,
        look INTEGER NOT NULL DEFAULT 0, searched INTEGER NOT NULL DEFAULT 0, UNIQUE (wallet, nonce, purpose));
      CREATE TABLE IF NOT EXISTS agreed (hash TEXT PRIMARY KEY, claim INTEGER NOT NULL, block INTEGER NOT NULL, until INTEGER NOT NULL, sends INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS used (hour INTEGER NOT NULL, what TEXT NOT NULL, n INTEGER NOT NULL, source0 TEXT NOT NULL, source1 TEXT NOT NULL, source2 TEXT NOT NULL,
        PRIMARY KEY (hour, what, source0));
      CREATE TABLE IF NOT EXISTS wallet (address TEXT PRIMARY KEY, first_claim INTEGER NOT NULL, first_at INTEGER NOT NULL, source0 TEXT, source1 TEXT, source2 TEXT);
    `);
  }

  private number(query: string, ...args: (string | number)[]): number {
    return Number(this.ctx.storage.sql.exec<{ n: number }>(`SELECT ${query}`, ...args).one().n);
  }

  /** Forget what no longer counts: places after a day, internet addresses after an hour, unless a place still has them. */
  private forget(now: number): void {
    const sql = this.ctx.storage.sql;
    const since = now - DAY_MS;
    sql.exec("DELETE FROM claim WHERE at <= ?", since);
    sql.exec("DELETE FROM agreed WHERE claim NOT IN (SELECT id FROM claim)");
    sql.exec("DELETE FROM used WHERE hour <> ?", now - (now % HOUR_MS));
    sql.exec("UPDATE wallet SET source0 = NULL, source1 = NULL, source2 = NULL WHERE first_at <= ?", now - HOUR_MS);
  }

  /** Count `n` calls before they are made. False: that would be too many this hour for this connection or a block around it, so none may be made. */
  use(source: Source, what: Counted, n: number): boolean {
    const now = Date.now();
    this.forget(now);
    const over = LIMITS.perSource.some((limit, i) =>
      this.number(`COALESCE(SUM(n), 0) AS n FROM used WHERE what = ? AND ${COLUMNS[i]} = ?`, what, source[i]) + n > limit[what]);
    if (!over) this.count(what, n, source);
    return !over;
  }
  private count(what: Counted | "own", n: number, source: Source): void {
    this.ctx.storage.sql.exec("INSERT INTO used (hour, what, n, source0, source1, source2) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET n = n + excluded.n",
      Date.now() - (Date.now() % HOUR_MS), what, n, ...source);
  }
  /** The room one wallet we know has of its own, for getting back into it. No neighbour of its member can use it up, but it is for calls only: `claim` still holds it to the connection's share. */
  useOwn(wallet: string, n: number): boolean {
    this.forget(Date.now());
    const room = this.number("COUNT(*) AS n FROM wallet WHERE address = ?", wallet) > 0
      && this.number("COALESCE(SUM(n), 0) AS n FROM used WHERE what = 'own' AND source0 = ?", wallet) + n <= LIMITS.ownRecoveries;
    if (room) this.count("own", n, [wallet, wallet, wallet]);
    return room;
  }

  /** Take a place under every limit, or none. */
  claim(c: Claim): Claimed {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    this.forget(now);

    // A wallet we meet for the first time takes a new-wallet place, however it was made.
    const known = this.number("COUNT(*) AS n FROM wallet WHERE address = ?", c.wallet) > 0;
    if (!known && LIMITS.perSource.some(({ newWallets }, i) => this.number(`COUNT(*) AS n FROM wallet WHERE ${COLUMNS[i]} = ?`, c.source[i]) >= newWallets)) return { refused: "limit_new_wallets" };

    // Nonces we agreed to pay for that are now behind the wallet: used, and only its own key can use them.
    const used = this.number("COUNT(DISTINCT nonce) AS n FROM claim WHERE wallet = ? AND nonce < ?", c.wallet, c.nonce);
    if (c.purpose !== "create" && used >= LIMITS.perWallet[c.purpose]) return { refused: "limit_wallet" };

    // The same wallet, nonce and purpose again is the same place: only one of them can ever run.
    const mine = sql.exec<{ id: number; gwei: number }>("SELECT id, gwei FROM claim WHERE wallet = ? AND nonce = ? AND purpose = ?", c.wallet, c.nonce, c.purpose).toArray()[0];
    const gwei = Math.max(c.gwei, mine?.gwei ?? 0);
    const held = (where = "", ...args: string[]) => this.number(`COALESCE(SUM(gwei), 0) AS n FROM claim WHERE purpose = ? AND id <> ?${where}`, c.purpose, mine?.id ?? 0, ...args);
    if (LIMITS.perSource.some(({ share }, i) => held(` AND ${COLUMNS[i]} = ?`, c.source[i]) + gwei > LIMITS.total[c.purpose] * share)) return { refused: "limit_source" };
    if (held() + gwei > LIMITS.total[c.purpose]) return { refused: "limit_total" };

    const { id } = sql.exec<{ id: number }>(
      `INSERT INTO claim (at, wallet, nonce, purpose, gwei, asking, source0, source1, source2) VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7, ?8)
       ON CONFLICT (wallet, nonce, purpose) DO UPDATE SET at = ?1, gwei = ?5, asking = asking + 1, source0 = ?6, source1 = ?7, source2 = ?8 RETURNING id`,
      now, c.wallet, c.nonce, c.purpose, gwei, ...c.source,
    ).one();
    // The nonce is still free, so what we agreed to there before, and has ended, never ran.
    this.forgetEnded(id, seconds());
    if (!known) sql.exec("INSERT INTO wallet (address, first_claim, first_at, source0, source1, source2) VALUES (?, ?, ?, ?, ?, ?)", c.wallet, id, now, ...c.source);
    return { id };
  }

  /** Drop a place nothing hangs on any more: nobody is asking about it, and the sponsor's yes was never given, or can't be used. */
  private drop(id: number): void {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM claim WHERE id = ?1 AND asking = 0 AND NOT EXISTS (SELECT 1 FROM agreed WHERE claim = ?1)", id);
    // And with it a wallet we only met there, unless it holds another place: then it was met at that one.
    sql.exec(`UPDATE wallet SET first_claim = (SELECT MIN(id) FROM claim WHERE wallet = address) WHERE first_claim = ?1
      AND NOT EXISTS (SELECT 1 FROM claim WHERE id = ?1) AND EXISTS (SELECT 1 FROM claim WHERE wallet = address)`, id);
    sql.exec("DELETE FROM wallet WHERE first_claim = ?1 AND NOT EXISTS (SELECT 1 FROM claim WHERE id = ?1)", id);
  }

  /**
   * The sponsor said a clear no. Give the place back, unless someone is still asking about
   * the same one or the sponsor agreed to one before: then money can still be spent on it.
   */
  release(id: number): void {
    this.ctx.storage.sql.exec("UPDATE claim SET asking = asking - 1 WHERE id = ?", id);
    this.drop(id);
  }

  /** The sponsor agreed to exactly this operation. When its yes can't be read for an end (`until` 0), the place is kept the whole day. */
  agreed(id: number, { hash, block, until }: Agreed): void {
    const sql = this.ctx.storage.sql;
    sql.exec("UPDATE claim SET asking = asking - 1 WHERE id = ?", id);
    sql.exec("INSERT OR IGNORE INTO agreed (hash, claim, block, until) VALUES (?, ?, ?, ?)", hash, id, Number(block), until || seconds() + DAY_MS / 1000);
    this.lookAt(id, 0);
    this.wake();
  }

  /** May this one go to the bundler, and is it one we agreed to? Counted before it goes. */
  maySend(hash: string): "yes" | "not agreed" | "often enough" {
    if (!this.number("COUNT(*) AS n FROM agreed WHERE hash = ?", hash)) return "not agreed";
    return this.ctx.storage.sql.exec("UPDATE agreed SET sends = sends + 1 WHERE hash = ? AND sends < ? RETURNING sends", hash, LIMITS.sendsPerOperation).toArray().length ? "yes" : "often enough";
  }

  // ── Giving places back ─────────────────────────────────────────────────
  /** Look at this place at `when`, but not before the last yes on it has ended. With no yes left there is nothing to look for. */
  private lookAt(id: number, when: number): void {
    this.ctx.storage.sql.exec("UPDATE claim SET look = COALESCE((SELECT MAX(?2, MAX(until) + ?3) FROM agreed WHERE claim = ?1), 0) WHERE id = ?1", id, when, MARGIN_SECONDS);
  }
  private forgetEnded(id: number, now: number): void {
    this.ctx.storage.sql.exec("DELETE FROM agreed WHERE claim = ? AND until <= ?", id, now - MARGIN_SECONDS);
    this.lookAt(id, 0);
  }
  private wake(): void {
    const next = this.number("COALESCE(MIN(look), 0) AS n FROM claim WHERE look > 0");
    if (next) void this.ctx.storage.setAlarm(Math.max(next * 1000, Date.now() + 1000));
  }

  /** The places due, those waiting longest first: a full pot, or one that is hard to settle, never holds up another. */
  private due(now: number): Place[] {
    return this.ctx.storage.sql.exec<Record<string, SqlStorageValue>>(
      `SELECT c.id, c.wallet, c.nonce, MAX(c.searched, MIN(a.block)) AS "from", MAX(a.until) AS until FROM claim c JOIN agreed a ON a.claim = c.id
       WHERE c.look > 0 AND c.look <= ? GROUP BY c.id ORDER BY c.look, c.id LIMIT ?`, now, AT_ONCE,
    ).toArray() as unknown as Place[];
  }

  /** See what became of the places whose yes has ended, and give back those nobody used. */
  async alarm(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const now = seconds();
    this.forget(Date.now());
    const places = this.due(now);
    // No answer: this place later, the others now.
    const head = places.length ? await blockAt(this.chain, "latest").catch(() => null) : null;
    const seen = await Promise.all(places.map((p) => (head ? whatRan(p, head, this.chain).catch(() => null) : null)));
    for (const [i, { id }] of places.entries()) {
      const s = seen[i];
      if (s === null) this.lookAt(id, now + RETRY_SECONDS);
      else if (s !== "nothing" && "from" in s) {
        sql.exec("UPDATE claim SET searched = ? WHERE id = ?", s.from, id);
        this.lookAt(id, now + 1);
      } else if (s !== "nothing" && this.number("COUNT(*) AS n FROM agreed WHERE hash = ?", s.hash)) this.cost(s.hash, s.gwei);
      else {
        // Not ours, or nothing at all. Only what had ended when we looked: a new request may be using the place again.
        this.forgetEnded(id, now);
        this.drop(id);
      }
    }
    this.wake();
  }

  /** It ran, and this is what it really cost, by the network's own record. Nothing else at that nonce can run any more. */
  cost(hash: string, gwei: number): void {
    const sql = this.ctx.storage.sql;
    const ran = sql.exec<{ id: number; wallet: string; nonce: number }>("SELECT c.id, c.wallet, c.nonce FROM claim c JOIN agreed a ON a.claim = c.id WHERE a.hash = ?", hash).toArray()[0];
    if (!ran) return;
    sql.exec("UPDATE claim SET look = 0 WHERE wallet = ? AND nonce = ?", ran.wallet, ran.nonce);
    sql.exec("UPDATE claim SET gwei = MIN(gwei, ?) WHERE id = ?", gwei, ran.id);
    sql.exec("UPDATE claim SET gwei = 0 WHERE wallet = ? AND nonce = ? AND id <> ?", ran.wallet, ran.nonce, ran.id);
  }
}
