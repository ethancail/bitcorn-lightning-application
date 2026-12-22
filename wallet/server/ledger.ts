// The book of what BitCorn has agreed to pay for. One Durable Object for everyone: it
// answers one request at a time and each method here runs start to finish without
// waiting on anything, so two requests at once can't both take the last place.
//
// Asking proves nothing: anyone can name anyone's wallet. So nothing here lets a stranger
// use up a member's day. The network runs at most one operation per wallet and nonce, and
// only one the wallet's own key signed. A place is therefore held per wallet and nonce,
// and a wallet's day is counted in nonces the network has really used.
import { DurableObject } from "cloudflare:workers";
import { DAY_MS, LIMITS, type Purpose } from "./limits.ts";

/** `nonce` is the wallet's next one, as the chain says. */
export interface Claim { wallet: string; nonce: number; purpose: Purpose; source: string; gwei: number }
export type Claimed = { id: number } | { refused: "limit_wallet" | "limit_new_wallets" | "limit_source" | "limit_total" };

export class Ledger extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS claim (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, wallet TEXT NOT NULL, nonce INTEGER NOT NULL,
        purpose TEXT NOT NULL, source TEXT NOT NULL, gwei INTEGER NOT NULL, asking INTEGER NOT NULL, UNIQUE (wallet, nonce, purpose));
      CREATE TABLE IF NOT EXISTS agreed (hash TEXT PRIMARY KEY, claim INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS request (at INTEGER NOT NULL, source TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS wallet (address TEXT PRIMARY KEY, first_claim INTEGER NOT NULL, first_at INTEGER NOT NULL, source TEXT);
    `);
  }

  private number(query: string, ...args: (string | number)[]): number {
    return Number(this.ctx.storage.sql.exec<{ n: number }>(`SELECT ${query}`, ...args).one().n);
  }

  /** Take a place under every limit, or none. */
  claim(c: Claim): Claimed {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const since = now - DAY_MS;
    // Internet addresses are kept only while they count.
    sql.exec("DELETE FROM claim WHERE at <= ?", since);
    sql.exec("DELETE FROM agreed WHERE claim NOT IN (SELECT id FROM claim)");
    sql.exec("DELETE FROM request WHERE at <= ?", since);
    sql.exec("UPDATE wallet SET source = NULL WHERE first_at <= ?", since);

    if (this.number("COUNT(*) AS n FROM request WHERE source = ?", c.source) >= LIMITS.requestsPerSource) return { refused: "limit_source" };
    sql.exec("INSERT INTO request (at, source) VALUES (?, ?)", now, c.source);

    // Any wallet we meet for the first time takes a new-wallet place, however it was made.
    const known = this.number("COUNT(*) AS n FROM wallet WHERE address = ?", c.wallet) > 0;
    if (!known && this.number("COUNT(*) AS n FROM wallet WHERE source = ?", c.source) >= LIMITS.newWalletsPerSource) return { refused: "limit_new_wallets" };

    // Nonces we agreed to pay for that are now behind the wallet: used, and only its own key can use them.
    const used = this.number("COUNT(DISTINCT nonce) AS n FROM claim WHERE wallet = ? AND nonce < ?", c.wallet, c.nonce);
    if (c.purpose !== "create" && used >= LIMITS.perWallet[c.purpose]) return { refused: "limit_wallet" };

    // The same wallet, nonce and purpose again is the same place: only one of them can ever run.
    const mine = sql.exec<{ id: number; gwei: number }>("SELECT id, gwei FROM claim WHERE wallet = ? AND nonce = ? AND purpose = ?", c.wallet, c.nonce, c.purpose).toArray()[0];
    const gwei = Math.max(c.gwei, mine?.gwei ?? 0);
    const held = (where = "", ...args: string[]) => this.number(`COALESCE(SUM(gwei), 0) AS n FROM claim WHERE purpose = ? AND id <> ?${where}`, c.purpose, mine?.id ?? 0, ...args);
    if (held(" AND source = ?", c.source) + gwei > LIMITS.total[c.purpose] * LIMITS.sharePerSource) return { refused: "limit_source" };
    if (held() + gwei > LIMITS.total[c.purpose]) return { refused: "limit_total" };

    const { id } = sql.exec<{ id: number }>(
      `INSERT INTO claim (at, wallet, nonce, purpose, source, gwei, asking) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1)
       ON CONFLICT (wallet, nonce, purpose) DO UPDATE SET at = ?1, source = ?5, gwei = ?6, asking = asking + 1 RETURNING id`,
      now, c.wallet, c.nonce, c.purpose, c.source, gwei,
    ).one();
    if (!known) sql.exec("INSERT INTO wallet (address, first_claim, first_at, source) VALUES (?, ?, ?, ?)", c.wallet, id, now, c.source);
    return { id };
  }

  /**
   * The sponsor said a clear no. Give the place back, unless someone is still asking about
   * the same one or the sponsor agreed to one before: then money can still be spent on it.
   */
  release(id: number): void {
    const sql = this.ctx.storage.sql;
    sql.exec("UPDATE claim SET asking = asking - 1 WHERE id = ?", id);
    sql.exec("DELETE FROM claim WHERE id = ?1 AND asking = 0 AND NOT EXISTS (SELECT 1 FROM agreed WHERE claim = ?1)", id);
    sql.exec("DELETE FROM wallet WHERE first_claim = ?1 AND NOT EXISTS (SELECT 1 FROM claim WHERE id = ?1)", id);
  }

  /** The sponsor agreed to exactly this operation. */
  agreed(id: number, hash: string): void {
    this.ctx.storage.sql.exec("UPDATE claim SET asking = asking - 1 WHERE id = ?", id);
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO agreed (hash, claim) VALUES (?, ?)", hash, id);
  }

  /** Did we agree to pay for this one? */
  isAgreed(hash: string): boolean {
    return this.number("COUNT(*) AS n FROM agreed WHERE hash = ?", hash) > 0;
  }

  /** It ran, and this is what it really cost, by Coinbase's own receipt. Nothing else at that nonce can run any more. */
  cost(hash: string, gwei: number): void {
    const sql = this.ctx.storage.sql;
    const ran = sql.exec<{ id: number; wallet: string; nonce: number }>("SELECT c.id, c.wallet, c.nonce FROM claim c JOIN agreed a ON a.claim = c.id WHERE a.hash = ?", hash).toArray()[0];
    if (!ran) return;
    sql.exec("UPDATE claim SET gwei = MIN(gwei, ?) WHERE id = ?", gwei, ran.id);
    sql.exec("UPDATE claim SET gwei = 0 WHERE wallet = ? AND nonce = ? AND id <> ?", ran.wallet, ran.nonce, ran.id);
  }
}
