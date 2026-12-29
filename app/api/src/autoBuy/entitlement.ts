/**
 * The Auto-Buy entitlement gate (powerlaw-dca R2, R18).
 *
 * Buy only while the node holds a full-scope entitlement token that expires
 * more than 60 seconds from now. The treasury's self-minted token and a
 * current member's (Tier-1 grace included) are full-scope; a lapsed member's
 * next refresh brings a payment-scope token, and the gate then refuses.
 *
 * PRODUCT GATE, NOT A SECURITY BOUNDARY (R18). This reads the token row the
 * node itself keeps (subscription_local_token, migrations 039/040) and does
 * not verify the JWT's signature. A member who controls their own node can
 * rewrite that row. Until this release the Worker's signature check on
 * /valuation/current was the cryptographic gate; with the buy decision now
 * local (R2), nothing between the node and its own exchange account checks
 * entitlement cryptographically. What this gate does is make the paid scope
 * visible and enforced for every node that runs the code as shipped.
 *
 * NO NETWORK CALL. It reads the scheduler's injected `db` synchronously and
 * never refreshes the token: tokenRefresh.ts's own timer does that (boot,
 * then every 12 hours). A lapse is therefore seen at the next refresh, and a
 * token that cannot be refreshed stops buys once it expires (24 hours): they wait
 * until it is back. Only a payment-scope token, which says that the membership
 * lapsed, skips a buy (scheduler.ts, 2026-12-28).
 *
 * The predicate matches getCachedTokenIfFresh(60) (subscription/tokenRefresh.ts),
 * which reads the module-global db instead of an injected one.
 */
import type Database from "better-sqlite3";

/** A token within this long of expiry no longer passes (as getCachedTokenIfFresh's default). */
export const ENTITLEMENT_VALIDITY_BUFFER_MS = 60_000;

export type NotEntitledReason = "no_token" | "payment_scope" | "expired";

export type Entitlement =
  | { entitled: true; scope: "full"; expires_at: number }
  | { entitled: false; reason: NotEntitledReason; scope: "full" | "payment" | null; expires_at: number | null };

type TokenRow = { jwt: string | null; scope: "full" | "payment" | null; expires_at: number | null };

/** The node's entitlement as of `nowMs`. `expires_at` is in milliseconds, as stored. */
export function entitlementOf(db: Database.Database, nowMs: number): Entitlement {
  const row = db
    .prepare(`SELECT jwt, scope, expires_at FROM subscription_local_token WHERE id = 1`)
    .get() as TokenRow | undefined;
  // No row, or the JWK-only placeholder (empty jwt): no token yet.
  if (!row || !row.jwt) return { entitled: false, reason: "no_token", scope: null, expires_at: null };
  const expiresAt = row.expires_at ?? 0;
  if (row.scope !== "full") {
    return { entitled: false, reason: "payment_scope", scope: row.scope, expires_at: expiresAt };
  }
  if (expiresAt - nowMs <= ENTITLEMENT_VALIDITY_BUFFER_MS) {
    return { entitled: false, reason: "expired", scope: "full", expires_at: expiresAt };
  }
  return { entitled: true, scope: "full", expires_at: expiresAt };
}
