import { db } from "../db";
import { getCapitalPolicy } from "../api/treasury-capital-policy";
import { getLndChainBalance, getLndPendingChannels, getLndUtxos } from "../lightning/lnd";
import { estimateOpenFeeSats } from "../fees/feeEstimates";

const MIN_CHANNEL_SATS = 100_000;
const MAX_CHANNEL_SATS = 16_777_215; // LND max channel size

/** Thrown when a capital guardrail policy is violated. */
export class CapitalGuardrailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CapitalGuardrailError";
  }
}

/**
 * On-chain balance treated as deployable for the deploy-ratio guardrail.
 *
 * Per V8b branch (a) of the subscription-rail spec: the V8 fallback
 * (no bitcoind direct RPC) co-mingles subscription receipts with LND's
 * hot wallet, so the raw `getChainBalance()` reading would inflate the
 * deploy-ratio numerator with revenue that isn't deployable capital.
 * This helper subtracts unswept subscription receipts — UTXOs whose
 * address is in the `subscription.deposit_address` set and which have
 * not yet been moved to a non-subscription address by an admin sweep.
 *
 * Other call sites (display, audit, gross-balance reporting) keep
 * using `getLndChainBalance()` directly; only the deploy-ratio
 * guardrail's numerator switches to this helper.
 */
export async function getDeployableChainBalance(): Promise<{
  chain_balance: number;
  /** Every coin of the wallet, receipts included: LND may spend any of them. */
  utxos: Awaited<ReturnType<typeof getLndUtxos>>["utxos"];
}> {
  const [{ chain_balance }, { utxos }] = await Promise.all([
    getLndChainBalance(),
    getLndUtxos(),
  ]);
  const subscriptionAddresses = new Set(
    (
      db
        .prepare("SELECT deposit_address FROM subscription")
        .all() as Array<{ deposit_address: string }>
    ).map((r) => r.deposit_address),
  );
  if (subscriptionAddresses.size === 0) return { chain_balance, utxos };
  const unsweptSats = utxos
    .filter((u) => subscriptionAddresses.has(u.address))
    .reduce((sum, u) => sum + (u.tokens ?? 0), 0);
  return { chain_balance: chain_balance - unsweptSats, utxos };
}

/** Pending capacity from our own execution records (requested/submitted). */
function getDbPendingSats(): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(requested_capacity_sats), 0) AS v
       FROM treasury_expansion_executions
       WHERE status IN ('requested', 'submitted')`
    )
    .get() as { v: number };
  return row?.v ?? 0;
}

/** Total pending sats = DB pending + LND pending opens (source of truth for locked funds). */
function getTotalPendingSats(lndPendingOpenSats: number): number {
  return getDbPendingSats() + lndPendingOpenSats;
}

function getDeployedSats(): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(capacity_sat), 0) AS v FROM lnd_channels`
    )
    .get() as { v: number };
  return row?.v ?? 0;
}

/**
 * Age of the rows getDeployedSats() and getPeerDeployedSats() just summed.
 *
 * ⚠ REPORTED, NOT ENFORCED. Nothing in assertCanExpand() branches on this — the
 * verdict is byte-for-byte what it was before this function existed. It travels
 * in the refusal message because the two deployed-capacity reads have no age
 * predicate and stale rows UNDER-count, which makes both checks easier to pass;
 * so when a refusal does happen, the operator needs to know whether the numbers
 * it quotes came from data worth acting on. The alert that fires when the data
 * is stale but nothing refuses is CHANNEL_DATA_STALE on the treasury alerts
 * surface — this half only annotates a refusal that was already going to happen.
 *
 * Returns null on an empty table, which prints as "unknown" rather than as a
 * zero age: an empty lnd_channels carries no timestamp at all, and calling that
 * "0s old" would be the most reassuring possible rendering of the least
 * trustworthy state.
 */
function getChannelDataAgeSeconds(): number | null {
  const row = db
    .prepare(`SELECT MAX(updated_at) AS latest FROM lnd_channels`)
    .get() as { latest: number | null } | undefined;
  const latest = row?.latest ?? null;
  if (latest == null || !Number.isFinite(latest)) return null;
  return Math.max(0, Math.floor((Date.now() - latest) / 1000));
}

/** Suffix appended to the two refusals whose numbers come from cached rows. */
function channelDataAgeNote(): string {
  const age = getChannelDataAgeSeconds();
  return age == null
    ? ` [channel data age: unknown — lnd_channels is empty]`
    : ` [channel data age: ${age}s]`;
}

