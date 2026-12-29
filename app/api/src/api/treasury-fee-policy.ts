import { db } from "../db";
import { channelPeerName } from "../utils/peer-name";
import type { TreasuryAlert } from "./treasury-alerts";

export type TreasuryFeePolicy = {
  id: 1;
  base_fee_msat: number;
  fee_rate_ppm: number;
  updated_at: number;
  last_applied_at: number | null;
};

export function getTreasuryFeePolicy(): TreasuryFeePolicy {
  const row = db
    .prepare(
      `SELECT id, base_fee_msat, fee_rate_ppm, updated_at, last_applied_at
       FROM treasury_fee_policy
       WHERE id = 1`
    )
    .get();

  if (!row) {
    const now = Date.now();
    db.prepare(
      `INSERT INTO treasury_fee_policy (id, base_fee_msat, fee_rate_ppm, updated_at, last_applied_at)
       VALUES (1, 0, 0, ?, NULL)`
    ).run(now);

    return {
      id: 1,
      base_fee_msat: 0,
      fee_rate_ppm: 0,
      updated_at: now,
      last_applied_at: null,
    };
  }

  return row as TreasuryFeePolicy;
}

export function setTreasuryFeePolicy(
  base_fee_msat: number,
  fee_rate_ppm: number
): TreasuryFeePolicy {
  const now = Date.now();

  // Every channel is due the new fee, so one the save can't reach gets it later.
  db.transaction(() => {
    db.prepare(
      `UPDATE treasury_fee_policy
       SET base_fee_msat = ?, fee_rate_ppm = ?, updated_at = ?
       WHERE id = 1`
    ).run(base_fee_msat, fee_rate_ppm, now);
    db.prepare("UPDATE lnd_channels SET fee_policy_due = 1").run();
  })();

  return getTreasuryFeePolicy();
}

/** The row starts as 0 and 0, never applied. Anything else, somebody saved. */
const POLICY_SAVED = `EXISTS (SELECT 1 FROM treasury_fee_policy
  WHERE id = 1 AND (last_applied_at IS NOT NULL OR base_fee_msat > 0 OR fee_rate_ppm > 0))`;

/** The channels the saved fee still has to be set on; none while no fee was ever saved. */
export function channelsDueFeePolicy(): Set<string> {
  const rows = db
    .prepare(`SELECT channel_id FROM lnd_channels WHERE fee_policy_due = 1 AND ${POLICY_SAVED}`)
    .all() as Array<{ channel_id: string }>;
  return new Set(rows.map((r) => r.channel_id));
}

/** LND has this fee on the channel. It stays due when another fee was saved meanwhile. */
export function markChannelHasFeePolicy(channel_id: string, base_fee_msat: number, fee_rate_ppm: number): void {
  db.prepare(
    `UPDATE lnd_channels SET fee_policy_due = 0
     WHERE channel_id = ? AND EXISTS
       (SELECT 1 FROM treasury_fee_policy WHERE id = 1 AND base_fee_msat = ? AND fee_rate_ppm = ?)`
  ).run(channel_id, base_fee_msat, fee_rate_ppm);
}

const ALERT_AFTER_MS = 60 * 60 * 1000;

/** Active channels the sync loop has been trying to set the saved fee on for an hour. */
export function feePolicyWaitingAlert(now: number): TreasuryAlert | null {
  const rows = db
    .prepare(
      `SELECT channel_id, peer_pubkey FROM lnd_channels
       WHERE fee_policy_due = 1 AND active = 1 AND first_seen_at <= $since AND ${POLICY_SAVED}
         AND (SELECT updated_at FROM treasury_fee_policy WHERE id = 1) <= $since
       ORDER BY first_seen_at`
    )
    .all({ since: now - ALERT_AFTER_MS }) as Array<{ channel_id: string; peer_pubkey: string }>;
  if (rows.length === 0) return null;
  const one = rows.length === 1;
  const names = [...new Set(rows.map((r) => channelPeerName(r.peer_pubkey)))].join(", ");
  return {
    type: "FEE_POLICY_NOT_SET",
    heading: "Routing fee not set on a channel",
    severity: "warning",
    message:
      `Your routing fee isn't on ${one ? "the channel" : `${rows.length} channels`} with ${names} yet, ` +
      `because your node couldn't read or change ${one ? "it" : "them"}. Payments through ${one ? "it" : "them"} cost another fee until then. The app keeps trying by itself.`,
    data: { channel_ids: rows.map((r) => r.channel_id) },
    at: now,
  };
}

export function markTreasuryFeePolicyApplied(): TreasuryFeePolicy {
  const now = Date.now();
  db.prepare(
    `UPDATE treasury_fee_policy
     SET last_applied_at = ?
     WHERE id = 1`
  ).run(now);

  return getTreasuryFeePolicy();
}
