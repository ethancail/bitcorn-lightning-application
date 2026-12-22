// The book of what BitCorn has agreed to pay for. One Durable Object for everyone: it
// answers one request at a time and each method here runs start to finish without
// waiting on anything, so two requests at once can't both take the last place.
import { DurableObject } from "cloudflare:workers";
import { DAY_MS, LIMITS, type Limits, type Purpose } from "./limits.ts";

export interface Claim { wallet: string; purpose: Purpose; source: string; gwei: number }
export type Claimed = { id: number } | { refused: "limit_wallet" | "limit_new_wallets" | "limit_total" };

export class Ledger extends DurableObject {
  protected limits: Limits = LIMITS;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS claim (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, wallet TEXT NOT NULL, purpose TEXT NOT NULL,
        gwei INTEGER NOT NULL, hash TEXT);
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
    // An internet address is kept only while it counts.
    sql.exec("UPDATE wallet SET source = NULL WHERE first_at <= ?", since);

    // Any wallet we meet for the first time takes a new-wallet place, however it was made.
    const known = this.count("SELECT COUNT(*) AS n FROM wallet WHERE address = ?", c.wallet) > 0;
    if (!known && this.count("SELECT COUNT(*) AS n FROM wallet WHERE source = ?", c.source) >= this.limits.newWalletsPerSource) {
      return { refused: "limit_new_wallets" };
    }
    if (this.count("SELECT COUNT(*) AS n FROM claim WHERE wallet = ? AND purpose = ?", c.wallet, c.purpose) >= this.limits.perWallet[c.purpose]) {
      return { refused: "limit_wallet" };
    }
    if (this.count("SELECT COALESCE(SUM(gwei), 0) AS n FROM claim WHERE purpose = ?", c.purpose) + c.gwei > this.limits.total[c.purpose]) {
      return { refused: "limit_total" };
    }
    const { id } = sql.exec<{ id: number }>("INSERT INTO claim (at, wallet, purpose, gwei) VALUES (?, ?, ?, ?) RETURNING id", now, c.wallet, c.purpose, c.gwei).one();
    if (!known) sql.exec("INSERT INTO wallet (address, first_claim, first_at, source) VALUES (?, ?, ?, ?)", c.wallet, id, now, c.source);
    return { id };
  }

  /** The sponsor said a clear no, so nothing can be spent: give the place back. */
  release(id: number): void {
    this.ctx.storage.sql.exec("DELETE FROM claim WHERE id = ?", id);
    this.ctx.storage.sql.exec("DELETE FROM wallet WHERE first_claim = ?", id);
  }

  /** The sponsor agreed to exactly this operation. */
  agreed(id: number, hash: string): void {
    this.ctx.storage.sql.exec("UPDATE claim SET hash = ? WHERE id = ?", hash, id);
  }

  /** Did we agree to pay for this one? */
  isAgreed(hash: string): boolean {
    return this.count("SELECT COUNT(*) AS n FROM claim WHERE hash = ?", hash) > 0;
  }
}
