// Keeps the last good copy of OFAC's list. Read on a timer (wrangler.toml), and again
// when someone asks and there is no usable copy.
import { DurableObject } from "cloudflare:workers";
import { OFAC_URL, readSdnFile, screen, type Screened, type StoredList } from "./sanctions-list.ts";

const RETRY_MS = 2 * 60 * 1000;

export class Sanctions extends DurableObject {
  private reading: Promise<void> | null = null;
  private lastTry = 0;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS list (id INTEGER PRIMARY KEY CHECK (id = 1), addresses TEXT NOT NULL, checked_at INTEGER NOT NULL, etag TEXT)");
  }

  private stored(): (StoredList & { etag: string | null }) | null {
    const row = this.ctx.storage.sql.exec<{ addresses: string; checked_at: number; etag: string | null }>("SELECT * FROM list").toArray()[0];
    return row ? { addresses: JSON.parse(row.addresses), checkedAt: row.checked_at, etag: row.etag } : null;
  }

  screen(own: string, recipient: string | null): Screened {
    const answer = screen(this.stored(), Date.now(), own, recipient);
    if (answer === "list_unavailable" && Date.now() - this.lastTry > RETRY_MS) this.ctx.waitUntil(this.refresh());
    return answer;
  }

  /** One read of the file. Never throws; a failure keeps the last good copy. */
  refresh(): Promise<void> {
    this.reading ??= this.read()
      .catch((err) => console.error(`[sanctions] list NOT updated: ${(err as Error).message}`))
      .finally(() => { this.reading = null; });
    return this.reading;
  }

  private async read(): Promise<void> {
    this.lastTry = Date.now();
    const etag = this.stored()?.etag;
    const r = await fetch(OFAC_URL, { headers: etag ? { "if-none-match": etag } : {} });
    if (r.status === 304 && etag) {
      this.ctx.storage.sql.exec("UPDATE list SET checked_at = ?", Date.now());
      return;
    }
    if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
    const addresses = await readSdnFile(r.body);
    this.ctx.storage.sql.exec(
      "INSERT INTO list (id, addresses, checked_at, etag) VALUES (1, ?1, ?2, ?3) ON CONFLICT (id) DO UPDATE SET addresses = ?1, checked_at = ?2, etag = ?3",
      JSON.stringify(addresses), Date.now(), r.headers.get("etag"),
    );
    console.log(`[sanctions] list read: ${addresses.length} addresses`);
  }
}
