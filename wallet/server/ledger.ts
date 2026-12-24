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
// Once it has, and the wallet's nonce hasn't moved, that operation can never run, whoever
// holds it: the place is given back (relay.ts asks the chain, this only keeps the book).
import { DurableObject } from "cloudflare:workers";
import { DAY_MS, LIMITS, type Counted, type Purpose } from "./limits.ts";

/** One internet connection, and the two blocks of addresses around it. */
export type Source = [string, string, string];
/** `nonce` is the wallet's next one, as the chain says. */
export interface Claim { wallet: string; nonce: number; purpose: Purpose; source: Source; gwei: number }
export type Claimed = { id: number } | { refused: "limit_wallet" | "limit_new_wallets" | "limit_source" | "limit_total" };
/** A place whose sponsor's yes has ended. */
export interface Ended { id: number; wallet: string; nonce: number; until: number }

const COLUMNS = ["source0", "source1", "source2"] as const;
/** For places we can't say the end of: kept for the whole day. */
const NO_END = Number.MAX_SAFE_INTEGER;
/** Clocks differ a little, and a node can be a little behind. */
const MARGIN_MS = 60_000;
const HOUR_MS = 60 * 60 * 1000;

export class Ledger extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    // `asking`: requests Coinbase hasn't answered yet. `until`: when the last yes it gave for this place ends, in milliseconds.
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS claim (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, wallet TEXT NOT NULL, nonce INTEGER NOT NULL,
        purpose TEXT NOT NULL, source0 TEXT NOT NULL, source1 TEXT NOT NULL, source2 TEXT NOT NULL, gwei INTEGER NOT NULL, asking INTEGER NOT NULL,
        until INTEGER NOT NULL DEFAULT 0, UNIQUE (wallet, nonce, purpose));
      CREATE TABLE IF NOT EXISTS agreed (hash TEXT PRIMARY KEY, claim INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS used (hour INTEGER NOT NULL, what TEXT NOT NULL, n INTEGER NOT NULL, source0 TEXT NOT NULL, source1 TEXT NOT NULL, source2 TEXT NOT NULL,
        PRIMARY KEY (hour, what, source0));
      CREATE TABLE IF NOT EXISTS wallet (address TEXT PRIMARY KEY, first_claim INTEGER NOT NULL, first_at INTEGER NOT NULL, source0 TEXT, source1 TEXT, source2 TEXT);
    `);
  }

  private number(query: string, ...args: (string | number)[]): number {
    return Number(this.ctx.storage.sql.exec<{ n: number }>(`SELECT ${query}`, ...args).one().n);
  }

  /** Forget what is over a day old. Internet addresses are kept only while they count. */
  private forget(now: number): void {
    const sql = this.ctx.storage.sql;
    const since = now - DAY_MS;
    sql.exec("DELETE FROM claim WHERE at <= ?", since);
    sql.exec("DELETE FROM agreed WHERE claim NOT IN (SELECT id FROM claim)");
    sql.exec("DELETE FROM used WHERE hour <= ?", since - HOUR_MS); // the whole hour is over a day old
    sql.exec("UPDATE wallet SET source0 = NULL, source1 = NULL, source2 = NULL WHERE first_at <= ?", since);
  }

  /** Count `n` calls before they are made. False: that would be too many for this connection or a block around it, so none may be made. */
  use(source: Source, what: Counted, n: number): boolean {
    const now = Date.now();
    this.forget(now);
    const over = LIMITS.perSource.some((limit, i) =>
      this.number(`COALESCE(SUM(n), 0) AS n FROM used WHERE what = ? AND ${COLUMNS[i]} = ?`, what, source[i]) + n > limit[what]);
    if (!over) this.ctx.storage.sql.exec("INSERT INTO used (hour, what, n, source0, source1, source2) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET n = n + excluded.n",
      now - (now % HOUR_MS), what, n, ...source);
    return !over;
  }

  /** Take a place under every limit, or none. */
  claim(c: Claim): Claimed {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    this.forget(now);

    // Any wallet we meet for the first time takes a new-wallet place, however it was made.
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
    if (!known) sql.exec("INSERT INTO wallet (address, first_claim, first_at, source0, source1, source2) VALUES (?, ?, ?, ?, ?, ?)", c.wallet, id, now, ...c.source);
    return { id };
  }

  /** Forget a wallet we only met through a place that was given back. */
  private unmeet(id: number): void {
    this.ctx.storage.sql.exec("DELETE FROM wallet WHERE first_claim = ?1 AND NOT EXISTS (SELECT 1 FROM claim WHERE id = ?1)", id);
  }

  /**
   * The sponsor said a clear no. Give the place back, unless someone is still asking about
   * the same one or the sponsor agreed to one before: then money can still be spent on it.
   */
  release(id: number): void {
    const sql = this.ctx.storage.sql;
    sql.exec("UPDATE claim SET asking = asking - 1 WHERE id = ?", id);
    sql.exec("DELETE FROM claim WHERE id = ?1 AND asking = 0 AND NOT EXISTS (SELECT 1 FROM agreed WHERE claim = ?1)", id);
    this.unmeet(id);
  }

  /** The sponsor agreed to exactly this operation. `until`: when its yes ends, in seconds; 0: not known. */
  agreed(id: number, hash: string, until: number): void {
    this.ctx.storage.sql.exec("UPDATE claim SET asking = asking - 1, until = MAX(until, ?) WHERE id = ?", until ? until * 1000 : NO_END, id);
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO agreed (hash, claim) VALUES (?, ?)", hash, id);
  }

  /** Places nobody can use any more, unless they already did: those of the one asking first, then the oldest. Silence from Coinbase leaves `asking` up, so such a place is never here. */
  ended(source: Source): Ended[] {
    return this.ctx.storage.sql.exec<Ended & Record<string, SqlStorageValue>>(
      `SELECT id, wallet, nonce, until FROM claim WHERE asking = 0 AND until > 0 AND until <= ?
       ORDER BY source0 = ? DESC, source1 = ? DESC, source2 = ? DESC, at LIMIT 25`, Date.now() - MARGIN_MS, ...source,
    ).toArray();
  }
  /** What the chain said about them. Not run: the place is free, unless it was taken again meanwhile. Run: it keeps its count, and isn't looked at again. */
  settle(places: (Ended & { ran: boolean })[]): void {
    const sql = this.ctx.storage.sql;
    for (const { id, until, ran } of places) {
      if (ran) sql.exec("UPDATE claim SET until = ? WHERE id = ? AND until = ?", NO_END, id, until);
      else sql.exec("DELETE FROM claim WHERE id = ? AND until = ? AND asking = 0", id, until);
      this.unmeet(id);
    }
  }

  /** Did we agree to pay for this one? */
  isAgreed(hash: string): boolean {
    return this.number("COUNT(*) AS n FROM agreed WHERE hash = ?", hash) > 0;
  }

  /** It ran, and this is what it really cost, by the network's own record. Nothing else at that nonce can run any more. */
  cost(hash: string, gwei: number): void {
    const sql = this.ctx.storage.sql;
    const ran = sql.exec<{ id: number; wallet: string; nonce: number }>("SELECT c.id, c.wallet, c.nonce FROM claim c JOIN agreed a ON a.claim = c.id WHERE a.hash = ?", hash).toArray()[0];
    if (!ran) return;
    sql.exec("UPDATE claim SET gwei = MIN(gwei, ?) WHERE id = ?", gwei, ran.id);
    sql.exec("UPDATE claim SET gwei = 0 WHERE wallet = ? AND nonce = ? AND id <> ?", ran.wallet, ran.nonce, ran.id);
  }
}
