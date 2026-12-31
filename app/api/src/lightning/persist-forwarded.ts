import { db } from "../db";
import { getLndForwards, isLndAvailable } from "./lnd";

/** How far before the newest stored forward a round starts again: LND may write
 *  one down a little late. What is read twice is stored once. */
const OVERLAP_MS = 60 * 60 * 1000;

/** What a round asks LND for: the whole history the first time, then only from
 *  shortly before the newest forward stored. Pages come oldest first, so a round
 *  that stops halfway leaves no gap. A date in the future (the clock was once
 *  wrong) is not taken as the newest. */
function whatIsNew(): { after: string; before: string } | undefined {
  const now = Date.now();
  const { newest } = db
    .prepare("SELECT MAX(created_at) AS newest FROM payments_forwarded WHERE created_at <= ?")
    .get(now) as { newest: number | null };
  if (newest === null) return undefined;
  return { after: new Date(newest - OVERLAP_MS).toISOString(), before: new Date(now).toISOString() };
}

/**
 * Syncs LND forwarding history into payments_forwarded.
 * Paginates through getForwards and inserts new rows (UNIQUE on
 * incoming_channel, outgoing_channel, created_at).
 */
export async function syncForwardingHistory(): Promise<void> {
  if (!isLndAvailable()) return;

  const range = whatIsNew();
  let token: string | undefined;

  do {
    // LND 0.20.0: limit cannot be passed alongside a pagination token
    const page = await getLndForwards(token ? { token } : { limit: 100, ...range });
    db.transaction(() => {
      for (const f of page.forwards) {
        const createdAt = f.created_at
          ? new Date(f.created_at).getTime()
          : Date.now();
        try {
          db.prepare(`
            INSERT OR IGNORE INTO payments_forwarded
            (incoming_channel, outgoing_channel, tokens, fee, created_at)
            VALUES (?, ?, ?, ?, ?)
          `).run(
            f.incoming_channel,
            f.outgoing_channel,
            f.tokens ?? 0,
            f.fee ?? 0,
            createdAt
          );
        } catch (err) {
          // A full disk ends the whole transaction; a fee stored after that would hide the undone ones for good.
          if (!db.inTransaction) throw err;
          console.error(
            `[forwarded] Failed to insert forward ${f.incoming_channel}/${f.outgoing_channel} @ ${f.created_at}:`,
            err
          );
        }
      }
    })();
    token = page.next;
  } while (token);
}
