// LND (Lightning Network Daemon) client integration
import {
  authenticatedLndGrpc,
  getWalletInfo,
  getPeers,
  getChannels,
  getInvoices,
  getInvoice,
  getForwards,
  getPayments,
  getChainBalance,
  getPendingChainBalance,
  getChainTransactions,
  getBlockHeader,
  getBlock,
  addPeer,
  openChannel,
  closeChannel,
  getPendingChannels,
  getClosedChannels,
  createInvoice,
  getRouteToDestination,
  createChainAddress,
  getChainAddresses,
  signChainAddressMessage,
  getUtxos,
  signMessage,
  verifyMessage,
  sendToChainAddress,
  getChainFeeRate,
  getMinimumRelayFee,
  updateAlias,
  getPayment,
  cancelHodlInvoice
} from "ln-service";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { ENV } from "../config/env";
import { FEE_RATE_CEILING_SAT_PER_VBYTE } from "../fees/feeEstimates";
import { LND_DIR, LndFilesMissingError, TLS_CERT_PATH } from "./lndPaths";
import {
  withDeadline,
  LND_FAST_CALL_TIMEOUT_MS,
  LND_GOSSIP_CALL_TIMEOUT_MS,
  LND_BLOCK_FETCH_TIMEOUT_MS,
  LND_PEER_DIAL_TIMEOUT_MS,
} from "./callDeadline";

// LND_DIR / TLS_CERT_PATH live in ./lndPaths.ts so the expiry inspector shares
// ONE definition with this client rather than re-deriving the path. Re-exported
// here because callers already reach for it via this module.
export { TLS_CERT_PATH } from "./lndPaths";
const MACAROON_PATH = path.join(
  LND_DIR,
  "data",
  "chain",
  "bitcoin",
  ENV.bitcoinNetwork,
  "admin.macaroon"
);

let lndClient: ReturnType<typeof authenticatedLndGrpc> | null = null;

/**
 * sha256 (hex) of the tls.cert BYTES the current `lndClient` was built from.
 * The rebuild precondition, and deliberately a content hash rather than an
 * mtime: mtime moves without content moving (a touch, a backup restore, a
 * container remount), and rebuilding on those would reintroduce exactly the
 * spin this design exists to prevent. Pinned by a test.
 */
let lndClientCertHash: string | null = null;

/** Rebuilds only — the first construction is not a rebuild. */
let lndClientRebuildCount = 0;

/**
 * How many times the memoized client has been REPLACED because the cert bytes
 * changed. Exposed so the no-spin property is observable rather than asserted:
 * a permanent credential fault must leave this at 0 no matter how many LND
 * calls fail. See lnd.certRebuild.test.ts.
 */
export function getLndClientRebuildCount(): number {
  return lndClientRebuildCount;
}

/**
 * Drop the memoized client so the next getLndClient() constructs a fresh one.
 *
 * This is the MECHANISM. The POLICY lives in getLndClient()'s cert-hash gate,
 * and this helper is deliberately NOT wired to any error path — that is the
 * whole safety property. Invalidating on failure is the design this arc
 * rejected: it retries past a permanent auth/permission fault and so hides it,
 * which is the documented failure mode wearing a fix's clothes. Kept exported
 * as the seam for an explicit, deliberate reset.
 */
export function invalidateLndClient(): void {
  lndClient = null;
  lndClientCertHash = null;
}

/**
 * Checks if LND files are available (TLS cert and admin macaroon)
 * @returns true if both files exist, false otherwise
 */
export function isLndAvailable(): boolean {
  try {
    return (
      fs.existsSync(TLS_CERT_PATH) && fs.existsSync(MACAROON_PATH)
    );
  } catch {
    return false;
  }
}

/**
 * Initializes the LND client if files are available
 * @throws Error if LND files are missing or client initialization fails
 */
