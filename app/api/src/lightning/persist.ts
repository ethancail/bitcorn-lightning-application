import { db } from "../db";
import type { getLndInfo } from "./lnd";
import { ENV } from "../config/env";
import type { NodeRole } from "../types/node";

/** `info` is what the caller read from LND: a sync round reads it once. */
export async function persistNodeInfo(
  info: Awaited<ReturnType<typeof getLndInfo>>,
  hasTreasuryChannel: boolean = false,
  membershipStatus: string = "unsynced",
  nodeRole: NodeRole = "external"
) {
  const now = Date.now();

  db.prepare(`
    INSERT OR REPLACE INTO lnd_node_info
    (id, pubkey, alias, network, block_height, synced_to_chain, has_treasury_channel, membership_status, node_role, updated_at)
    VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    info.public_key,
    info.alias ?? null,
    ENV.bitcoinNetwork,
    info.block_height ?? null,
    info.synced_to_chain ? 1 : 0,
    hasTreasuryChannel ? 1 : 0,
    membershipStatus,
    nodeRole,
    now
  );

  db.prepare(`
    INSERT INTO lnd_node_info_history
    (pubkey, alias, network, block_height, synced_to_chain, has_treasury_channel, membership_status, node_role, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    info.public_key,
    info.alias ?? null,
    ENV.bitcoinNetwork,
    info.block_height ?? null,
    info.synced_to_chain ? 1 : 0,
    hasTreasuryChannel ? 1 : 0,
    membershipStatus,
    nodeRole,
    now
  );
}
