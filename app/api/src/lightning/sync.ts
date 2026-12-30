import { isLndAvailable, getLndInfo, getLndChannels } from "./lnd";
import { persistNodeInfo } from "./persist";
import { persistPeers, persistChannels } from "./persist-channels";
import { syncInboundPayments } from "./persist-inbound";
import { syncForwardingHistory } from "./persist-forwarded";
import { reconcilePendingReceives, reconcilePendingSends, syncNetworkInvoiceSettlements } from "./network-payments";
import { ENV } from "../config/env";
import type { NodeRole } from "../types/node";
import { createTickTimer, formatTickTiming } from "./syncTiming";
import { getHubChannel } from "./hubChannel";
import { recordLndVersion } from "./lndVersion";
import { applyFeePolicyWhereDue } from "./fees";
import { settleChannelFees } from "../utils/loss-cap";
import { settleStaleExpansions } from "../api/treasury-expansion";
import { settleStaleRotations } from "../api/treasury-rotation";

export function deriveNodeRole(
  pubkey: string,
  hasTreasuryChannel: boolean
): NodeRole {
  // Both sides must be non-empty before comparing, mirroring the treasury
  // check in index.ts (GET /api/subscription/status). TREASURY_PUBKEY
  // defaults to "" when unset and the caller passes `public_key ?? ""`, so an
  // unguarded `===` makes "" === "" true — classifying a node with no
  // identity and no configuration as the treasury. That is the one
  // misclassification that GRANTS privilege: assertTreasury() throws on every
  // other role. Falling through yields member/external, matching the
  // "external" default in migration 010 and persistNodeInfo().
  const isTreasury =
    !!pubkey && !!ENV.treasuryPubkey && pubkey === ENV.treasuryPubkey;
  if (isTreasury) return "treasury";
  if (hasTreasuryChannel) return "member";
  return "external";
}

type SyncResult = { ok: true } | { ok: false; reason: string };

let round: Promise<SyncResult> | null = null;

/**
 * Bring SQLite up to date with LND. One round at a time: a start while one runs
 * gets that round. A slow LND used to have two or more writing over each other,
 * so an older reading could land last. A round always ends (every read in it has
 * a deadline), so a stuck LND cannot hold the next one up for good.
 */
export function syncLndState(): Promise<SyncResult> {
  round ??= runRound().finally(() => { round = null; });
  return round;
}

/** A round that starts after this call, for a caller who wants what is true now:
 *  the one already running may have read LND before they asked. */
export async function syncLndStateFromNow(): Promise<SyncResult> {
  if (round) await round.catch(() => {});
  return syncLndState();
}

async function runRound(): Promise<SyncResult> {
  if (!isLndAvailable()) {
    return { ok: false, reason: "lnd_unavailable" };
  }

  // ⚠ TIMED IN A try/finally SO A FAILED TICK IS STILL MEASURED. The interesting
  // tick is the one where a call hit its deadline; a timer that only recorded
  // clean runs would omit exactly the measurement this exists to collect.
  //
  // ⚠ WHAT THIS DOES AND DOES NOT BOUND. Every LND call below carries a per-call
  // deadline, which makes this tick FINITE. It does NOT bound it within its 15s
  // period: the four reads every tick makes are 12s at worst, and
  // syncForwardingHistory walks an unbounded number of pages at 3s each (one or
  // two once the history is stored). A tick
  // that outlasts the period is not overlapped; the first timer after it ends
  // starts the next. The per-tick budget is deferred, and these numbers are what
  // make it derivable rather than argued.
  const timer = createTickTimer();
  try {
    const walletInfo = await timer.time("getLndInfo", () => getLndInfo());
    // node-version-alert (R1, R6): hold LND's version in memory for the member
    // notice and the treasury alert. Recorded first, so a later step that
    // throws cannot skip it; a failed read never reaches this line, so the last
    // good version stays in place.
    recordLndVersion(walletInfo.version);
    if (ENV.debug) {
      console.log("[lnd] wallet info:", walletInfo);
    }

    await timer.time("persistPeers", () => persistPeers());
    const { channels } = await timer.time("getLndChannels", () => getLndChannels());
    await timer.time("persistChannels", () => persistChannels(channels));

    // Check for treasury channel after channels are persisted
    const treasuryPubkey = ENV.treasuryPubkey;

    const hasTreasuryChannel = channels.some(
      c => !!treasuryPubkey && c.partner_public_key === treasuryPubkey
    );
    // Drive-mode P3 (R39; plan item 5): "active" follows the hub rule over the
    // channels persistChannels just wrote — any ACTIVE treasury channel, the
    // largest — not whichever treasury channel lnd happens to list first. A
    // member with an inactive channel listed before an active one was marked
    // treasury_channel_inactive, and assertActiveMember refused their swaps.
    const treasuryChannelActive = getHubChannel() !== null;

    // Compute membership status
    const synced = walletInfo.synced_to_chain ?? false;
    let membershipStatus: string;

    if (!synced) {
      membershipStatus = "unsynced";
    } else if (!hasTreasuryChannel) {
      membershipStatus = "no_treasury_channel";
    } else if (!treasuryChannelActive) {
      membershipStatus = "treasury_channel_inactive";
    } else {
      membershipStatus = "active_member";
    }

    const nodeRole = deriveNodeRole(walletInfo.public_key ?? "", hasTreasuryChannel);
    await timer.time("persistNodeInfo", () =>
      persistNodeInfo(walletInfo, hasTreasuryChannel, membershipStatus, nodeRole),
    );
    await timer.time("syncInboundPayments", () => syncInboundPayments());
    // Paginated: this is pages × the per-page deadline, not one bounded call.
    await timer.time("syncForwardingHistory", () => syncForwardingHistory());
    // A pending receive no inbound row matches is asked of LND: a request paid
    // after 100 newer invoices, or one LND cancelled at expiry (lightning-tx
    // findings 5, 6). Before the match below, so a late payment's row is
    // marked succeeded in this same tick.
    await timer.time("reconcilePendingReceives", () => reconcilePendingReceives());
    syncNetworkInvoiceSettlements(); // match pending receives against confirmed inbound payments
    // Settle pending sends against LND's own record: a broken payment stream,
    // or an API restart mid-payment (lightning-tx A3, A4).
    await timer.time("reconcilePendingSends", () => reconcilePendingSends());
    // The real network fee of a channel the treasury opened or closed. A failed
    // read settles nothing; the next round asks again.
    await timer.time("settleChannelFees", () => settleChannelFees()).catch((err) =>
      console.warn("[sync] could not settle a channel's network fee:", err?.message ?? err));

    // A channel opened since the last save gets the treasury's routing fee.
    if (nodeRole === "treasury") {
      await timer.time("applyFeePolicyWhereDue", () => applyFeePolicyWhereDue(channels)).catch((err) =>
        console.warn("[sync] could not set the routing fee on a new channel:", err?.message ?? err));
    }

    await timer.time("settleStaleExpansions", () => settleStaleExpansions(channels)).catch((err) =>
      console.warn("[sync] could not ask LND about an unfinished channel opening:", err?.message ?? err));
    await timer.time("settleStaleRotations", () => settleStaleRotations(channels)).catch((err) =>
      console.warn("[sync] could not ask LND about an unfinished channel close:", err?.message ?? err));

    return { ok: true };
  } finally {
    const line = formatTickTiming(timer.samples(), timer.totalMs(), ENV.syncTimingLevel);
    if (line) console.log(line);
  }
}
