// How many nodes the treasury has never seen may become members in an hour.
//
// A new member takes a row and a bitcoin address at the treasury, so new rows are
// limited. Nothing else is:
//
//   has a row already                → never counted, never held up.
//   has a connection to the treasury,
//   or is in its Contacts            → never held up. Contacts is the operator's way
//                                      to let one node in while the limit is reached.
//   anybody else                     → NEW_MEMBERS_PER_HOUR together, and at most
//                                      NEW_MEMBERS_PER_NETWORK of those from one
//                                      internet connection, so that places are
//                                      left for others.
//
// A node that is refused asks again by itself (tokenRefresh.ts). The hour's total is
// read from the member rows, so a restart doesn't reset it. The counts per connection
// are in memory only: no internet address is stored.

import net from "net";
import type { TreasuryAlert } from "../api/treasury-alerts";
import { db } from "../db";

export const NEW_MEMBERS_PER_HOUR = 20;
export const NEW_MEMBERS_PER_NETWORK = 3;
const HOUR_MS = 60 * 60 * 1000;

/** The 429's `error`, which a member's node has words for. */
export const SIGN_UPS_FULL = "sign_ups_full";

export class SignUpsFullError extends Error {
  constructor() {
    super("The treasury has let in as many new members as it does in an hour. Ask again later.");
    this.name = "SignUpsFullError";
  }
}

const DAY_MS = 24 * HOUR_MS;
/** When the notice below last began. In memory: after a restart the next node
 *  turned away begins one. */
let fullSince = 0;

/** One notice a day at most, for a day from the first node turned away because the hour was full. */
export function signUpsFullAlert(nowMs: number): TreasuryAlert | null {
  if (nowMs - fullSince >= DAY_MS) return null;
  return {
    type: "SIGN_UPS_FULL",
    heading: "New members had to wait",
    severity: "warning",
    message:
      `More than ${NEW_MEMBERS_PER_HOUR} new nodes asked to join within an hour, so some have to wait and ask again by themselves; ` +
      "to let somebody in at once, add their Node ID in Contacts.",
    data: { per_hour: NEW_MEMBERS_PER_HOUR },
    at: fullSince,
  };
}

let underWay = 0;
const admittedAt = new Map<string, number[]>();

/** One internet connection: an IPv4 address, or the /48 an IPv6 address is in. */
export function networkOf(ip: string): string {
  if (!net.isIPv6(ip)) return ip;
  const groups = ip.split("::")[0].split(":");
  return [0, 1, 2].map((i) => parseInt(groups[i] || "0", 16).toString(16)).join(":");
}

function isKnown(pubkey: string): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM lnd_channels WHERE lower(peer_pubkey) = ?
       UNION ALL SELECT 1 FROM contacts WHERE lower(pubkey) = ? LIMIT 1`,
    )
    .get(pubkey, pubkey);
}

/**
 * Runs `signUp`, which writes the row, or throws SignUpsFullError. `ip` is the
 * address Cloudflare names for the caller, or null for one on the treasury's own
 * network. Sign-ups still under way count.
 */
export async function withinSignUpLimit<T>(pubkey: string, ip: string | null, signUp: () => Promise<T>): Promise<T> {
  if (isKnown(pubkey)) return signUp();

  const since = Date.now() - HOUR_MS;
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM subscription WHERE created_at > ?").get(since) as { n: number };
  if (n + underWay >= NEW_MEMBERS_PER_HOUR) {
    if (Date.now() - fullSince >= DAY_MS) fullSince = Date.now();
    throw new SignUpsFullError();
  }

  for (const [network, times] of admittedAt) {
    if (times.every((t) => t <= since)) admittedAt.delete(network);
  }
  const network = ip === null ? null : networkOf(ip);
  const now = Date.now();
  if (network !== null) {
    const recent = (admittedAt.get(network) ?? []).filter((t) => t > since);
    if (recent.length >= NEW_MEMBERS_PER_NETWORK) throw new SignUpsFullError();
    admittedAt.set(network, [...recent, now]);
  }
  underWay++;
  try {
    return await signUp();
  } catch (err) {
    // No row was written, so no place was used.
    if (network !== null) {
      const times = admittedAt.get(network) ?? [];
      const i = times.indexOf(now);
      if (i >= 0) times.splice(i, 1);
    }
    throw err;
  } finally {
    underWay--;
  }
}
