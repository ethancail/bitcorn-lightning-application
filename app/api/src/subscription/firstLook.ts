// Whether the treasury may tell a member about its payments yet.
//
// A member's node with auto-pay on pays again when the treasury states a lapsed
// date (autoPayTrigger.ts). After a start, and above all after an older copy of
// the database was restored, the stored date can be missing payments that LND
// already holds. So nothing is said until the detector has looked:
//
//   nothing scanned yet      → no member is answered.
//   scanned, LND not synced  → only members the scan left `current`: that tier
//                              makes no node pay, and holding it back would keep
//                              a member who has paid waiting for LND to sync.
//   scanned, LND synced      → everyone, except a member who isn't `current` and
//                              has a confirmed payment not credited yet.
//
// "Not synced" matters because LND lists its coins while still reading blocks,
// and a payment in a block it has not read is not in that list.
//
// Before the first-run gate is acknowledged no scan runs and no member has an
// address, so there is nothing to hold back.
//
// Not used for the entitlement token (tokenIssuance.ts): it carries no date and
// no address, and refusing it would lock members out of what they paid for.

import { db } from "../db";
import { isFirstRunAcknowledged } from "./firstRunGate";
import { getUncreditedSnapshot } from "./creditWaitAlert";

/**
 * The 503 the member's node gets. `treasury_unreachable` is the code every
 * released member node already waits on: no payment, no alert, and the screens
 * say they are trying again.
 */
export const NOT_READY_BODY = {
  error: "treasury_unreachable",
  detail: "The treasury is checking for payments. This can take a few minutes.",
} as const;

let scanned = false;
let scannedWhileSynced = false;

/** Detector only: a scan finished, tiers included. `lndSynced`, read before its
 *  coins were, is also false when the look for spent payments failed. */
export function recordScanFinished(lndSynced: boolean): void {
  scanned = true;
  if (lndSynced) scannedWhileSynced = true;
}

/** False until this process has scanned with LND synced; nothing sets it back. */
export function hasLookedForPayments(): boolean {
  return scannedWhileSynced;
}

export function mayTellMember(memberPubkey: string): boolean {
  if (!isFirstRunAcknowledged()) return true;
  if (!scanned) return false;
  const pubkey = memberPubkey.toLowerCase();
  const row = db.prepare("SELECT current_tier FROM subscription WHERE member_pubkey = ?").get(pubkey) as
    | { current_tier: string }
    | undefined;
  if (row?.current_tier === "current") return true;
  return scannedWhileSynced && !getUncreditedSnapshot().entries.some((e) => e.member_pubkey === pubkey);
}

/** Test seam: back to the state of a fresh process. */
export function resetFirstLookForTests(): void {
  scanned = false;
  scannedWhileSynced = false;
}
