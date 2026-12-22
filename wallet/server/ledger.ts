// The book of what BitCorn has agreed to pay for. One Durable Object for everyone: it
// answers one request at a time and each method here runs start to finish without
// waiting on anything, so two requests at once can't both take the last place.
//
// Asking costs nothing and proves nothing: anyone can name anyone's wallet. So a place is
// counted per wallet AND nonce. The network runs at most one operation for each such pair,
// and only one the wallet's own key signed, so a stranger asking a thousand times about
// your wallet takes one place, not a thousand.
import { DurableObject } from "cloudflare:workers";
import { DAY_MS, LIMITS, type Purpose } from "./limits.ts";

export interface Claim { wallet: string; nonce: string; purpose: Purpose; source: string; gwei: number }
export type Claimed = { id: number } | { refused: "limit_wallet" | "limit_new_wallets" | "limit_source" | "limit_total" };

export class Ledger extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS claim (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, wallet TEXT NOT NULL, nonce TEXT NOT NULL, purpose TEXT NOT NULL,
        gwei INTEGER NOT NULL, UNIQUE (wallet, nonce));
      CREATE TABLE IF NOT EXISTS agreed (hash TEXT PRIMARY KEY, claim INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS request (at INTEGER NOT NULL, source TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS wallet (address TEXT PRIMARY KEY, first_claim INTEGER NOT NULL, first_at INTEGER NOT NULL, source TEXT);
    `);
  }

  private count(query: string, ...args: (string | number)[]): number {
    return Number(this.ctx.storage.sql.exec<{ n: number }>(query, ...args).one().n);
  }

  /** Take a place under every limit, or none. */
  claim(c: Claim): Claimed {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const since = now - DAY_MS;
    sql.exec("DELETE FROM claim WHERE at <= ?", since);
    sql.exec("DELETE FROM agreed WHERE claim NOT IN (SELECT id FROM claim)");
    // Internet addresses are kept only while they count.
    sql.exec("DELETE FROM request WHERE at <= ?", since);
    sql.exec("UPDATE wallet SET source = NULL WHERE first_at <= ?", since);

    if (this.count("SELECT COUNT(*) AS n FROM request WHERE source = ?", c.source) >= LIMITS.requestsPerSource) return { refused: "limit_source" };
    sql.exec("INSERT INTO request (at, source) VALUES (?, ?)", now, c.source);

    // Any wallet we meet for the first time takes a new-wallet place, however it was made.
    const known = this.count("SELECT COUNT(*) AS n FROM wallet WHERE address = ?", c.wallet) > 0;
    if (!known && this.count("SELECT COUNT(*) AS n FROM wallet WHERE source = ?", c.source) >= LIMITS.newWalletsPerSource) return { refused: "limit_new_wallets" };

    // The same wallet and nonce again is the same place: only one of them can ever run.
    const mine = sql.exec<{ id: number; gwei: number }>("SELECT id, gwei FROM claim WHERE wallet = ? AND nonce = ?", c.wallet, c.nonce).toArray()[0];
    const others = mine?.id ?? -1;
    const gwei = Math.max(c.gwei, mine?.gwei ?? 0);
    if (this.count("SELECT COUNT(*) AS n FROM claim WHERE wallet = ? AND purpose = ? AND id <> ?", c.wallet, c.purpose, others) >= LIMITS.perWallet[c.purpose]) {
      return { refused: "limit_wallet" };
    }
    if (this.count("SELECT COALESCE(SUM(gwei), 0) AS n FROM claim WHERE purpose = ? AND id <> ?", c.purpose, others) + gwei > LIMITS.total[c.purpose]) {
      return { refused: "limit_total" };
    }
    const { id } = sql.exec<{ id: number }>(
      `INSERT INTO claim (at, wallet, nonce, purpose, gwei) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (wallet, nonce) DO UPDATE SET at = ?1, purpose = ?4, gwei = ?5 RETURNING id`,
      now, c.wallet, c.nonce, c.purpose, gwei,
    ).one();
    if (!known) sql.exec("INSERT INTO wallet (address, first_claim, first_at, source) VALUES (?, ?, ?, ?)", c.wallet, id, now, c.source);
    return { id };
  }

  /** The sponsor said a clear no. If it never agreed to anything for this place, nothing can be spent: give it back. */
  release(id: number): void {
    if (this.count("SELECT COUNT(*) AS n FROM agreed WHERE claim = ?", id) > 0) return;
    this.ctx.storage.sql.exec("DELETE FROM claim WHERE id = ?", id);
    this.ctx.storage.sql.exec("DELETE FROM wallet WHERE first_claim = ?", id);
  }

  /** The sponsor agreed to exactly this operation. */
  agreed(id: number, hash: string): void {
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO agreed (hash, claim) VALUES (?, ?)", hash, id);
  }

  /** Did we agree to pay for this one? */
  isAgreed(hash: string): boolean {
    return this.count("SELECT COUNT(*) AS n FROM agreed WHERE hash = ?", hash) > 0;
  }

  /** It ran, and this is what it really cost, by Coinbase's own receipt. Never more than was counted. */
  cost(hash: string, gwei: number): void {
    this.ctx.storage.sql.exec("UPDATE claim SET gwei = MIN(gwei, ?) WHERE id = (SELECT claim FROM agreed WHERE hash = ?)", gwei, hash);
  }
}