export function getLndClient() {
  if (!isLndAvailable()) {
    throw new LndFilesMissingError();
  }

  try {
    // Read + hash BEFORE the memo check: the whole point is that a cert
    // regenerated underneath a live process must be noticed. /lnd is a live
    // bind mount, so the new bytes are visible the moment LND writes them.
    //
    // Cost, stated rather than assumed: one small readFileSync + sha256 per
    // call, where isLndAvailable() above already performs two existsSync
    // syscalls — same order of magnitude on the same hot path.
    const certBytes = fs.readFileSync(TLS_CERT_PATH);
    const certHash = crypto.createHash("sha256").update(certBytes).digest("hex");

    if (lndClient && lndClientCertHash === certHash) {
      return lndClient;
    }

    const isRebuild = lndClient !== null;
    const macaroon = fs.readFileSync(MACAROON_PATH).toString("base64");

    lndClient = authenticatedLndGrpc({
      cert: certBytes.toString("base64"),
      macaroon,
      socket: ENV.lndGrpcHost,
    });
    lndClientCertHash = certHash;

    if (isRebuild) {
      lndClientRebuildCount += 1;
      console.warn(
        `[lnd] tls.cert changed on disk — rebuilt the LND client ` +
          `(rebuild #${lndClientRebuildCount}). This is the expected recovery ` +
          `path after LND regenerates its certificate.`,
      );
    }

    return lndClient;
  } catch (err) {
    throw new Error(`Failed to initialize LND client: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Gets LND node information
 * @returns Promise resolving to node info (pubkey, alias, block height, sync status)
 * @throws Error if LND is unavailable or request fails
 */
export async function getLndInfo(): Promise<{
  public_key?: string;
  alias?: string;
  version?: string;
  block_height?: number | null;
  synced_to_chain?: boolean;
}> {
  const { lnd } = getLndClient();

  try {
    const walletInfo = await withDeadline(
      "getLndInfo",
      () => getWalletInfo({ lnd }),
      LND_FAST_CALL_TIMEOUT_MS,
    );

    if (ENV.debug) {
      console.log("[lnd] wallet info:", walletInfo);
    }

    return {
      public_key: walletInfo.public_key,
      alias: walletInfo.alias,
      version: walletInfo.version,
      block_height: walletInfo.current_block_height ?? null,
      synced_to_chain: walletInfo.is_synced_to_chain ?? false,
    };
  } catch (error: any) {
    console.error("🔥 getWalletInfo error:", error);
    throw error;
  }
}

/**
 * Update the local node's public alias (gossiped via node_announcement).
 *
 * Thin wrapper over ln-service `updateAlias` so the two profile endpoints and
 * the startup re-assert share one typed call with consistent error surfacing.
 *
 * Preconditions (member-naming spec §4/§8, verified on Polar regtest 2026-06-16):
 *  - LND built with the `peersrpc` build tag (official Umbrel images include it).
 *  - `peers:write` permission — covered by the admin.macaroon this client loads.
 *  - LND version > 0.14.5 (unsupported below; current Umbrel clears this).
 *
 * Error surfacing from ln-service: missing peersrpc tag -> [400,
 * 'ExpectedPeersRpcLndBuildTagToUpdateAlias']; any other LND error -> [503,
 * 'UnexpectedErrorUpdatingNodeAlias', {err}]. Notably an EMPTY-STRING alias is
 * NOT a usable "unset": LND reports "unable to detect any new values to update
 * the node announcement" (proto3 scalar field presence), which surfaces here as
 * the 503 variant. The clear path therefore re-asserts the pubkey-hex default
 * (see clearNodeAlias) rather than passing "".
 *
 * For a non-empty alias LND gives that same answer only when the alias is
 * already set (every boot that re-asserts an unchanged name), so there it is
 * success. Any other LND error propagates.
 */
export async function updateNodeAlias(alias: string): Promise<void> {
  const { lnd } = getLndClient();
  try {
    await withDeadline(
      "updateNodeAlias",
      () => updateAlias({ lnd, alias }),
      LND_FAST_CALL_TIMEOUT_MS,
    );
  } catch (err) {
    if (alias === "" || !isNoNewValuesError(err)) throw err;
  }
}

/**
 * Returns true if an ln-service error is LND's "no new values to update"
 * response — the no-op described in updateNodeAlias. The set and clear paths
 * treat this as success (the alias is already at the requested value).
 */
function isNoNewValuesError(err: unknown): boolean {
  const text = JSON.stringify(err ?? "").toLowerCase();
  return text.includes("no new values") || text.includes("any new values");
}

/**
 * Clear the local node's public alias by re-asserting the pubkey-derived
 * default-looking value (§8 fallback (a)). Returns the default string applied.
 *
 * Idempotent: if the node's current alias already equals the default, the LND
 * call is skipped (avoids the proto3 "no new values" error on re-clear); if the
 * call is made and LND nonetheless reports "no new values", that is swallowed as
 * success. Any other LND error propagates.
 */
export async function clearNodeAlias(): Promise<string> {
  const { lnd } = getLndClient();
  const info = await withDeadline(
    "clearNodeAlias:read",
    () => getWalletInfo({ lnd }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
  if (!info.public_key) {
    throw new Error("LND wallet info missing public_key; cannot compute default alias");
  }
  const { lndDefaultAlias } = await import("../profile/aliasValidation");
  const defaultAlias = lndDefaultAlias(info.public_key);

  if (info.alias === defaultAlias) {
    return defaultAlias; // already at the default — nothing to broadcast.
  }
  try {
    await withDeadline(
      "clearNodeAlias:write",
      () => updateAlias({ lnd, alias: defaultAlias }),
      LND_FAST_CALL_TIMEOUT_MS,
    );
  } catch (err) {
    if (!isNoNewValuesError(err)) throw err;
  }
  return defaultAlias;
}

/**
 * Check if the local LND node has keysend enabled by inspecting
 * feature bit 55 in the getWalletInfo response.
 * Returns true if accept-keysend=true is set in LND config.
 * Falls back to false if features field is absent.
 */
export async function isKeysendEnabled(): Promise<boolean> {
  const { lnd } = getLndClient();
  const info = await withDeadline(
    "isKeysendEnabled",
    () => getWalletInfo({ lnd }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
  if (!info.features || !Array.isArray(info.features)) return false;
  const keysendBit = info.features.find((f) => f.bit === 55);
  return !!keysendBit?.is_known;
}

/**
 * Lists connected LND peers (read-only)
 */
export async function getLndPeers() {
  const { lnd } = getLndClient();
  return withDeadline(
    "getLndPeers",
    () => getPeers({ lnd }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
}

/**
 * Lists open LND channels (read-only)
 */
export async function getLndChannels() {
  const { lnd } = getLndClient();
  return withDeadline(
    "getLndChannels",
    () => getChannels({ lnd }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
}

/**
 * Gets LND invoices
 */
export async function getLndInvoices() {
  const { lnd } = getLndClient();
  return withDeadline(
    "getLndInvoices",
    () => getInvoices({ lnd }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
}

/**
 * One invoice's state in LND, by payment hash (lightning-tx findings 5, 6): a
 * pending receive row's late settle, or LND's cancel at expiry. A read, so
 * bounded; a timeout only means "ask again next tick".
 */
export async function getLndInvoice(paymentHash: string) {
  const { lnd } = getLndClient();
  return withDeadline(
    "getLndInvoice",
    () => getInvoice({ lnd, id: paymentHash }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
}

/** The payments LND has completed since a time (and before another, when given),
 *  newest first; `next` when there are more. */
export async function getLndPaymentsSince(createdAfter: string, createdBefore?: string) {
  const { lnd } = getLndClient();
  return withDeadline(
    "getLndPaymentsSince",
    () => getPayments({ lnd, created_after: createdAfter, created_before: createdBefore }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
}

/**
 * Gets LND forwarding history (routing revenue).
 *
 * ⚠ THE DEADLINE BOUNDS ONE PAGE, NOT THE OPERATION. syncForwardingHistory()
 * calls this in a do/while until the pagination token runs out, so the sync
 * tick's exposure here is pages × deadline, with no bound on the page count. Only
 * the first round reads the whole history; later ones read what is new.
 * Bounding the WALK is a per-tick budget, deliberately deferred — see
 * callDeadline.ts's composition note and lightning/syncTiming.ts.
 */
export async function getLndForwards(options?: {
  after?: string;
  before?: string;
  limit?: number;
  token?: string;
}) {
  const { lnd } = getLndClient();
  return withDeadline(
    "getLndForwards",
    () => getForwards({ lnd, ...options }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
}

/**
 * Gets confirmed on-chain balance.
 */
export async function getLndChainBalance() {
  const { lnd } = getLndClient();
  return withDeadline(
    "getLndChainBalance",
    () => getChainBalance({ lnd }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
}

/**
 * Creates an invoice on this node. Without a time, ln-service would take 3 hours.
 */
export async function createLndInvoice(tokens: number, description: string | undefined, expiresAt: Date) {
  const { lnd } = getLndClient();
  return withDeadline(
    "createLndInvoice",
    () => createInvoice({ lnd, tokens, description, expires_at: expiresAt.toISOString() }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
}

/**
 * Gets channels in pending state (opening/closing). Used for guardrail
 * accounting so pending capacity is correct even if channels were opened outside the app.
 */
export async function getLndPendingChannels() {
  const { lnd } = getLndClient();
  return withDeadline(
    "getLndPendingChannels",
    () => getPendingChannels({ lnd }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
}

/** The channels whose close is finished, with their closing transactions' ids. */
export async function getLndClosedChannels() {
  const { lnd } = getLndClient();
  return withDeadline(
    "getLndClosedChannels",
    () => getClosedChannels({ lnd }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
}

/**
 * Cooperatively (or force) closes a channel by its funding outpoint.
 * Returns the closing transaction ID once broadcast.
 *
 * ⚠ HELD — NO DEADLINE, DELIBERATELY. In HELD_UNBOUNDED_CALLS (callDeadline.ts).
 * A close broadcasts an on-chain transaction and a deadline cannot cancel it, so
 * timing out would leave us unsure whether the channel is closing. A cooperative
 * close also legitimately takes as long as the peer takes to respond.
 * Pinned by heldCalls.test.ts.
 */
export async function closeTreasuryChannel(
  transactionId: string,
  transactionVout: number,
  options?: { isForce?: boolean; chainFeeTokensPerVbyte?: number }
): Promise<{ transaction_id?: string }> {
  const { lnd } = getLndClient();
  const isForce = options?.isForce ?? false;
  return closeChannel({
    lnd,
    transaction_id: transactionId,
    transaction_vout: transactionVout,
    is_force_close: isForce,
    // A force close pays the fee already in the commitment transaction, and
    // ln-service refuses any fee setting on one (close_channel.js:80-81), so
    // neither the rate nor the maximum goes out on it (fee-estimates F1).
    // On a cooperative close the rate is a proposal to the peer (R2).
    tokens_per_vbyte: isForce ? undefined : options?.chainFeeTokensPerVbyte,
    // P17 (a): a cooperative close fails rather than pay above the 200 sat/vB
    // ceiling. ln-service ignores it on peer-initiated channels
    // (close_channel.js:19), which is most member channels (F2).
    max_tokens_per_vbyte: isForce ? undefined : FEE_RATE_CEILING_SAT_PER_VBYTE,
  });
}

/**
 * A past payment's state in LND, by payment hash (lightning-tx A3/A4): settled,
 * failed or still pending; rejects [404, 'SentPaymentNotFound'] when LND never
 * took the payment. A read, so bounded; a timeout only means "ask again later".
 */
export async function getLndPayment(paymentHash: string) {
  const { lnd } = getLndClient();
  return withDeadline(
    "getLndPayment",
    () => getPayment({ lnd, id: paymentHash }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
}

/**
 * Cancels an open invoice (lightning-tx A7), before its pending receive row is
 * deleted, so a deleted request can no longer be paid. Rejects on a settled
 * invoice. Idempotent in LND (an already-cancelled invoice succeeds), so a
 * timeout is safe: the delete is refused and can simply be tried again.
 */
export async function cancelLndInvoice(paymentHash: string) {
  const { lnd } = getLndClient();
  return withDeadline(
    "cancelLndInvoice",
    () => cancelHodlInvoice({ lnd, id: paymentHash }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
}

/**
 * Connects to a peer (optional - Phase 1 requires peer already connected).
 */
export async function connectToPeer(publicKey: string, socket?: string) {
  const { lnd } = getLndClient();
  if (socket) {
    await withDeadline(
      "connectToPeer",
      () => addPeer({ lnd, public_key: publicKey, socket }),
      // A remote dial, not a local read (A5): see LND_PEER_DIAL_TIMEOUT_MS.
      LND_PEER_DIAL_TIMEOUT_MS,
    );
  }
}

/**
 * Opens a channel from treasury to a peer.
 *
 * ⚠ HELD — NO DEADLINE, DELIBERATELY. In HELD_UNBOUNDED_CALLS (callDeadline.ts).
 * An open commits the funding transaction. A deadline cannot cancel it, so
 * timing out would leave capital committed with the caller believing it failed —
 * and the expansion-execution row would record a failure against a channel that
 * is in fact opening. Pinned by heldCalls.test.ts.
 */
export async function openTreasuryChannel(
  peerPubkey: string,
  capacitySats: number,
  options?: {
    isPrivate?: boolean;
    chainFeeTokensPerVbyte?: number;
    minConfirmations?: number;
    partnerSocket?: string;
  }
) {
  const { lnd } = getLndClient();
  return openChannel({
    lnd,
    partner_public_key: peerPubkey,
    local_tokens: capacitySats,
    is_private: options?.isPrivate ?? false,
    chain_fee_tokens_per_vbyte: options?.chainFeeTokensPerVbyte,
    min_confirmations: options?.minConfirmations,
    partner_socket: options?.partnerSocket,
  });
}

export interface LndWalletFunds {
  /** Confirmed bitcoin: what a send may spend. */
  confirmed_sats: number;
  /** Confirmed and unconfirmed together: what LND weighs its reserve against. */
  total_sats: number;
  /** What LND keeps back so it can close its public channels. */
  reserve_sats: number;
}

/**
 * The wallet's bitcoin and what LND keeps back from any send. ln-service's
 * getChainBalance makes the same call but drops the reserve, so LND is asked
 * directly. LND refuses a send that would leave `total_sats` under
 * `reserve_sats` (rpcserver.go sendCoinsOnChain, CheckReservedValueTx).
 */
export async function getLndWalletFunds(): Promise<LndWalletFunds> {
  const { lnd } = getLndClient();
  type Answer = { confirmed_balance: string; unconfirmed_balance: string; reserved_balance_anchor_chan?: string };
  const rpc = (lnd as unknown as {
    default: { walletBalance(req: object, cb: (err: unknown, res?: Answer) => void): void };
  }).default;
  return withDeadline(
    "getLndWalletFunds",
    () =>
      new Promise<LndWalletFunds>((resolve, reject) => {
        rpc.walletBalance({}, (err, res) => {
          if (err) return reject([503, "UnexpectedErrorGettingWalletFunds", { err }]);
          const confirmed = Number(res?.confirmed_balance);
          const total = confirmed + Number(res?.unconfirmed_balance);
          const reserve = Number(res?.reserved_balance_anchor_chan ?? 0);
          if (![confirmed, total, reserve].every(Number.isFinite)) {
            return reject([503, "UnexpectedWalletFundsAnswer"]);
          }
          resolve({ confirmed_sats: confirmed, total_sats: total, reserve_sats: reserve });
        });
      }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
}

/**
 * Gets pending (unconfirmed) on-chain balance.
 */
export async function getLndPendingChainBalance() {
  const { lnd } = getLndClient();
  return withDeadline(
    "getLndPendingChainBalance",
    () => getPendingChainBalance({ lnd }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
}

/**
 * Gets on-chain transaction history from LND.
 */
export async function getLndChainTransactions() {
  const { lnd } = getLndClient();
  return withDeadline(
    "getLndChainTransactions",
    () => getChainTransactions({ lnd }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
}

/**
 * On-chain transactions confirmed ABOVE `afterHeight` (plus unconfirmed ones),
 * a height window over the wallet history. Used by the subscription detector
 * as a txid → (confirming block hash, height) lookup, and for the raw
 * transactions a payment already spent is read from (subscription/detector.ts
 * header). `tokens` is net per transaction: never a payment's amount.
 *
 * A separate wrapper so GET /api/node/onchain-status keeps its whole-history
 * getLndChainTransactions() unchanged.
 *
 * ⚠ `afterHeight < 1` ASKS FOR THE WHOLE HISTORY. ln-service sends a start
 * height only when `after` is truthy (`start_height: !!after ? after + 1 :
 * undefined`, lightning/lnd_methods/onchain/get_chain_transactions.js), so
 * `after: 0` already means "from genesis". It is omitted here rather than
 * passed, so that reading is explicit. A superset is still a correct lookup;
 * it is only slower, and on any chain past its first few blocks it never
 * happens.
 */
export async function getLndChainTransactionsAfter(afterHeight: number) {
  const { lnd } = getLndClient();
  const args = afterHeight >= 1 ? { lnd, after: afterHeight } : { lnd };
  return withDeadline(
    "getLndChainTransactionsAfter",
    () => getChainTransactions(args),
    LND_FAST_CALL_TIMEOUT_MS,
  );
}

/**
 * The raw 80-byte header (hex) of the block with this hash. chainrpc; per
 * ln-service's own note, "not supported on LND 0.17.0 and below".
 * The subscription detector reads the block's nTime from it.
 */
export async function getLndBlockHeader(blockHash: string): Promise<{ header: string }> {
  const { lnd } = getLndClient();
  return withDeadline(
    "getLndBlockHeader",
    () => getBlockHeader({ lnd, id: blockHash }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
}

/**
 * The raw block (hex) with this hash. The subscription detector's fallback
 * when getLndBlockHeader fails: the header is the block's first 80 bytes.
 * Its own, longer deadline — a whole block is not a 3s-class read.
 */
export async function getLndBlock(blockHash: string): Promise<{ block: string }> {
  const { lnd } = getLndClient();
  return withDeadline(
    "getLndBlock",
    () => getBlock({ lnd, id: blockHash }),
    LND_BLOCK_FETCH_TIMEOUT_MS,
  );
}

/**
 * Generates a fresh native-segwit (bech32) on-chain receiving address.
 * Each Coinbase Onramp session should use a new address.
 */
export async function createLndChainAddress(): Promise<{ address: string }> {
  const { lnd } = getLndClient();
  return withDeadline(
    "createLndChainAddress",
    () => createChainAddress({ lnd, format: "p2wpkh" }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
}

/**
 * Every address the node's own wallet has made, used or not (walletrpc ListAddresses:
 * "every created address for an account", LND 0.16 and later). Auto-Buy asks whether
 * its withdrawal address is still the wallet's, and Withdraw whether the address it
 * was given is.
 */
export async function getLndChainAddresses(timeoutMs = LND_FAST_CALL_TIMEOUT_MS): Promise<string[]> {
  const { lnd } = getLndClient();
  const { addresses } = await withDeadline(
    "getLndChainAddresses",
    () => getChainAddresses({ lnd }),
    timeoutMs,
  );
  return addresses.map((a) => a.address);
}

/**
 * Does the node's own wallet hold this address's key? LND signs a fixed text with it
 * (walletrpc SignMessageWithAddr, LND 0.16 and later): one lookup, as quick with 50,000
 * addresses as with one, where the list above takes LND about 0.8 ms for each. A
 * signature is proof. `false` proves nothing: not its address, or LND couldn't say.
 * Nothing is sent, and the text starts with LND's "Bitcoin Signed Message:", so the
 * signature is good for nothing else.
 */
export async function ownsLndChainAddress(address: string): Promise<boolean> {
  try {
    const { lnd } = getLndClient();
    await withDeadline(
      "ownsLndChainAddress",
      () => signChainAddressMessage({ lnd, address, message: "Is this address my own?" }),
      LND_FAST_CALL_TIMEOUT_MS,
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Sends a fixed amount of on-chain sats to a destination address from
 * the local LND wallet. Used by the subscription pay-from-node flow
 * (POST /api/subscription/pay-from-node) — the member pays their own
 * subscription deposit address from their node's on-chain wallet.
 *
 * Returns the broadcast transaction's id (the txid). It goes out at the named
 * rate, in whole sat/vB, and the rate is required: without one LND asks its own
 * estimator at the moment of sending, which answers 25 when it knows nothing.
 *
 * ⚠ HELD — NO DEADLINE, DELIBERATELY. In HELD_UNBOUNDED_CALLS (callDeadline.ts).
 * This is the sharpest case of the six: it broadcasts a member's subscription
 * payment. A deadline cannot cancel the broadcast, so timing out would release
 * payFromNode.ts's send lock with the transaction possibly already on the wire,
 * and the next tick would pay again. payFromNode.ts:183-187 accepts double-send
 * risk only across an API restart — a rare event; a routine timeout would make
 * it routine. Pinned by heldCalls.test.ts.
 */
export async function sendLndToChainAddress(
  address: string,
  tokens: number,
  satPerVbyte: number,
): Promise<{ id: string; tokens: number; is_confirmed: boolean }> {
  const { lnd } = getLndClient();
  return sendToChainAddress({
    lnd,
    address,
    tokens,
    fee_tokens_per_vbyte: satPerVbyte,
  });
}

/**
 * Returns the current estimated on-chain fee RATE (sats per vByte) for
 * a given confirmation target. This is a rate, not a total fee — the
 * caller multiplies by an estimated transaction vsize. It is 25 for every
 * target when LND has no estimate, with no error (fees/feeEstimates.ts, O7).
 */
export async function getLndChainFeeRate(
  confirmationTarget = 6,
): Promise<{ tokens_per_vbyte: number }> {
  const { lnd } = getLndClient();
  return withDeadline(
    "getLndChainFeeRate",
    () => getChainFeeRate({ lnd, confirmation_target: confirmationTarget }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
}

/** The lowest fee rate (sats per vByte) LND lets a payment have: a named rate
 *  under it is refused. Not there before LND 0.18.3, where this throws. */
export async function getLndMinRelayFeeRate(): Promise<{ tokens_per_vbyte: number }> {
  const { lnd } = getLndClient();
  return withDeadline("getLndMinRelayFeeRate", () => getMinimumRelayFee({ lnd }), LND_FAST_CALL_TIMEOUT_MS);
}

/**
 * Lists unspent on-chain UTXOs known to LND, with per-output address
 * and amount. Used by the subscription-rail detector (filtered to
 * subscription deposit addresses) and by `getDeployableChainBalance()`
 * (sum of unswept subscription receipts).
 */
export async function getLndUtxos(args: { min_confirmations?: number } = {}) {
  const { lnd } = getLndClient();
  return withDeadline(
    "getLndUtxos",
    () => getUtxos({ lnd, ...args }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
}

/**
 * Signs a message with LND's identity key (secp256k1 ECDSA on a
 * sha256d hash). Used by the subscription entitlement-token member
 * auth to prove control of the local node's pubkey.
 */
export async function lndSignMessage(message: string): Promise<string> {
  const { lnd } = getLndClient();
  const { signature } = await withDeadline(
    "lndSignMessage",
    () => signMessage({ lnd, message }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
  return signature;
}

/**
 * Verifies a signed message and returns the pubkey that signed it.
 * Used by the treasury's challenge-auth middleware on
 * `/api/subscription/token` to authenticate the requester. The pubkey
 * the caller claims must equal the pubkey returned by this call.
 *
 * ⚠ LND's `valid` flag is ignored on purpose. It is true only when the signer
 * is in the public graph with active channels, and members are not in it, so
 * honouring it would refuse every member. `signed_by` alone is the check.
 */
export async function lndVerifyMessage(
  message: string,
  signature: string,
): Promise<string> {
  const { lnd } = getLndClient();
  const { signed_by } = await withDeadline(
    "lndVerifyMessage",
    () => verifyMessage({ lnd, message, signature }),
    LND_FAST_CALL_TIMEOUT_MS,
  );
  return signed_by;
}

/**
 * Preflight probe: checks whether a Lightning payment can route from
 * any known Loop swap server to the local node for a given amount.
 *
 * Uses queryRoutes with source_pub_key (via ln-service's `start` param)
 * to simulate the route FROM the server TO us, using the local gossip graph.
 * The route necessarily passes through treasury's external channels.
 *
 * Never throws — returns a result object.
 */
export async function probeRouteToLoopServer(
  merchantPubkey: string,
  amountSat: number,
): Promise<{ routable: boolean; serverPubkey?: string; error?: string }> {
  let lnd: any;
  try {
    ({ lnd } = getLndClient());
  } catch (err) {
    return {
      routable: false,
      error: `LND unavailable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const servers = ENV.loopServerPubkeys;

  // ⚠ THE DEADLINE IS PER SERVER, NOT PER PROBE. This loops over every
  // configured Loop server, so the worst case is servers.length × the gossip
  // deadline, not one deadline. Same composition caveat as the paginated reads
  // and the sync tick — see callDeadline.ts's header.
  for (const serverPubkey of servers) {
    try {
      const result = await withDeadline(
        "probeRouteToLoopServer",
        () => getRouteToDestination({
          lnd,
          destination: merchantPubkey,
          tokens: amountSat,
          start: serverPubkey,
        }),
        LND_GOSSIP_CALL_TIMEOUT_MS,
      );
      if (result?.route) {
        return { routable: true, serverPubkey };
      }
    } catch {
      // No route from this server — try next
      continue;
    }
  }

  return {
    routable: false,
    error: `No route found from any Loop server (${servers.length} checked) to ${merchantPubkey.slice(0, 12)}... for ${amountSat} sats`,
  };
}

/**
 * Loop Out sibling of probeRouteToLoopServer (above), which serves Loop In
 * and is NOT edited: per the "build a sibling" precedent
 * (CROSS_ARC_CONSTRAINTS.md, the withProbeTimeout entry), a base another path
 * stands on is not changed. This sibling records its divergence here:
 *
 *  · DIRECTION: local node → `destination`, the way a Loop Out's swap and
 *    prepay payments travel. The Loop In probe runs server → local.
 *  · ONE DESTINATION per call, chosen by the caller (the quote's
 *    swap_payment_dest first, then the configured Loop servers — see
 *    loopOutPrechecks.ts). The Loop In probe loops over ENV.loopServerPubkeys
 *    itself.
 *  · RETURNS THE ROUTE'S FEE, which the caller checks against the routing cap.
 *  · OPTIONAL outgoing channel, so a swap pinned to a channel is probed over
 *    that channel.
 *
 * No max_fee is passed: a route over the cap must come back as a route over
 * the cap, not as "no route". Never throws; an error is reported as not
 * routable (the caller then falls back or refuses — fail closed).
 */
export async function probeLoopOutPaymentRoute(
  destination: string,
  amountSat: number,
  outgoingChannel?: string,
): Promise<{ routable: true; feeSat: number } | { routable: false; error?: string }> {
  let lnd: any;
  try {
    ({ lnd } = getLndClient());
  } catch (err) {
    return {
      routable: false,
      error: `LND unavailable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  try {
    const result = await withDeadline(
      "probeLoopOutPaymentRoute",
      () => getRouteToDestination({
        lnd,
        destination,
        tokens: amountSat,
        ...(outgoingChannel ? { outgoing_channel: outgoingChannel } : {}),
      }),
      LND_GOSSIP_CALL_TIMEOUT_MS,
    );
    if (result?.route) {
      return { routable: true, feeSat: Number(result.route.fee) };
    }
    return { routable: false };
  } catch (err) {
    return { routable: false, error: err instanceof Error ? err.message : String(err) };
  }
}