function getPeerDeployedSats(peerPubkey: string): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(capacity_sat), 0) AS v
       FROM lnd_channels
       WHERE peer_pubkey = ?`
    )
    .get(peerPubkey) as { v: number } | undefined;
  const channelSats = row?.v ?? 0;

  const pendingRow = db
    .prepare(
      `SELECT COALESCE(SUM(requested_capacity_sats), 0) AS v
       FROM treasury_expansion_executions
       WHERE peer_pubkey = ? AND status IN ('requested', 'submitted')`
    )
    .get(peerPubkey) as { v: number } | undefined;
  const pendingSats = pendingRow?.v ?? 0;

  return channelSats + pendingSats;
}

/** DB count of requested/submitted expansions. */
function getDbPendingOpensCount(): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS v
       FROM treasury_expansion_executions
       WHERE status IN ('requested', 'submitted')`
    )
    .get() as { v: number };
  return row?.v ?? 0;
}

/** Pending opens count: DB + LND so we never undercount when some opens are from outside the app.
 *  Conservative: may overcount when all pending are from this app (same channel in both), but ensures
 *  we treat "1 from app + 1 external" as 2 pending, not 1. */
function getTotalPendingOpensCount(lndOpeningCount: number): number {
  return getDbPendingOpensCount() + lndOpeningCount;
}

/** Sum capacity of LND pending-opening channels to a given peer. */
function getLndPendingOpenSatsToPeer(
  pendingChannels: Array<{ is_opening?: boolean; capacity?: number; partner_public_key: string }>,
  peerPubkey: string
): number {
  return pendingChannels
    .filter((ch) => ch.is_opening === true && ch.partner_public_key === peerPubkey)
    .reduce((sum, ch) => sum + (ch.capacity ?? 0), 0);
}

function getExpansionsTodayCount(): number {
  const since24h = Date.now() - 24 * 60 * 60 * 1000;
  const row = db
    .prepare(
      `SELECT COUNT(*) AS v
       FROM treasury_expansion_executions
       WHERE created_at >= ? AND status IN ('requested', 'submitted', 'succeeded')`
    )
    .get(since24h) as { v: number };
  return row?.v ?? 0;
}

