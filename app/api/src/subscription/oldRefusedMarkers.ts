// Markers left by 1.18.35 to 1.18.54, which kept a marker on every send error,
// LND's plain refusals included. Those versions stored LND's answer only in the
// auto-pay alert, so that alert is the proof (Ethan, 2026-12-28).
//
// A marker goes only when the ACTIVE shortage alert holds one of LND's two exact
// refusals and was last written within ten minutes after the marker:
//   - a marker stops every later try before it reaches LND, so an answer written
//     after the marker is the answer to that marker's own send;
//   - a dismissed or resolved alert is no proof: dismissing it moves its time;
//   - ten minutes, because LND refuses at once, and a clock set back must not
//     make an older answer look newer than the marker.
// A marker of a manual send has no stored answer, and stays.

import type Database from "better-sqlite3";
import { provesNothingSent } from "./payFromNode";
import { listActiveMarkers, releaseMarker } from "./sendMarker";

const ANSWER_WITHIN_SEC = 600;

/** The stored detail is lndErrorDetail's text: the error's parts, joined by
 *  spaces, objects as JSON. Turned back into the error for the one matcher. */
function storedError(detail: string): unknown[] {
  const [, code, name, rest] = /^(\d+) (\w+)(?: (\{.*\}))?$/s.exec(detail) ?? [];
  if (!code) return [];
  try {
    return [Number(code), name, ...(rest ? [JSON.parse(rest)] : [])];
  } catch {
    return [];
  }
}

export function releaseOldRefusedMarkers(db: Database.Database, memberPubkey: string, nowSec: number): void {
  const markers = listActiveMarkers(db, memberPubkey).filter((m) => m.origin === "auto" && m.txid === null);
  if (markers.length === 0) return;
  const alerts = db
    .prepare(
      `SELECT CASE WHEN json_valid(context_json) THEN json_extract(context_json, '$.detail') END AS detail, updated_at FROM subscription_autopay_alerts
       WHERE member_pubkey = ? AND type = 'AUTOPAY_INSUFFICIENT_FUNDS' AND status = 'active'`,
    )
    .all(memberPubkey) as Array<{ detail: unknown; updated_at: number }>;
  for (const marker of markers) {
    const answered = alerts.some(
      (a) =>
        a.updated_at >= marker.created_at &&
        a.updated_at - marker.created_at <= ANSWER_WITHIN_SEC &&
        typeof a.detail === "string" &&
        provesNothingSent(storedError(a.detail)) === "refused_by_lnd",
    );
    if (!answered) continue;
    releaseMarker(db, marker.id, "refused_by_lnd", nowSec);
    console.log(`[autopay] released marker ${marker.id}: LND's stored answer proves nothing was sent`);
  }
}