function getDailyDeploySats(): number {
  const since24h = Date.now() - 24 * 60 * 60 * 1000;
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(requested_capacity_sats), 0) AS v
       FROM treasury_expansion_executions
       WHERE created_at >= ? AND status IN ('requested', 'submitted', 'succeeded')`
    )
    .get(since24h) as { v: number };
  return row?.v ?? 0;
}

function getLastPeerExpansionAt(peerPubkey: string): number | null {
  const row = db
    .prepare(
      `SELECT MAX(created_at) AS created_at
       FROM treasury_expansion_executions
       WHERE peer_pubkey = ? AND status IN ('requested', 'submitted', 'succeeded')`
    )
    .get(peerPubkey) as { created_at: number | null };
  return row?.created_at ?? null;
}

/**
 * Asserts that opening a channel to the given peer with the given capacity
 * does not violate any capital guardrail. Call immediately before openTreasuryChannel().
 * @param feeRate - sat/vB the open will pay. null only for a preview that names no rate:
 *                  the network fee is then left out.
 * @returns the estimated network fee, or null when no rate was given
 * @throws CapitalGuardrailError with a descriptive message on policy violation
 */
export async function assertCanExpand(
  peerPubkey: string,
  capacitySats: number,
  feeRate: number | null
): Promise<number | null> {
  // Sanity: capacity in range
  if (!Number.isFinite(capacitySats) || capacitySats < MIN_CHANNEL_SATS || capacitySats > MAX_CHANNEL_SATS) {
    throw new CapitalGuardrailError(
      `Invalid capacity_sats: must be between ${MIN_CHANNEL_SATS} and ${MAX_CHANNEL_SATS}`
    );
  }

  const policy = getCapitalPolicy();
  const [{ chain_balance: confirmedBalance, utxos }, pendingChannels] = await Promise.all([
    // Deploy-ratio numerator must net out unswept subscription
    // receipts; raw chain_balance would inflate available capital
    // with revenue that isn't deployable.
    getDeployableChainBalance(),
    getLndPendingChannels(),
  ]);
  const channels = pendingChannels.pending_channels ?? [];
  const lndPendingOpenSats = channels
    .filter((ch) => ch.is_opening === true)
    .reduce((sum, ch) => sum + (ch.capacity ?? 0), 0);
  const pendingSats = getTotalPendingSats(lndPendingOpenSats);
  const pendingOpensCount = getTotalPendingOpensCount(
    channels.filter((ch) => ch.is_opening === true).length
  );
  const deployedSats = getDeployedSats();
  const peerDeployedSats =
    getPeerDeployedSats(peerPubkey) + getLndPendingOpenSatsToPeer(channels, peerPubkey);
  const expansionsToday = getExpansionsTodayCount();
  const dailyDeploySats = getDailyDeploySats();
  const lastPeerAt = getLastPeerExpansionAt(peerPubkey);

  // A. Min on-chain reserve: what is left after the pending opens, this one and
  // its network fee.
  const openFeeSats = feeRate == null ? null : estimateOpenFeeSats(utxos, capacitySats, feeRate);
  const balanceAfterReserving = confirmedBalance - pendingSats - capacitySats - (openFeeSats ?? 0);
  if (balanceAfterReserving < policy.min_onchain_reserve_sats) {
    throw new CapitalGuardrailError(
      `Policy violation: min on-chain reserve would be breached (would have ${balanceAfterReserving} sats` +
        (openFeeSats == null ? "" : ` after a network fee of about ${openFeeSats}`) +
        `, min ${policy.min_onchain_reserve_sats})`
    );
  }
  if (feeRate != null && openFeeSats == null) {
    throw new CapitalGuardrailError(
      "Not opened: the network fee can't be estimated, because the wallet's confirmed bitcoin doesn't cover this channel and its fee."
    );
  }

  // A. Max deploy ratio: (deployed + pending + new) <= total_capital * max_deploy_ratio
  // Total capital = on-chain + already deployed (sats in channels came from this wallet)
  const totalCapital = confirmedBalance + deployedSats;
  const maxDeploySats = Math.floor(
    (totalCapital * policy.max_deploy_ratio_ppm) / 1_000_000
  );
  const totalDeployedAfter = deployedSats + pendingSats + capacitySats;
  if (totalDeployedAfter > maxDeploySats) {
    throw new CapitalGuardrailError(
      `Policy violation: max deploy ratio would be exceeded (deployed+pending+new=${totalDeployedAfter}, max=${maxDeploySats} of ${totalCapital} total capital)` +
        channelDataAgeNote()
    );
  }

  // A. Max pending opens
  if (pendingOpensCount >= policy.max_pending_opens) {
    throw new CapitalGuardrailError(
      `Policy violation: pending opens limit reached (${pendingOpensCount}/${policy.max_pending_opens})`
    );
  }

  // B. Max sats per peer
  if (peerDeployedSats + capacitySats > policy.max_peer_capacity_sats) {
    throw new CapitalGuardrailError(
      `Policy violation: max sats per peer exceeded (peer would have ${peerDeployedSats + capacitySats}, max ${policy.max_peer_capacity_sats})` +
        channelDataAgeNote()
    );
  }

  // B. Peer cooldown
  if (lastPeerAt != null && policy.peer_cooldown_minutes > 0) {
    const cooldownMs = policy.peer_cooldown_minutes * 60 * 1000;
    const elapsed = Date.now() - lastPeerAt;
    if (elapsed < cooldownMs) {
      const minutesLeft = Math.ceil((cooldownMs - elapsed) / 60000);
      throw new CapitalGuardrailError(
        `Policy violation: peer cooldown active (opened ${Math.floor(elapsed / 60000)} min ago, ${minutesLeft} min remaining)`
      );
    }
  }

  // C. Max expansions per day
  if (expansionsToday >= policy.max_expansions_per_day) {
    throw new CapitalGuardrailError(
      `Policy violation: max expansions per day reached (${expansionsToday}/${policy.max_expansions_per_day})`
    );
  }

  // C. Max sats per day
  if (dailyDeploySats + capacitySats > policy.max_daily_deploy_sats) {
    throw new CapitalGuardrailError(
      `Policy violation: max daily deploy would be exceeded (daily=${dailyDeploySats}, new=${capacitySats}, max=${policy.max_daily_deploy_sats})`
    );
  }

  console.log(
    `[guardrails] expansion permitted: peer=${peerPubkey} new=${capacitySats} ` +
      `deployed=${deployedSats} pending=${pendingSats} total_after=${totalDeployedAfter}/${maxDeploySats} ` +
      `peer_after=${peerDeployedSats + capacitySats}/${policy.max_peer_capacity_sats} ` +
      `reserve_after=${balanceAfterReserving} (min ${policy.min_onchain_reserve_sats})`
  );
  return openFeeSats;
}
