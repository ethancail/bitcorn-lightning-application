import http from "http";
import net from "net";
import { PORTS } from "./config/ports";
import { initDb, db } from "./db";
import { runMigrations } from "./db/migrate";
import { persistNodeInfo } from "./lightning/persist";
import { syncLndState } from "./lightning/sync";
import { payInvoice } from "./lightning/pay";
import { getHubChannelForDisplay } from "./lightning/hubChannel";
import { capacityOf } from "./lightning/capacity";
import { getBtcUsd, startBtcUsdRefresh } from "./price/btcUsdCache";
import { assertActiveMember } from "./utils/membership";
import { assertRateLimit } from "./utils/rate-limit";
import {
  CONTACT_PUBKEY_REFUSAL,
  findContactByPubkey,
  normalizeContactPubkey,
  type ContactRow,
} from "./utils/contact-pubkey";
import { insertOutboundPayment } from "./lightning/persist-payments";
import { decodePaymentRequest } from "ln-service";
import { getChannels, getPeers, getNodeInfo } from "./api/read";
import { getTreasuryMetrics } from "./api/treasury";
import { getChannelMetrics } from "./api/treasury-channel-metrics";
import { getPeerScores } from "./api/treasury-peer-scoring";
import { computeDynamicFeeAdjustments, logChannelFeeAdjustments } from "./api/treasury-dynamic-fees";
import { applyDynamicFees } from "./lightning/fees";
import {
  getRotationCandidates,
  createRotationExecution,
  updateRotationExecution,
  getRotationExecutions,
} from "./api/treasury-rotation";
import { getTreasuryAlerts } from "./api/treasury-alerts";
import { assertDailyLossCapNotExceeded, DailyLossCapError } from "./utils/loss-cap";
import {
  getTreasuryFeePolicy,
  setTreasuryFeePolicy,
  markTreasuryFeePolicyApplied,
} from "./api/treasury-fee-policy";
import { getLiquidityHealth } from "./api/treasury-liquidity-health";
import {
  createExpansionExecution,
  updateExpansionExecution,
  getExpansionExecution,
} from "./api/treasury-expansion";
import {
  getCapitalPolicy,
  setCapitalPolicy,
  CapitalPolicyValidationError,
} from "./api/treasury-capital-policy";
import {
  assertCanExpand,
  CapitalGuardrailError,
} from "./utils/capital-guardrails";
import { getLndClient, getLndChainBalance, getLndPendingChainBalance, getLndChainTransactions, getLndPeers, getLndChannels, getLndPendingChannels, openTreasuryChannel, closeTreasuryChannel, connectToPeer, createLndChainAddress, isKeysendEnabled, getLndChainFeeRate, updateNodeAlias, clearNodeAlias, lndSignMessage } from "./lightning/lnd";
// One route handler in this file calls ln-service DIRECTLY off getLndClient()'s
// handle instead of through an lnd.ts wrapper (POST /api/pay's decode). It
// bypasses the wrappers' deadlines, so it binds its own. (The gossip alias
// lookup that POST /api/contacts/sync-peers used to make here now lives in
// lightning/nodeAlias.ts, which binds its own deadline.)
import { withDeadline, LND_GOSSIP_CALL_TIMEOUT_MS } from "./lightning/callDeadline";
// Shared error unwrapper. ln-service throws [503, 'Name', {err}] ARRAYS whose
// top-level .message/.code/.details are all undefined, so `err.message` at a
// catch site prints nothing — and String(err) on the array yields
// "503,Name,[object Object]". lndFaultDetail flattens it properly.
import { lndFaultDetail } from "./lightning/lndHealth";
import { channelDataFreshness } from "./api/memberStatsFreshness";
import { getMemberCosts } from "./api/member-costs";
import { readLocalCertExpiry } from "./lightning/readCertExpiry";
import { certExpiryLevel, certExpiryMessage } from "./lightning/certExpiry";
import { getLndVersion, nodeUpdateNoticeText } from "./lightning/lndVersion";
import { runTimeoutBoundLndProbe } from "./lightning/lndProbeRoute";
import { normalizeAlias, validateAliasFormat, isAliasBlocked, lndDefaultAlias } from "./profile/aliasValidation";
import { getBlockedAliasList, getMemberProfile, recordAliasIntent, markAliasApplied, clearMemberAliasRow, setBitcornName } from "./profile/profileStore";
import { normalizeBitcornName, validateBitcornName } from "./profile/nameValidation";
import { ENV } from "./config/env";
import { applyTreasuryFeePolicy } from "./lightning/fees";
import { assertTreasury, assertNonEmpty, assertMember } from "./utils/role";
import { getRebalanceExecutions } from "./api/treasury-rebalance-executions";
import { getCoinbaseSessionToken } from "./api/coinbase-onramp";
import {
  MANUAL_METRIC_KEYS,
  recordCalendarSubmission,
  listValuesForDay,
  summarizeDateRange,
  updateSyncStatus,
  listLatestPerMetric,
  type ManualMetricKey,
} from "./valuation/manualInputStore";
import { postManualInputToWorker, postRefreshToWorker } from "./valuation/workerClient";
import { isLoopAvailable, getLoopOutTerms, getLoopOutQuote } from "./lightning/loop";
import { executeLoopOut, autoLoopOutRebalance, LoopOutError, checkLoopOutPreconditions } from "./lightning/rebalance-loop";
import { startRebalanceScheduler } from "./lightning/rebalance-scheduler";
import { startScheduler, runTick, ensureWithdrawAddress, runCatchUp, computeMissedSummary, currentDecision } from "./autoBuy/scheduler";
import { fundsCoverage, intendedBuyUsd, isStale as isSnapshotStale, readKrakenSnapshot, writeKrakenSnapshot } from "./autoBuy/balanceSnapshot";
import { entitlementOf } from "./autoBuy/entitlement";
import {
  DAYS_PER_YEAR, GENESIS_DATE, LARGEST_MULTIPLIER, POWER_LAW_A, POWER_LAW_B, SPOT_MAX_AGE_MS, TIERS,
  fairValueUsd, tierForRatio, usableSpotUsd,
} from "./autoBuy/powerLaw";
import {
  getActiveAlerts,
  getAlertHistory,
  getBadgeCount,
  dismissAlert,
} from "./autoBuy/alertStore";
import { listAccounts } from "./autoBuy/coinbaseClient";
import { encrypt, decrypt } from "./autoBuy/credentials";
import * as caps from "./autoBuy/caps";
import { activePolicy, activeProvider } from "./autoBuy/exchange";
import { holdSecondsFor, withHoldEnd } from "./autoBuy/hold";
import { krakenNonceSource } from "./autoBuy/krakenNonce";
import { KRAKEN_BALANCE_KEYS, krakenGetBalances, type KrakenAuth, type KrakenFailure } from "./autoBuy/krakenClient";
import { minimumBuyWarning, resolveKrakenWithdrawAddress, verifyKrakenKey, type AddressResolution, type MinimumWarning } from "./autoBuy/krakenSetup";
import { classifyKrakenFailure } from "./autoBuy/krakenProvider";

// ── kraken-autobuy P4d helpers for the Kraken credential routes ─────────────

/** A Kraken call that failed during key setup → the route's status, as Coinbase's routes do: 401 for a refused key, 502 otherwise. */
function krakenSetupFailureStatus(f: KrakenFailure): number {
  return classifyKrakenFailure(f) === "auth" ? 401 : 502;
}

function krakenFailureDetail(f: KrakenFailure): string {
  return f.kind === "api_error" ? f.errors.join("; ") : f.kind === "http_error" ? `http_${f.httpStatus}` : f.kind === "timeout" ? "timeout" : f.detail;
}

/** The setup-time STOP 2 warning for the node's current settings (D-P4-13): live, never stored. */
async function krakenMinimumWarning(): Promise<MinimumWarning | null> {
  const cfg = db.prepare(`SELECT base_unit_usd FROM autobuy_config WHERE id = 1`).get() as
    | { base_unit_usd: number }
    | undefined;
  if (!cfg) return null;
  // powerlaw-dca R6: the decision price, not the Worker's valuation price.
  return minimumBuyWarning(cfg.base_unit_usd, usableSpotUsd(getBtcUsd()));
}

/**
 * The run columns the status and history routes serve (powerlaw-dca R10, R24):
 * the tier in `multiplier`, and the decision behind it. `z_score` and `zone`
 * are no longer served; the columns stay in the database (S7).
 */
const RUN_DECISION_SELECT = "multiplier, decision_price_usd, model_a, model_b, fair_value_usd, ratio";

/** The config row as the API serves it: everything but the fixed multipliers (R24). */
function serveConfigRow<T extends Record<string, unknown>>(row: T): Omit<T, "zone_multipliers"> {
  const { zone_multipliers: _fixed, ...rest } = row;
  return rest;
}

/**
 * After an address lookup: store the resolved method and address ids and, when
 * Kraken is the active provider, set or clear the whitelist the scheduler and
 * /enable gate on. Not matched → the ids are NULL, so /enable refuses
 * (address_not_whitelisted) until the farm saves the node's address in Kraken.
 */
function applyKrakenAddress(resolution: AddressResolution): void {
  const matched = resolution.status === "matched" ? resolution : null;
  db.prepare(`UPDATE kraken_credentials SET withdraw_method_id = ?, withdraw_address_id = ? WHERE id = 1`)
    .run(matched?.methodId ?? null, matched?.addressId ?? null);
  if (activeProvider(db) === "kraken") {
    db.prepare(`UPDATE autobuy_config SET withdraw_address_whitelisted_at = ? WHERE id = 1`)
      .run(matched ? Math.floor(Date.now() / 1000) : null);
  }
}
import {
  getCurrent,
  getHistory,
  getInputs,
  type ValuationFetchError,
} from "./autoBuy/valuationClient";

// Maps a ValuationFetchError to an appropriate HTTP status + body shape
// for the /api/valuation/* routes. Each Worker-side failure mode gets a
// distinct status so the frontend can render a tailored message
// ("subscription tier insufficient" vs "Worker unreachable" vs "not
// subscribed") instead of the generic "valuation_unavailable" that
// every cause used to collapse to. Body shape: { error: <kind>,
// detail?: string } — error code matches the union discriminator
// 1:1 so the frontend can switch on it directly.
function mapValuationErrorToHttp(error: ValuationFetchError): {
  status: number;
  body: { error: string; detail?: string };
} {
  switch (error.kind) {
    case "scope_insufficient":
      // 403 — token authenticated but doesn't cover this endpoint's
      // required scope. Member's subscription tier is below `current`.
      return { status: 403, body: { error: "scope_insufficient" } };
    case "auth_missing":
      // 401 — no Bearer at all. Most likely the node never completed
      // its first token refresh (no subscription row on treasury, or
      // treasury was unreachable at every refresh attempt so far).
      return { status: 401, body: { error: "auth_missing" } };
    case "auth_invalid":
      // 401 — token present but failed validation. Transient forms
      // (expired/bad_signature) self-heal via workerFetch's retry;
      // a persistent surface means the token is structurally wrong.
      return { status: 401, body: { error: "auth_invalid", detail: error.detail } };
    case "upstream_error":
      // 502 — Worker reached us but its upstream (Coinbase, etc.)
      // failed. Distinguishes "Worker broken" from "Worker unreachable".
      return {
        status: 502,
        body: { error: "upstream_error", detail: `Worker returned ${error.status}` },
      };
    case "worker_unreachable":
      // 503 — couldn't talk to the Worker at all (DNS, timeout, etc.).
      return { status: 503, body: { error: "worker_unreachable", detail: error.detail } };
    case "worker_not_configured":
      // 503 — operator hasn't set COINBASE_WORKER_URL on this node.
      return { status: 503, body: { error: "worker_not_configured" } };
  }
}
import {
  createPaymentInvoice,
  payNetworkInvoice,
  getNetworkPayments,
  syncNetworkInvoiceSettlements,
  decodeInvoice,
} from "./lightning/network-payments";
import {
  getLiquidityStatus as getMemberLiquidityStatus,
  getLiquidityHistory as getMemberLiquidityHistory,
} from "./memberAdvisor/liquidityAdvisorRoutes";
import {
  acknowledgeFirstRun,
  getFirstRunAcknowledgedAt,
} from "./subscription/firstRunGate";
import { backfillExistingMembers } from "./subscription/backfill";
import { getSubscriptionPolicy } from "./subscription/policy";
import { scanSubscriptionDeposits } from "./subscription/detector";
import { assertTier2RoutingAllowed } from "./subscription/tier2Gate";
import { startTier3Scheduler } from "./subscription/tier3Scheduler";
import { startAutoPayScheduler } from "./subscription/autoPayScheduler";
import {
  getAutoPayConfig,
  setAutoPay,
  acknowledgePriceChange,
} from "./subscription/autoPayHandler";
import {
  getAlertHistory as getAutoPayAlertHistory,
  dismissAlert as dismissAutoPayAlert,
} from "./subscription/autoPayAlertStore";
import { verifyChallengeSignature, ChallengeAuthError, type ChallengeVerificationResult } from "./subscription/challengeAuth";
import { processMemberName, listPrivateNames, getTreasuryNameStatus } from "./subscription/memberName";
import { issueTokenForPubkey } from "./subscription/tokenIssuance";
import { getTreasuryPublicKeyForCloudflare } from "./subscription/treasuryKeypair";
import {
  startTokenRefreshScheduler,
  getResolvedTreasuryBaseUrl,
  getCachedToken,
  refreshLocalToken,
} from "./subscription/tokenRefresh";
import { workerFetch, WorkerFetchError } from "./lib/workerFetch";
import { readFeeEstimates, WORKER_FEES_TIMEOUT_MS } from "./fees/feeEstimates";
import { checkFeeRate, isFeeRateTooLowRefusal, FEE_RATE_BELOW_NETWORK_MINIMUM } from "./fees/feeRateRule";
import { lookupNodeAlias } from "./lightning/nodeAlias";
import {
  listPublicAliases,
  refreshPublicAliases,
  PublicAliasRefreshInProgressError,
} from "./subscription/publicAlias";
import { fetchDaybreakEdition, mapDaybreakErrorToHttp } from "./daybreak/editionClient";
import { handleDaybreakEditorProxy } from "./daybreak/editorProxy";
import { startBaseSyncLoop } from "./base/sync";
import {
  handleBalance as handleStablecoinBalance,
  handleChallenge as handleStablecoinChallenge,
  handleContractState as handleStablecoinContractState,
  handleSettlements as handleStablecoinSettlements,
  handleSyncCursor as handleStablecoinSyncCursor,
  handleWalletRegister as handleStablecoinWalletRegister,
  handleWalletStatus as handleStablecoinWalletStatus,
  handleWalletUnregister as handleStablecoinWalletUnregister,
} from "./stablecoin/handlers";
import { handleRailFeeRevenue } from "./stablecoin/feeRevenue";
import { sweepExpiredChallenges } from "./stablecoin/nonceStore";
import { startKeypairSyncCheck } from "./subscription/keypairSyncCheck";
import { isAcceptorRefusal, startChannelAcceptor } from "./lightning/channelAcceptor";
import {
  fetchLocalSubscriptionStatus,
  fetchVerifiedTreasuryStatus,
  ownNodePubkey,
} from "./subscription/memberStatusClient";
import { STATUS_NONCE_HEADER, buildSignedStatusResponse, parseStatusBytes } from "./subscription/statusSignature";
import { getCurrentPin } from "./subscription/depositAddressPin";
import { SUBSCRIPTION_PRICE_CAP_SATS } from "./subscription/priceCap";
import {
  isAdminMemberQuery,
  ADMIN_QUERY_REJECTION,
} from "./subscription/adminQueryGuard";
import {
  CONFIRMATION_HEADER,
  classifyMutation,
  findConfirmedRoute,
  verifyConfirmation,
} from "./utils/action-confirmation";
import { readRawBody, withReplayableBody } from "./utils/request-replay";
import {
  verifyEntitlementToken,
  extractBearerToken,
  JwtVerificationError,
} from "./subscription/jwtVerify";
import {
  computeSubscriptionStatusForPubkey,
  mapJwtErrorToFastPath,
} from "./subscription/statusHandler";
import { computePaymentHistoryForPubkey } from "./subscription/paymentsHandler";
import {
  deriveLocalMemberStatus,
  estimateFeeSats,
  errorHttpStatus,
  executePayFromNode,
  parseStatusForPayment,
  payTargetRefusal,
} from "./subscription/payFromNode";
import { pendingPaymentOf } from "./subscription/pendingPayment";
import { computeMembersListForTreasury } from "./subscription/adminMembersHandler";
import { computeSubscriptionRevenueForTreasury } from "./subscription/revenueHandler";
import { observeTierForTransition } from "./subscription/transitionObserver";
import { startMemberAdvisorScheduler } from "./memberAdvisor/advisorScheduler";
import {
  handleMemberLoopOutQuote,
  handleMemberLoopOut,
  handleMemberLoopInQuote,
  handleMemberLoopIn,
  handleGetSwap,
  handleSwapHistory,
  handleSwapLimits,
  handleAdminLoopOutQuote,
  handleAdminLoopOut,
  handleAdminSwapList,
  handleAdminGetSwap,
} from "./swaps/swapRoutes";
import { startSwapPoller } from "./swaps/swapPoller";
import { nodeLightningBalances } from "./api/nodeBalances";
import { handleTransferSettingsGet, handleTransferSettingsPatch } from "./transfers/transferSettingsRoutes";
import { maybeSampleFeeEstimate } from "./transfers/feeSamples";
import { handleSwapOptions } from "./swaps/swapOptions";

// Boot-only side effects. These used to run at module scope, so merely
// importing this file opened the DB, applied migrations, reached for LND and
// left a live 15s interval running — which is why no test could import it.
// They now run only from main(), behind the require.main guard at the bottom
// of this file. Order of effects is unchanged. Exported only so
// index.challengeSweep.test.ts can drive the same boot path main() runs.
export function bootSideEffects(): void {
  initDb();
  runMigrations();

  // Delete expired SIWE wallet-registration challenges: once now, then hourly,
  // on every node (bootSideEffects has no role check). A failed sweep logs and
  // is retried next hour; it never breaks boot. The timer is unref'd so it
  // never holds the process open on its own.
  const sweepChallenges = () => {
    try {
      const removed = sweepExpiredChallenges();
      if (removed > 0) console.log(`[stablecoin] swept ${removed} expired SIWE challenge(s)`);
    } catch (err: any) {
      console.warn("[stablecoin] expired-challenge sweep failed:", err?.message ?? err);
    }
  };
  sweepChallenges();
  setInterval(sweepChallenges, 60 * 60 * 1000).unref();

  persistNodeInfo().catch(err => {
    console.warn("[lnd] unable to persist node info:", err.message);
  });

  (async () => {
    try {
      await syncLndState();
      // Subscription detection runs after LND sync resolves so the
      // address-set / channel-state it joins on is fresh. No-op (with a
      // skipped_reason) when the operator hasn't acknowledged the
      // first-run gate yet — see app/api/src/subscription/firstRunGate.ts.
      await scanSubscriptionDeposits();
      console.log("[lnd] initial sync complete");
    } catch (err: any) {
      console.warn("[lnd] initial sync failed:", err?.message ?? String(err), err?.details ?? "", err?.code ?? "");
    }

    setInterval(() => {
      syncLndState()
        .then(() => scanSubscriptionDeposits())
        .catch(err =>
          console.warn("[lnd] periodic sync failed:", err?.message ?? String(err), err?.details ?? "", err?.code ?? "")
        );
      // Drive-mode P3 (R40(8)): a read-only fee-estimate sample for "calm",
      // at most one per 10 minutes (transfers/feeSamples.ts). Off the sync
      // chain, so it can neither delay nor fail it.
      maybeSampleFeeEstimate().catch((err) =>
        console.warn("[feeSamples] sample failed:", err?.message ?? String(err)),
      );
    }, 15000);
  })();
}

// Private address ranges, tested as parsed addresses. The old check matched the
// hostname's TEXT (startsWith("10.") …), so a public DNS name such as
// `10.attacker.example` passed as private.
const PRIVATE_ORIGIN_ADDRESSES = new net.BlockList();
PRIVATE_ORIGIN_ADDRESSES.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE_ORIGIN_ADDRESSES.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE_ORIGIN_ADDRESSES.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE_ORIGIN_ADDRESSES.addSubnet("100.64.0.0", 10, "ipv4"); // CGNAT, used by Tailscale
PRIVATE_ORIGIN_ADDRESSES.addSubnet("127.0.0.0", 8, "ipv4");
PRIVATE_ORIGIN_ADDRESSES.addAddress("::1", "ipv6");
PRIVATE_ORIGIN_ADDRESSES.addSubnet("fc00::", 7, "ipv6"); // ULA, incl. Tailscale's fd7a:115c:a1e0::/48

// An IP literal inside a private range, `localhost`, or a `.local` mDNS name.
// Anything unparseable is rejected.
function isPrivateOrigin(origin: string): boolean {
  let hostname: string;
  try {
    hostname = new URL(origin).hostname;
  } catch {
    return false;
  }
  hostname = hostname.replace(/^\[(.*)\]$/, "$1");
  const family = net.isIP(hostname);
  if (family === 4) return PRIVATE_ORIGIN_ADDRESSES.check(hostname, "ipv4");
  if (family === 6) return PRIVATE_ORIGIN_ADDRESSES.check(hostname, "ipv6");
  return hostname === "localhost" || hostname.endsWith(".local");
}

// The refusal for a mutation that a cross-site page could have sent, or null to
// let it through. A present Origin must pass isPrivateOrigin — the same rule the
// preflight uses — and the Content-Type's media type must be application/json,
// compared without parameters (`; charset=…`) and without case. A missing
// Content-Type is refused: it is exactly what a bodiless cross-site POST sends.
function refuseCrossSiteMutation(
  req: http.IncomingMessage
): { status: 403 | 415; error: string } | null {
  const origin = req.headers.origin;
  if (origin !== undefined && !isPrivateOrigin(origin)) {
    return { status: 403, error: "cross_site_refused" };
  }
  const mediaType = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (mediaType !== "application/json") {
    return { status: 415, error: "unsupported_content_type" };
  }
  return null;
}

// CORS, split out of the request handler so the confirmation gate can run
// AFTER the headers are set. That ordering is load-bearing: a 400/409 from the
// gate is a response the dashboard has to be able to READ, and without
// Access-Control-Allow-Origin the browser hands the page an opaque failure
// instead of the refusal reason.
//
// Returns true when the request is fully handled (preflight) and dispatch must
// not run.
function applyCorsAndPreflight(
  req: http.IncomingMessage,
  res: http.ServerResponse
): boolean {
  // CORS — allow private/local network origins (Umbrel, Tailscale, LAN, localhost).
  // This is a BROWSER boundary, not a network one: the API is not only reachable
  // privately (a treasury on the `tunnel` compose profile serves it at a public
  // hostname), and port 3101 has no caller authentication — so this check is
  // what keeps a page on someone else's site from reading responses or passing
  // the preflight that x-bitcorn-confirm forces on capital routes.
  const origin = req.headers.origin;
  // The answer depends on Origin, so caches must key on it.
  res.setHeader("Vary", "Origin");
  if (!origin) {
    // No Origin header = same-origin or non-browser client — always allow
    res.setHeader("Access-Control-Allow-Origin", "*");
  } else if (isPrivateOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
  // Public origins get no Access-Control-Allow-Origin → browser blocks them
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
  // CONFIRMATION_HEADER must be listed or the browser blocks the very request
  // the gate exists to check — the preflight would fail before it is sent.
  res.setHeader("Access-Control-Allow-Headers", `Content-Type,${CONFIRMATION_HEADER}`);

  // Handle preflight
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return true;
  }
  return false;
}

// Per-action confirmation gate + dispatch.
//
// Exported so tests can drive routes directly without booting a listener.
// Everything from /health down lives in dispatchRequest and is unchanged; this
// wrapper is the only thing between the socket and that chain.
export async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  if (applyCorsAndPreflight(req, res)) return;

  const method = req.method ?? "";
  const url = req.url ?? "";

  // Reads pass through untouched — no buffering, no classification.
  if (method === "GET" || method === "HEAD") return dispatchRequest(req, res);

  // CROSS-SITE MUTATION GUARD. CORS stops a page READING the reply, not the
  // request RUNNING: a browser sends a POST whose type is text/plain, a form
  // encoding or absent WITHOUT a preflight, and nearly every handler here
  // JSON.parses the body whatever its type — `body || "{}"` even makes an empty
  // body valid. So every mutation, confirmed, exempt or unclassified, must carry
  // a JSON Content-Type (which a browser cannot send cross-site without a
  // preflight that applyCorsAndPreflight answers by origin), and a browser
  // Origin that is present must be private. No Origin is a non-browser caller —
  // the member-to-treasury token call and the treasury's own self-mint — and
  // passes. Runs before any body is read.
  const refusal = refuseCrossSiteMutation(req);
  if (refusal) {
    res.writeHead(refusal.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: refusal.error }));
    return;
  }

  const verdict = classifyMutation(method, url);

  // DEFAULT-REQUIRE. A mutation matching neither table is refused rather than
  // waved through, so adding a route to the dispatch chain without classifying
  // it fails closed instead of shipping unguarded. /lnd/sync and friends are in
  // EXEMPT_MUTATIONS precisely so this does not catch them.
  if (verdict === "unknown") {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        error: "confirmation_required",
        detail: `${method} ${url} is not classified in action-confirmation.ts; refusing rather than guessing`,
      })
    );
    return;
  }

  if (verdict === "exempt") return dispatchRequest(req, res);

  const route = findConfirmedRoute(method, url)!;

  // The gate needs the body, and the body is a stream read once — so buffer it
  // here and hand dispatch a stand-in that replays it. Only confirmed routes
  // are buffered; every other path keeps the original request object.
  let raw: Buffer;
  try {
    raw = await readRawBody(req);
  } catch {
    res.writeHead(413, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "body_too_large" }));
    return;
  }

  let parsedBody: unknown = null;
  if (raw.length > 0) {
    try {
      parsedBody = JSON.parse(raw.toString("utf8"));
    } catch {
      // Leave it null: deriveConfirmation reports not_an_object, which surfaces
      // as confirmation_required. The route's own parser reports the malformed
      // body if the caller retries with a valid confirmation.
      parsedBody = null;
    }
  }

  const verdictC = verifyConfirmation(route, { url, body: parsedBody }, req.headers[CONFIRMATION_HEADER]);
  if (!verdictC.ok) {
    res.writeHead(verdictC.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: verdictC.error, detail: verdictC.detail }));
    return;
  }

  return dispatchRequest(withReplayableBody(req, raw), res);
}

async function dispatchRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  if (req.url === "/health") {
    try {
      db.prepare("SELECT 1").get();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", db: "ok" }));
    } catch {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "error", db: "error" }));
    }
    return;
  }

  if (req.method === "POST" && req.url === "/lnd/sync") {
    try {
      const result = await syncLndState();

      if (!result.ok) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result));
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
    } catch {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "error" }));
    }
    return;
  }

  if (req.method === "GET" && req.url === "/api/node") {
    try {
      const data = getNodeInfo();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data ?? {}));
    } catch {
      res.writeHead(500);
      res.end(JSON.stringify({ error: "failed_to_fetch_node" }));
    }
    return;
  }

  if (req.method === "GET" && req.url === "/api/node/balances") {
    try {
      const { chain_balance } = await getLndChainBalance();
      // lightning_sats stays active-only (the treasury's total_sats reads
      // it); drive-mode P3 adds the inactive channels' balance beside it.
      const { lightning_sats, lightning_inactive_sats } = nodeLightningBalances();
      const onchain_sats = chain_balance ?? 0;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        onchain_sats,
        lightning_sats,
        lightning_inactive_sats,
        total_sats: onchain_sats + lightning_sats,
      }));
    } catch (err) {
      // Was a bare `catch {`: the 500 went out and NOTHING was logged, so
      // during the 2026-08-17 cert expiry the API logs showed only the sync
      // loop's failures and nothing at all from the three endpoints actually
      // returning 500. Response shape is unchanged; this adds the missing line.
      console.warn("[node/balances] failed:", lndFaultDetail(err));
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "failed_to_fetch_balances" }));
    }
    return;
  }

  // Public — generates a fresh on-chain address for receiving bitcoin deposits.
  if (req.method === "GET" && req.url === "/api/node/address") {
    try {
      const { address } = await createLndChainAddress();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ address }));
    } catch {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "failed_to_generate_address" }));
    }
    return;
  }

  // Public — on-chain balance and recent deposit transactions from LND.
  // No role gate: both treasury and member nodes need deposit visibility.
  if (req.method === "GET" && req.url === "/api/node/onchain-status") {
    try {
      const [{ chain_balance }, { pending_chain_balance }, { transactions }] = await Promise.all([
        getLndChainBalance(),
        getLndPendingChainBalance(),
        getLndChainTransactions(),
      ]);

      // Filter to incoming transactions, most recent first, cap at 20
      const recent_deposits = transactions
        .filter((tx) => !tx.is_outgoing)
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
        .slice(0, 20)
        .map((tx) => ({
          tx_hash: tx.id,
          amount_sat: tx.tokens,
          confirmations: tx.confirmation_count ?? 0,
          is_confirmed: tx.is_confirmed,
          block_height: tx.confirmation_height ?? null,
          time_stamp: tx.created_at,
        }));

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        confirmed_balance_sat: chain_balance ?? 0,
        pending_balance_sat: pending_chain_balance ?? 0,
        recent_deposits,
      }));
    } catch {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "failed_to_fetch_onchain_status" }));
    }
    return;
  }

  // Public — accessible to both treasury and member nodes.
  // No role gate: both roles need on-chain funding capability.
  if (req.method === "GET" && req.url === "/api/coinbase/onramp-url") {
    try {
      if (!ENV.coinbaseAppId || !ENV.coinbaseWorkerUrl) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "coinbase_not_configured" }));
        return;
      }
      const { address } = await createLndChainAddress();

      const sessionToken = await getCoinbaseSessionToken(address);
      const url =
        `https://pay.coinbase.com/buy/select-asset` +
        `?appId=${encodeURIComponent(ENV.coinbaseAppId)}` +
        `&sessionToken=${encodeURIComponent(sessionToken)}`;

      // Not persisted (code-audit-2 S7): the URL carries the session token and
      // coinbase_onramp_sessions had no reader. The table stays (migration 019).
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ url, wallet_address: address }));
    } catch (err) {
      console.error("[coinbase onramp]", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "failed_to_generate_onramp_url" }));
    }
    return;
  }

  // ── Subscription rail (Stage 2: detection) ─────────────────────────
  // Treasury-only: operator acknowledges the first-run gate. Idempotent.
  // After ack, kicks off a one-shot backfill that allocates grandfathered
  // subscription rows + addresses for every existing peer in lnd_channels.
  if (req.method === "POST" && req.url === "/api/admin/subscription/acknowledge-first-run") {
    const node = getNodeInfo();
    try { assertTreasury(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      const { acknowledged_at } = acknowledgeFirstRun();
      const summary = await backfillExistingMembers();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ acknowledged_at, backfill: summary }));
    } catch (err: any) {
      console.error("[subscription] first-run ack failed:", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "first_run_ack_failed" }));
    }
    return;
  }

  // POST /api/subscription/token — entitlement-token issuance (Stage 4).
  // Auth: route-scoped challenge-sig middleware (member signs a
  // time-bounded challenge with LND's signMessage). Mints a JWT per
  // spec §6.3 based on the verified member's current_tier.
  if (req.method === "POST" && req.url === "/api/subscription/token") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const parsed = JSON.parse(body || "{}") as {
          challenge?: string;
          signature?: string;
          name?: unknown;
          name_signature?: unknown;
        };
        if (!parsed.challenge || !parsed.signature) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "missing_challenge_or_signature" }));
          return;
        }
        let verified: ChallengeVerificationResult;
        try {
          verified = await verifyChallengeSignature(parsed.challenge, parsed.signature);
        } catch (err: any) {
          if (err instanceof ChallengeAuthError) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err.reason, detail: err.message }));
            return;
          }
          throw err;
        }
        // The member's Bitcorn-level name, under its own signature (D8; spec
        // 2026-09-25-member-name-signed-transport §5). Never throws, and the
        // mint below reads only the verified pubkey — so a bad, blocked or
        // rejected name can never cost the member their token. `undefined`
        // (an internal error) omits name_status from the 200.
        const nameStatus = await processMemberName(
          { challenge: parsed.challenge, name: parsed.name, name_signature: parsed.name_signature },
          verified,
        );
        const result = await issueTokenForPubkey(verified.verified_pubkey);
        if (result.kind === "minted") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(
            nameStatus === undefined ? result.token : { ...result.token, name_status: nameStatus },
          ));
        } else {
          // 402 per spec §6.3 for worker_lapsed / routing_lapsed /
          // close_due / no_subscription_row. Body carries paid_through
          // + deposit_address so the member UI can render a uniform
          // "your subscription needs attention" panel.
          res.writeHead(402, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "subscription_not_eligible", ...result.denial }));
        }
      } catch (err: any) {
        console.error("[subscription] /token failed:", err);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err?.message ?? "token_issuance_failed" }));
      }
    });
    return;
  }

  // Status read for a member's subscription row.
  //
  // Source of truth: bitcorn-research/specs/2026-05-11-subscription-
  // stage-5a-jwt-fix-and-member-ui.md §5
  //
  // Dispatch by node role:
  //
  // ── On treasury ──
  //   Two auth paths coexist:
  //   (1) Admin debug: `?member_pubkey=<hex>` — assertTreasury check
  //       (local node_role); no Bearer required. Treasury-local
  //       operator/admin inspection.
  //   (2) Bearer JWT: extract sub claim, that's the lookup pubkey.
  //   Either resolves to a pubkey, then computeSubscriptionStatusFor
  //   Pubkey returns the §5.2 discriminated Case A-E shape.
  //
  // ── On member ──
  //   Admin query-param is rejected with 403 (admin paths are treasury-
  //   only). Bearer JWT is validated LOCALLY for the fast-path 401/503
  //   per §5.1 (gives the UI a quick rejection without a cross-node
  //   round trip for obviously-bad tokens). Then fetch from the treasury
  //   through the one verifying fetch (treasury-price-trust spec §3.1) and
  //   return the body PARSED AND RE-SERIALIZED — not unmodified: for
  //   display only, with `treasury_signature` (verified / unsigned /
  //   invalid / unverifiable) and, when verified, `treasury_pay_refusal`
  //   set by this proxy, overwriting any field of those names the treasury
  //   sent (§4 R3). Nothing this returns moves money; the send path
  //   re-derives through the verifying fetch. On a VERIFIED Case A
  //   response, fire the tier-transition observer (§6.5) which checks for
  //   scope mismatch and triggers an out-of-band token refresh if needed.
  //
  // ── Signing (treasury) ──
  //   A request carrying X-Bitcorn-Status-Nonce gets its 200 body signed by
  //   the treasury's LND for the JWT's subject (spec §1–§2); without one,
  //   the response is today's bytes, unsigned, for older members (§10).
  if (req.method === "GET" && req.url?.startsWith("/api/subscription/status")) {
    try {
      const url = new URL(req.url, "http://localhost");
      const queryPubkey = url.searchParams.get("member_pubkey");
      const node = getNodeInfo();
      const isTreasury =
        !!node?.pubkey &&
        !!ENV.treasuryPubkey &&
        node.pubkey.toLowerCase() === ENV.treasuryPubkey.toLowerCase();

      if (isTreasury) {
        // ── Treasury path: compute response locally ──
        let lookupPubkey: string;
        if (isAdminMemberQuery(queryPubkey)) {
          // Refused before any auth runs, mirroring the member side below.
          // This was an "admin debug" read gated by assertTreasury ONLY — a
          // NODE-ROLE check ("am I the treasury?"), which passes for every
          // caller on the treasury — so the lookup pubkey was the caller's
          // choice and any unauthenticated caller could read any member's
          // subscription state. A node-role check is not caller auth.
          // See subscription/adminQueryGuard.ts for why refusing beats
          // authenticating here, and why no allowlist replaces it.
          res.writeHead(ADMIN_QUERY_REJECTION.status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(ADMIN_QUERY_REJECTION.body));
          return;
        } else {
          const bearer = extractBearerToken(req.headers["authorization"] ?? null);
          if (!bearer) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "missing", detail: "missing Bearer JWT" }));
            return;
          }
          try {
            const verified = await verifyEntitlementToken(bearer);
            lookupPubkey = verified.sub;
          } catch (err: any) {
            if (err instanceof JwtVerificationError) {
              const fp = mapJwtErrorToFastPath(err);
              res.writeHead(fp.status, { "Content-Type": "application/json" });
              res.end(JSON.stringify(fp.body));
              return;
            }
            throw err;
          }
        }
        const payload = computeSubscriptionStatusForPubkey(lookupPubkey);
        // Only this 200 is signed; the 401/403/503 fast paths above are not.
        const signedRes = await buildSignedStatusResponse({
          payload,
          memberPubkey: lookupPubkey,
          nonceHeader: req.headers[STATUS_NONCE_HEADER],
          sign: lndSignMessage,
        });
        res.writeHead(200, signedRes.headers);
        res.end(signedRes.body);
        return;
      }

      // ── Member path: validate locally, proxy to treasury ──
      if (queryPubkey) {
        // Admin debug is treasury-only; member nodes refuse to proxy
        // it (would otherwise be a per-pubkey-data exfiltration hole
        // since the member→treasury call is unauthenticated past the
        // local network).
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "admin_query_treasury_only" }));
        return;
      }
      // Bearer resolution for the member proxy. Two valid sources:
      //
      // 1. Authorization header — set by cross-node callers (a member
      //    node calling another member's status, or a future external
      //    caller). We validate this locally (fast-path 401/503) so
      //    obviously-bad tokens fail without a cross-node round trip.
      //
      // 2. Cached local token — fallback for same-host web → local-API
      //    calls. The web frontend has no way to obtain the cached
      //    JWT (it's stored in the API's SQLite, not exposed to the
      //    bundle), so a missing header is the normal case for the
      //    Subscription panel polling its own local API. We use the
      //    cached token as the proxy Bearer; treasury validates it
      //    the same way it would any other Bearer. No local fast-path
      //    validation in this branch because the cached token was just
      //    minted by tokenRefresh — local validation would be a tautology.
      //
      // If neither source produces a usable token, return 503 (same
      // semantic as treasury_unreachable — infrastructure isn't ready
      // to serve status yet).
      //
      // The member the treasury must have signed for (treasury-price-trust
      // spec §3.1): a header bearer's own subject, or — for the cached
      // token — this node.
      const ownPubkey = await ownNodePubkey();
      let expectedMember: string | null = ownPubkey;
      let bearer = extractBearerToken(req.headers["authorization"] ?? null);
      if (bearer) {
        try {
          expectedMember = (await verifyEntitlementToken(bearer)).sub.toLowerCase();
        } catch (err: any) {
          if (err instanceof JwtVerificationError) {
            const fp = mapJwtErrorToFastPath(err);
            res.writeHead(fp.status, { "Content-Type": "application/json" });
            res.end(JSON.stringify(fp.body));
            return;
          }
          throw err;
        }
      } else {
        const cached = getCachedToken();
        if (!cached || !cached.jwt) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            error: "no_local_token",
            detail: "no Authorization header and no cached subscription token; tokenRefresh has not yet completed a successful tick",
          }));
          return;
        }
        bearer = cached.jwt;
      }
      // bearer is guaranteed non-null at this point (branches above
      // either set it or returned early). TS narrows correctly.

      // Resolve treasury base URL. tokenRefresh.ts caches it from
      // the most-recent /treasury-info discovery; if neither env nor
      // cache is populated, the refresh scheduler hasn't yet succeeded
      // — return 503 (infrastructure not ready, same recovery semantic
      // as no_treasury_key).
      const treasuryBase = getResolvedTreasuryBaseUrl();
      if (!treasuryBase) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "treasury_unreachable",
          detail: "no treasury base URL resolved; tokenRefresh has not yet completed a successful tick",
        }));
        return;
      }

      // The one verifying fetch (5s timeout, spec §5.1). A first verified
      // sight of THIS node's address writes its pin (§6.2).
      const isOwn = !!ownPubkey && expectedMember === ownPubkey;
      const fetched = await fetchVerifiedTreasuryStatus({
        bearer,
        treasuryBase,
        expectedMemberPubkey: expectedMember,
        pinFor: isOwn ? ownPubkey : null,
      });
      if (!fetched.ok && fetched.code !== "status_unverified") {
        if (fetched.httpStatus != null && fetched.httpStatus !== 200 && fetched.bytes) {
          // A treasury non-2xx: its status and body, forwarded as before.
          res.writeHead(fetched.httpStatus, { "Content-Type": "application/json" });
          res.end(JSON.stringify(parseStatusBytes(fetched.bytes) ?? {}));
          return;
        }
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "treasury_unreachable", detail: fetched.detail }));
        return;
      }
      // For display only. An unverified body is parsed here and nowhere else,
      // and labelled; the labels overwrite any same-named treasury field.
      const shown = fetched.ok ? (fetched.status as unknown as Record<string, unknown>) : parseStatusBytes(fetched.bytes);
      if (!shown) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "treasury_unreachable", detail: "status_malformed" }));
        return;
      }
      const target = fetched.ok ? parseStatusForPayment(shown) : null;
      const payRefusal = target
        ? payTargetRefusal(
            target,
            isOwn && ownPubkey ? getCurrentPin(db, ownPubkey)?.deposit_address ?? null : target.deposit_address,
            SUBSCRIPTION_PRICE_CAP_SATS,
          )
        : null;
      const labelled = {
        ...shown,
        treasury_signature: fetched.ok ? "verified" : fetched.verdict,
        treasury_signature_reason: !fetched.ok ? fetched.verification_reason ?? null : null,
        treasury_pay_refusal: payRefusal,
      };
      res.writeHead(fetched.httpStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify(labelled));

      // Side-effect: tier-transition observation, on VERIFIED applicable
      // responses only (an unverified body is no response for any actor).
      // The observer itself dedupes via in-flight guard and no-ops when
      // scope already matches the new tier.
      if (fetched.ok && fetched.status.applicable === true) {
        const tier = (fetched.status as { current_tier?: string }).current_tier;
        if (typeof tier === "string") observeTierForTransition(tier);
      }
    } catch (err: any) {
      console.error("[subscription] status read failed:", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "status_read_failed" }));
    }
    return;
  }

  // GET /api/subscription/payments — member's subscription_payment
  // ledger. Same dispatch shape as /api/subscription/status: treasury
  // computes locally from the JWT subject, members validate the
  // caller's JWT for fast-path 401/503 and proxy to treasury.
  //
  // Source of truth: paymentsHandler.ts header + spec §5.1 (proxy
  // pattern). The treasury response shape is { member_pubkey, payments }
  // where payments is sorted by received_at DESC.
  if (req.method === "GET" && req.url?.startsWith("/api/subscription/payments")) {
    try {
      const node = getNodeInfo();
      const isTreasury = node?.node_role === "treasury";
      const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
      const queryPubkey = url.searchParams.get("member_pubkey");

      if (isTreasury) {
        // ── Treasury path: compute response locally ──
        let lookupPubkey: string;
        if (isAdminMemberQuery(queryPubkey)) {
          // Refused before any auth runs — same decision as /status above and
          // as the member side below. Was gated by assertTreasury ONLY (a
          // node-role check, an unconditional pass on the treasury), which
          // exposed any member's full payment ledger to an unauthenticated
          // caller. The Stage 5b admin Subscriptions view this once anticipated
          // must obtain the data through an authenticated /api/admin/* route,
          // not by re-opening this query. See subscription/adminQueryGuard.ts.
          res.writeHead(ADMIN_QUERY_REJECTION.status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(ADMIN_QUERY_REJECTION.body));
          return;
        } else {
          const bearer = extractBearerToken(req.headers["authorization"] ?? null);
          if (!bearer) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "missing", detail: "missing Bearer JWT" }));
            return;
          }
          try {
            const verified = await verifyEntitlementToken(bearer);
            lookupPubkey = verified.sub;
          } catch (err: any) {
            if (err instanceof JwtVerificationError) {
              const fp = mapJwtErrorToFastPath(err);
              res.writeHead(fp.status, { "Content-Type": "application/json" });
              res.end(JSON.stringify(fp.body));
              return;
            }
            throw err;
          }
        }
        const payload = computePaymentHistoryForPubkey(lookupPubkey);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
        return;
      }

      // ── Member path: validate locally, proxy to treasury ──
      // (Identical Bearer-resolution + proxy shape as /status. The
      // shared utilities — mapJwtErrorToFastPath, getCachedToken,
      // getResolvedTreasuryBaseUrl — handle the discrimination.)
      if (queryPubkey) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "admin_query_treasury_only" }));
        return;
      }
      let bearer = extractBearerToken(req.headers["authorization"] ?? null);
      if (bearer) {
        try {
          await verifyEntitlementToken(bearer);
        } catch (err: any) {
          if (err instanceof JwtVerificationError) {
            const fp = mapJwtErrorToFastPath(err);
            res.writeHead(fp.status, { "Content-Type": "application/json" });
            res.end(JSON.stringify(fp.body));
            return;
          }
          throw err;
        }
      } else {
        const cached = getCachedToken();
        if (!cached || !cached.jwt) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            error: "no_local_token",
            detail: "no Authorization header and no cached subscription token; tokenRefresh has not yet completed a successful tick",
          }));
          return;
        }
        bearer = cached.jwt;
      }
      const treasuryBase = getResolvedTreasuryBaseUrl();
      if (!treasuryBase) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "treasury_unreachable",
          detail: "no treasury base URL resolved; tokenRefresh has not yet completed a successful tick",
        }));
        return;
      }
      let treasuryRes: Response;
      try {
        treasuryRes = await fetch(
          `${treasuryBase.replace(/\/+$/, "")}/api/subscription/payments`,
          {
            method: "GET",
            headers: { Authorization: `Bearer ${bearer}` },
            signal: AbortSignal.timeout(5000),
          },
        );
      } catch (err: any) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "treasury_unreachable",
          detail: err?.message ?? String(err),
        }));
        return;
      }
      const treasuryBody = await treasuryRes.json().catch(() => ({}));
      res.writeHead(treasuryRes.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(treasuryBody));
    } catch (err: any) {
      console.error("[subscription] payments read failed:", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "payments_read_failed" }));
    }
    return;
  }

  // ── Subscription pay-from-node (the "I have BTC → Pay from this node"
  //    modal path) ──────────────────────────────────────────────────────
  //
  // Source of truth: decisions/2026-06-11-subscription-panel-action-
  // button-behaviors.md (§ Backend endpoint design) + deltas/2026-06-11-
  // subscription-pay-from-node-implementation-deltas.md +
  // decisions/2026-11-05-pay-from-node-confirmation-by-echo-settlement-
  // guard-and-price-ceiling.md (D1–D3).
  //
  // Member-local, member-only. The POST's body ECHOES the price and address
  // the member was shown (confirmed by hash at the gate, D1); the server
  // re-derives both (treasury price_sats + the member's own deposit_address),
  // refuses a mismatch, and sends only its own values — so this can only
  // ever send the subscription price to the member's own address. The quote
  // endpoint is separate from status because the fee estimate is
  // member-local LND truth the treasury can't compute.

  // GET quote — preview the fee for the pay-from-node confirm step.
  // (More specific path than the POST below; method differs anyway.)
  if (req.method === "GET" && req.url === "/api/subscription/pay-from-node/quote") {
    const node = getNodeInfo();
    try { assertMember(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "member_required", detail: err?.message }));
      return;
    }
    try {
      const status = await deriveLocalMemberStatus(node!.pubkey);
      if (!status.ok) {
        // The quote refuses whatever the send would (treasury-price-trust
        // spec §4 R8, §5 E1, §6.3), with what the modal shows: the verdict's
        // reason, the refused price, or both addresses. No confirm follows.
        const { ok: _ok, code, ...rest } = status;
        res.writeHead(errorHttpStatus(code), { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: code, ...rest }));
        return;
      }
      let rate: { tokens_per_vbyte: number };
      try {
        rate = await getLndChainFeeRate(6);
      } catch (err: any) {
        const detail = err?.message ?? String(err);
        res.writeHead(errorHttpStatus("fee_estimate_failed"), { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "fee_estimate_failed", detail }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        amount_sats: status.target.price_sats,
        deposit_address: status.target.deposit_address,
        estimated_fee_sats: estimateFeeSats(rate.tokens_per_vbyte),
      }));
    } catch (err: any) {
      console.error("[subscription] pay-from-node quote failed:", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "quote_failed" }));
    }
    return;
  }

  // GET pending — the newest active send marker, for the "payment sent,
  // waiting for confirmation" state (drive-mode R45, ruling 1). Member-only,
  // this node's database only: no treasury fetch, and no clearing (that stays
  // with clearMarkersOnCredit, so a read can never lift the send guard).
  if (req.method === "GET" && req.url === "/api/subscription/pay-from-node/pending") {
    const node = getNodeInfo();
    try { assertMember(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "member_required", detail: err?.message }));
      return;
    }
    try {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ pending: pendingPaymentOf(db, node!.pubkey) }));
    } catch (err: any) {
      console.error("[subscription] pay-from-node pending read failed:", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "pending_read_failed" }));
    }
    return;
  }

  // POST pay-from-node — send the subscription price from the member's
  // own LND on-chain wallet to their own deposit address. The double-send
  // defense is two things together: the single in-flight send per node, and
  // the durable settlement marker that makes a repeat deliberate (D2).
  if (req.method === "POST" && req.url === "/api/subscription/pay-from-node") {
    const node = getNodeInfo();
    try { assertMember(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "member_required", detail: err?.message }));
      return;
    }
    // The body the gate already verified: the echo of what the member was
    // shown, plus the two acknowledgements, each read only when literally
    // `true` (the gate hashed them as booleans). The echo is compared
    // against the server's derivation inside executePayFromNode and is never
    // used as the destination or amount. executePayFromNode owns the
    // in-flight lock, the derivation, the marker, the price ceiling, the
    // balance pre-check, the send and error classification — the SAME entry
    // point the auto-pay scheduler calls.
    let parsed: Record<string, unknown>;
    try {
      const raw = (await readRawBody(req)).toString("utf8");
      const value: unknown = JSON.parse(raw || "{}");
      parsed = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
    } catch {
      parsed = {};
    }
    const amount = parsed.amount_sats;
    const address = parsed.deposit_address;
    // E3 (treasury-price-trust spec §5): the echoed amount must be a whole
    // number of sats.
    if (typeof amount !== "number" || !Number.isSafeInteger(amount) || typeof address !== "string" || address.length === 0) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        error: "invalid_request",
        detail: "amount_sats (a whole number of sats) and deposit_address (a non-empty string) are required",
      }));
      return;
    }
    try {
      const result = await executePayFromNode({
        origin: "manual",
        memberPubkey: node!.pubkey,
        expected: { amount_sats: amount, deposit_address: address },
        repeatAcknowledged: parsed.repeat_acknowledged === true,
        priceAcknowledged: parsed.price_acknowledged === true,
      });
      if (result.ok) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ txid: result.txid }));
      } else {
        // The refusals the modal turns into a step carry what it shows:
        // the earlier payment (repeat), or both prices (price ceiling).
        res.writeHead(errorHttpStatus(result.code), { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: result.code,
          detail: result.detail,
          ...(result.marker ? { marker: result.marker } : {}),
          ...(result.code === "price_above_acknowledged"
            ? { price_sats: result.price_sats, acknowledged_price_sats: result.acknowledged_price_sats }
            : {}),
          // treasury-price-trust S1–S6: the verdict's reason, the refused
          // price, or both addresses.
          ...(result.code === "status_unverified"
            ? { reason: result.reason, verification_reason: result.verification_reason ?? null }
            : {}),
          ...(result.code === "price_above_cap" || result.code === "price_not_integer"
            ? { price_sats: result.price_sats }
            : {}),
          ...(result.code === "deposit_address_changed"
            ? { pinned_address: result.pinned_address ?? null, stated_address: result.stated_address }
            : {}),
        }));
      }
    } catch (err: any) {
      console.error("[subscription] pay-from-node send failed:", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "send_failed" }));
    }
    return;
  }

  // ═══════════════════════════════════════════════════════════════════════
  // MEMBER PROFILE — public Lightning alias (member-naming spec, migration 051)
  //
  // Member-local and member-only: these run on the member's own Bitcorn API
  // and act against the member's own LND. There is NO treasury hop — the alias
  // is signed by the member's own key (spec §3). assertMember rejects the
  // treasury node (its alias is set via Umbrel/lnd.conf, not here).
  //
  // Response shape is the house {error, detail} (NOT the spec's {code,message})
  // for consistency with every other handler — the frontend matches on the
  // `error` string. All set-path rejections collapse to the generic
  // `alias_not_available` so the operator blocklist is never leaked (spec §3.A
  // / Gate-1 decision 3); the frontend's own format validation gives specific
  // hints client-side where there is no secret to protect.
  // ═══════════════════════════════════════════════════════════════════════

  // ═══════════════════════════════════════════════════════════════════════
  // Subscription auto-pay (member-node-local renewal). All member-only via the
  // same assertMember guard pay-from-node uses. More-specific routes first
  // (dismiss + history before the bare /auto-pay). Spec §8 endpoints A–E.
  // ═══════════════════════════════════════════════════════════════════════

  // E. POST /api/profile/auto-pay/alerts/{id}/dismiss — flip active → dismissed.
  if (
    req.method === "POST" &&
    req.url?.startsWith("/api/profile/auto-pay/alerts/") &&
    req.url?.endsWith("/dismiss")
  ) {
    const node = getNodeInfo();
    try { assertMember(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "member_required", detail: err?.message }));
      return;
    }
    const idStr = req.url.slice("/api/profile/auto-pay/alerts/".length, -"/dismiss".length);
    const id = Number(idStr);
    if (!Number.isInteger(id) || id <= 0) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_alert_id" }));
      return;
    }
    const updated = dismissAutoPayAlert(db, node!.pubkey, id);
    if (!updated) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "alert_not_found" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, alert: updated }));
    return;
  }

  // D. GET /api/profile/auto-pay/history — recent events (all statuses, 30d).
  if (req.method === "GET" && req.url?.startsWith("/api/profile/auto-pay/history")) {
    const node = getNodeInfo();
    try { assertMember(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "member_required", detail: err?.message }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ alerts: getAutoPayAlertHistory(db, node!.pubkey) }));
    return;
  }

  // C. GET /api/profile/auto-pay — config + current price + price-change flag +
  //    active alerts + badge (one call feeds Profile, banner, and nav badge).
  if (req.method === "GET" && req.url === "/api/profile/auto-pay") {
    const node = getNodeInfo();
    try { assertMember(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "member_required", detail: err?.message }));
      return;
    }
    try {
      const cfg = await getAutoPayConfig(node!.pubkey);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(cfg));
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "autopay_config_failed", detail: String(err?.message ?? err) }));
    }
    return;
  }

  // A. POST /api/profile/auto-pay — body { enabled: boolean }.
  if (req.method === "POST" && req.url === "/api/profile/auto-pay") {
    const node = getNodeInfo();
    try { assertMember(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "member_required", detail: err?.message }));
      return;
    }
    const pubkey = node!.pubkey;
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const parsed = JSON.parse(body || "{}") as { enabled?: unknown };
        if (typeof parsed.enabled !== "boolean") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_request", detail: "enabled must be a boolean" }));
          return;
        }
        const result = await setAutoPay(pubkey, parsed.enabled);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result));
      } catch (err: any) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "autopay_set_failed", detail: String(err?.message ?? err) }));
      }
    });
    return;
  }

  // B. POST /api/profile/acknowledge-price-change — body { price_sats }, the
  //    price the member was shown. Recorded only if it is still the current
  //    price; a mismatch is 409 and records nothing (pay-from-node §4.1, Q6).
  //    Body validation here, not a confirmation: the route stays exempt.
  if (req.method === "POST" && req.url === "/api/profile/acknowledge-price-change") {
    const node = getNodeInfo();
    try { assertMember(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "member_required", detail: err?.message }));
      return;
    }
    let shown: unknown;
    try {
      const raw = (await readRawBody(req)).toString("utf8");
      shown = (JSON.parse(raw || "{}") as { price_sats?: unknown })?.price_sats;
    } catch {
      shown = undefined;
    }
    // E4 (treasury-price-trust spec §5): a whole number of sats.
    if (typeof shown !== "number" || !Number.isSafeInteger(shown) || shown <= 0) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_request", detail: "price_sats must be a positive whole number of sats" }));
      return;
    }
    try {
      const result = await acknowledgePriceChange(node!.pubkey, shown);
      if (!result.ok) {
        // 409: a refusal the member resolves (or cannot acknowledge: above the
        // cap, not a whole number). 503: the price could not be read or
        // verified. Records nothing either way.
        const { ok: _ok, code, ...rest } = result;
        const conflict =
          code === "acknowledged_price_mismatch" || code === "price_above_cap" || code === "price_not_integer";
        res.writeHead(conflict ? 409 : 503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: code, ...rest }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        acknowledged_price: result.acknowledged_price,
        acknowledged_at: result.acknowledged_at,
      }));
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "acknowledge_failed", detail: String(err?.message ?? err) }));
    }
    return;
  }

  // GET /api/profile/alias — current alias + timestamps + pseudonymous default.
  if (req.method === "GET" && req.url === "/api/profile/alias") {
    const node = getNodeInfo();
    try { assertMember(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "member_required", detail: err?.message }));
      return;
    }
    const pubkey = node!.pubkey;
    const profile = getMemberProfile(pubkey);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      alias: profile?.alias ?? null,
      alias_set_at: profile?.alias_set_at ?? null,
      alias_applied_at: profile?.alias_applied_at ?? null,
      pubkey,
      default_alias: lndDefaultAlias(pubkey),
    }));
    return;
  }

  // POST /api/profile/alias — set/change the alias. Body: { alias: string }.
  if (req.method === "POST" && req.url === "/api/profile/alias") {
    const node = getNodeInfo();
    try { assertMember(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "member_required", detail: err?.message }));
      return;
    }
    const pubkey = node!.pubkey;
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const parsed = JSON.parse(body || "{}") as { alias?: unknown };
        if (typeof parsed.alias !== "string") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_request", detail: "alias must be a string" }));
          return;
        }
        const normalized = normalizeAlias(parsed.alias);
        // Generic rejection for ALL set-path failures (format + blocklist) so
        // the blocklist is never explained (Gate-1 decision 3).
        const fmt = validateAliasFormat(normalized);
        const blocked = fmt.valid && isAliasBlocked(normalized, getBlockedAliasList());
        if (!fmt.valid || blocked) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "alias_not_available", detail: "This alias is not available, please choose another" }));
          return;
        }

        // Persist intent first so a failed LND apply is recoverable by the
        // startup re-assert / "pending" UI (spec §3.A).
        const now = Math.floor(Date.now() / 1000);
        recordAliasIntent(pubkey, normalized, now);
        try {
          await updateNodeAlias(normalized);
        } catch (lndErr: any) {
          console.error("[profile] updateAlias failed:", lndErr);
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "alias_lnd_failed", detail: "Could not update the alias on your Lightning node — please try again." }));
          return;
        }
        markAliasApplied(pubkey, now);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, alias: normalized, applied_at: now }));
      } catch (err: any) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "profile_set_failed", detail: String(err?.message ?? err) }));
      }
    });
    return;
  }

  // DELETE /api/profile/alias — clear the alias (re-assert pubkey-hex default).
  if (req.method === "DELETE" && req.url === "/api/profile/alias") {
    const node = getNodeInfo();
    try { assertMember(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "member_required", detail: err?.message }));
      return;
    }
    const pubkey = node!.pubkey;
    // Clear local state first: even if the LND apply lags, we must stop
    // re-asserting the old alias on the next boot (spec §3.B).
    clearMemberAliasRow(pubkey);
    try {
      await clearNodeAlias();
    } catch (lndErr: any) {
      console.error("[profile] clearAlias failed:", lndErr);
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "alias_lnd_failed", detail: "Local alias cleared, but the Lightning node update failed — the network announcement may lag." }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // GET /api/profile/name — the member's Bitcorn-level name (migrations
  // 055/056). NOT the LND alias: kept on its own route so the two stay apart
  // on the wire (spec 2026-09-23-member-name-prompt §6). Stored on this node
  // and sent to the treasury with every token refresh, under its own
  // signature (D8; tokenRefresh.ts). `treasury_name_status` is what the
  // treasury last said about THE CURRENT name — "accepted" | "rejected" |
  // null — from member_name_status (059); spec 2026-09-25 §7.2.
  if (req.method === "GET" && req.url === "/api/profile/name") {
    const node = getNodeInfo();
    try { assertMember(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "member_required", detail: err?.message }));
      return;
    }
    const profile = getMemberProfile(node!.pubkey);
    const bitcornName = profile?.bitcorn_name ?? null;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      bitcorn_name: bitcornName,
      bitcorn_name_set_at: profile?.bitcorn_name_set_at ?? null,
      treasury_name_status: getTreasuryNameStatus(node!.pubkey, bitcornName),
    }));
    return;
  }

  // POST /api/profile/name — set/overwrite the Bitcorn-level name. Body:
  // { name: string }. No DELETE: overwrite only (spec §6). Errors are SPECIFIC,
  // unlike the alias route's generic rejection — that one exists to keep the
  // blocklist unexplained, and this field has no blocklist (§5.3).
  if (req.method === "POST" && req.url === "/api/profile/name") {
    const node = getNodeInfo();
    try { assertMember(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "member_required", detail: err?.message }));
      return;
    }
    const pubkey = node!.pubkey;
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try {
        const parsed = JSON.parse(body || "{}") as { name?: unknown };
        if (typeof parsed.name !== "string") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_request", detail: "name must be a string" }));
          return;
        }
        const normalized = normalizeBitcornName(parsed.name);
        const check = validateBitcornName(normalized);
        if (!check.valid) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_name", detail: check.error }));
          return;
        }
        const now = Math.floor(Date.now() / 1000);
        setBitcornName(pubkey, normalized, now);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ bitcorn_name: normalized, bitcorn_name_set_at: now }));
        // One token refresh, so the treasury learns the name in seconds rather
        // than at the next 12h tick (D8 call 9). AFTER the write — the refresh
        // reads the name at call time — and after the 200, fire-and-forget: a
        // failed refresh never fails or changes the save.
        void refreshLocalToken().catch(() => {});
      } catch (err: any) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "profile_name_set_failed", detail: String(err?.message ?? err) }));
      }
    });
    return;
  }

  // Stage 5b — admin members list. Cross-member operational state
  // visibility for the treasury operator (per
  // bitcorn-research/specs/2026-05-20-stage-5b-admin-members-list.md).
  //
  // Auth: assertTreasury(role) — matches the 5+ existing /api/admin/*
  // endpoints. Per the Stage 5b verification gates (T2 finding), the
  // existing admin convention is node-role auth + host-level access
  // control, *not* operator-credential auth. Acceptable for v1's
  // read-only scope; revisit for any v2 surface adding action
  // affordances.
  //
  // Response shape: paymentsHandler.ts header + spec §4.2.
  if (req.method === "GET" && req.url === "/api/admin/members") {
    const node = getNodeInfo();
    try { assertTreasury(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      const payload = computeMembersListForTreasury();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    } catch (err: any) {
      console.error("[admin] members list failed:", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "members_list_failed" }));
    }
    return;
  }

  // The treasury's public-alias store (bitcorn-research
  // specs/2026-09-24-public-alias-refresh-spec.md §6-§7, decision D7): what
  // each roster member's node announces as its public alias, as one of four
  // outcomes. Read separately by the roster, so a failure here degrades the
  // alias column, not the roster. Treasury-only, same convention as above.
  // Neither route reads or writes `contacts`.
  if (req.method === "GET" && req.url === "/api/admin/members/public-aliases") {
    const node = getNodeInfo();
    try { assertTreasury(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ aliases: listPublicAliases() }));
    } catch (err: any) {
      console.error("[admin] public aliases read failed:", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "public_alias_read_failed" }));
    }
    return;
  }

  // The treasury's store of members' Bitcorn-level names (bitcorn-research
  // specs/2026-09-25-member-name-signed-transport-spec.md §7.1, decision D8):
  // what each member sent under its own signature, verified, validated and
  // blocklist-checked by the /token handler. Read separately by the roster so
  // a failure here degrades one column, not the roster. Treasury-only, same
  // convention as above. A read — GETs pass the confirmation gate unclassified.
  if (req.method === "GET" && req.url === "/api/admin/members/private-names") {
    const node = getNodeInfo();
    try { assertTreasury(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      const names = listPrivateNames();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ names }));
    } catch (err: any) {
      console.error("[admin] private names read failed:", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "private_name_read_failed" }));
    }
    return;
  }

  // Button-driven refresh — nothing schedules it. Bounded-parallel gossip
  // lookups over every roster pubkey (lnd_channels ∪ subscription), one
  // refresh at a time: a second request while one runs is a 409 and starts
  // nothing. Confirmation: EXEMPT ("public alias refresh") — a gossip read
  // plus a local cache write, moving no funds.
  if (req.method === "POST" && req.url === "/api/admin/members/public-aliases/refresh") {
    const node = getNodeInfo();
    try { assertTreasury(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      const counts = await refreshPublicAliases();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...counts }));
    } catch (err: any) {
      if (err instanceof PublicAliasRefreshInProgressError) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "refresh_in_progress" }));
        return;
      }
      console.error("[admin] public alias refresh failed:", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "public_alias_refresh_failed" }));
    }
    return;
  }

  // Subscription-revenue aggregates: per-member on-chain sums plus the
  // dashboard headline numbers (total earned, recurring entitlement vs
  // actual, paying/enrolled counts). Consumed by the treasury dashboard
  // widget and the AdminMembers revenue columns. Same auth convention
  // as /api/admin/members above. Names are attached client-side from
  // contacts, per the same philosophy as the members list.
  if (req.method === "GET" && req.url === "/api/admin/subscription/revenue") {
    const node = getNodeInfo();
    try { assertTreasury(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      const payload = computeSubscriptionRevenueForTreasury(db, Date.now());
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    } catch (err: any) {
      console.error("[admin] subscription revenue failed:", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "subscription_revenue_failed" }));
    }
    return;
  }

  // Treasury-only: rail fee revenue, aggregated from base_settlement_event.
  // Lives here rather than under /api/stablecoin/* because that block is
  // deliberately un-role-gated (see its comment) — a treasury-only route there
  // would break its stated trust model. Same assertTreasury shape as the
  // subscription-revenue read above.
  if (req.method === "GET" && req.url === "/api/admin/rail/fee-revenue") {
    const node = getNodeInfo();
    try { assertTreasury(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      return handleRailFeeRevenue(req, res);
    } catch (err: any) {
      console.error("[admin] rail fee revenue failed:", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "rail_fee_revenue_failed" }));
    }
    return;
  }

  // Treasury-only: surface the Ed25519 public key for the operator
  // to copy into the Cloudflare Worker's SUBSCRIPTION_PUBLIC_KEY
  // secret. Lazy-generates the keypair if it doesn't exist yet.
  if (req.method === "GET" && req.url === "/api/admin/subscription/public-key") {
    const node = getNodeInfo();
    try { assertTreasury(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      const pub = await getTreasuryPublicKeyForCloudflare();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(pub));
    } catch (err: any) {
      console.error("[subscription] public-key read failed:", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "public_key_read_failed" }));
    }
    return;
  }

  // Treasury-only: surface the first-run-ack state for the admin UI.
  if (req.method === "GET" && req.url === "/api/admin/subscription/first-run-status") {
    const node = getNodeInfo();
    try { assertTreasury(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    const acknowledged_at = getFirstRunAcknowledgedAt();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      acknowledged: acknowledged_at !== null,
      acknowledged_at,
    }));
    return;
  }

  if (req.method === "POST" && req.url === "/api/valuation/manual") {
    const node = getNodeInfo();
    try { assertTreasury(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    if (!ENV.valuationWorkerUrl || !ENV.valuationSubmitHmac) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "valuation_worker_not_configured" }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const parsed = JSON.parse(body || "{}");

        // ── Calendar mode: parsed.date present → upsert/delete for that date ──
        if (parsed?.date && typeof parsed.date === "string") {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(parsed.date)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_date_format" }));
            return;
          }
          // Reject future dates
          const todayUtc = new Date().toISOString().slice(0, 10);
          if (parsed.date > todayUtc) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "future_date_not_allowed" }));
            return;
          }

          const upserts: Partial<Record<ManualMetricKey, number>> = {};
          if (parsed.values && typeof parsed.values === "object") {
            for (const k of MANUAL_METRIC_KEYS) {
              const v = parsed.values[k];
              if (v === undefined) continue;
              if (typeof v !== "number" || !Number.isFinite(v)) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: `invalid_value_for_${k}` }));
                return;
              }
              upserts[k] = v;
            }
          }
          const deletes: ManualMetricKey[] = [];
          if (Array.isArray(parsed.delete)) {
            for (const k of parsed.delete) {
              if (!MANUAL_METRIC_KEYS.includes(k as ManualMetricKey)) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: `invalid_delete_key_${k}` }));
                return;
              }
              deletes.push(k as ManualMetricKey);
            }
          }
          if (Object.keys(upserts).length === 0 && deletes.length === 0) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "values_or_delete_required" }));
            return;
          }

          const submittedAtISO = new Date().toISOString();
          const submittedAtUnix = Math.floor(Date.parse(submittedAtISO) / 1000);

          // 1. Local audit row(s)
          const record = recordCalendarSubmission(db, parsed.date, upserts, deletes, submittedAtUnix);

          // 2. Forward to Worker (unified shape)
          const workerResult = await postManualInputToWorker(
            ENV.valuationWorkerUrl,
            ENV.valuationSubmitHmac,
            { submitted_at: submittedAtISO, date: parsed.date, values: upserts, delete: deletes },
          );

          // 3. Update sync status only on value rows. Tombstone rows keep their
          //    `worker_sync_error='deleted'` sentinel intact — that sentinel is what
          //    listValuesForDay and summarizeDateRange use to skip them.
          if (record.valueIds.length > 0) {
            updateSyncStatus(
              db,
              record.valueIds,
              workerResult.ok ? "confirmed" : "failed",
              workerResult.ok ? undefined : `status=${workerResult.status} error=${workerResult.error ?? ""}`,
            );
          }

          if (workerResult.ok) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, date: parsed.date, submitted_at: submittedAtISO }));
          } else {
            res.writeHead(207, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              ok: false,
              date: parsed.date,
              local_saved: true,
              submitted_at: submittedAtISO,
              worker_error: workerResult.error ?? null,
              worker_status: workerResult.status,
            }));
          }
          return;
        }

        // ── No date: refused. The undated shape (every metric, appended at
        //    "now") had no caller and was removed (code-audit-2 F07); the
        //    web sends a date on every submission (submitValuationDay). ──
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "date_required" }));
      } catch (err: any) {
        console.error("[valuation-manual]", err);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal_error" }));
      }
    });
    return;
  }

  if (req.method === "POST" && req.url === "/api/valuation/refresh-worker") {
    const node = getNodeInfo();
    try { assertTreasury(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    if (!ENV.valuationWorkerUrl || !ENV.valuationSubmitHmac) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "valuation_worker_not_configured" }));
      return;
    }
    try {
      const result = await postRefreshToWorker(ENV.valuationWorkerUrl, ENV.valuationSubmitHmac);
      if (result.ok) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } else {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, worker_status: result.status, worker_error: result.error ?? null }));
      }
    } catch (err) {
      console.error("[valuation-refresh-worker]", err instanceof Error ? err.message : err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error" }));
    }
    return;
  }

  if (req.method === "GET" && req.url === "/api/valuation/manual/status") {
    const node = getNodeInfo();
    try { assertTreasury(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      const rows = listLatestPerMetric(db);
      const byKey = new Map(rows.map((r) => [r.metric_key, r]));
      const response = MANUAL_METRIC_KEYS.map((key) => {
        const row = byKey.get(key);
        return row ? {
          metric_key: key,
          value: row.value,
          submitted_at: row.submitted_at,
          worker_sync_status: row.worker_sync_status,
          worker_sync_error: row.worker_sync_error,
          worker_sync_at: row.worker_sync_at,
        } : {
          metric_key: key,
          value: null,
          submitted_at: null,
          worker_sync_status: null,
          worker_sync_error: null,
          worker_sync_at: null,
        };
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ metrics: response }));
    } catch (err: any) {
      console.error("[valuation-manual-status]", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error" }));
    }
    return;
  }

  if (req.method === "GET" && req.url?.startsWith("/api/valuation/manual/day")) {
    const node = getNodeInfo();
    try { assertTreasury(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      const u = new URL(req.url, "http://localhost");
      const date = u.searchParams.get("date");
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_or_missing_date" }));
        return;
      }
      const rows = listValuesForDay(db, date);
      const metrics: Record<string, unknown> = {};
      for (const k of MANUAL_METRIC_KEYS) {
        const r = rows[k];
        metrics[k] = r ? {
          value: r.value,
          submitted_at: r.submitted_at,
          worker_sync_status: r.worker_sync_status,
        } : { value: null, submitted_at: null, worker_sync_status: null };
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ date, metrics }));
    } catch (err: any) {
      console.error("[valuation-manual:day]", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error" }));
    }
    return;
  }

  if (req.method === "GET" && req.url?.startsWith("/api/valuation/manual/calendar")) {
    const node = getNodeInfo();
    try { assertTreasury(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      const u = new URL(req.url, "http://localhost");
      const from = u.searchParams.get("from");
      const to = u.searchParams.get("to");
      if (!from || !/^\d{4}-\d{2}-\d{2}$/.test(from)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_from" }));
        return;
      }
      if (!to || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_to" }));
        return;
      }
      const days = summarizeDateRange(db, from, to);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ from, to, days }));
    } catch (err: any) {
      console.error("[valuation-manual:calendar]", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error" }));
    }
    return;
  }

  // Commodity prices proxied from Cloudflare Worker (KV-cached).
  // Worker-side: subscriber-base scope — any valid Bearer accepted.
  if (req.method === "GET" && req.url === "/api/commodity-prices") {
    try {
      const response = await workerFetch("/prices");
      if (!response.ok) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "commodity_prices_unavailable" }));
        return;
      }
      const data = await response.json();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    } catch (err: any) {
      if (err instanceof WorkerFetchError && err.reason === "not_configured") {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "commodity_prices_not_configured" }));
        return;
      }
      console.error("[commodity-prices]", err);
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "commodity_prices_unavailable" }));
    }
    return;
  }

  // fee-estimates (spec §4, P22): the one fee-estimate source for the three
  // confirmation-speed cards. The Worker's public /fees first (mainnet only,
  // P11), LND's curve at targets 2/3/6 as the fallback, unavailable when the
  // Worker is stale and LND is flat at 25 or errors (O7, P6). Read-only; it
  // moves nothing. Always 200: "unavailable" is an answer, not a failure.
  if (req.method === "GET" && req.url === "/api/fee-estimates") {
    const estimates = await readFeeEstimates({
      fetchWorkerFees: () =>
        workerFetch("/fees", { signal: AbortSignal.timeout(WORKER_FEES_TIMEOUT_MS) }),
      getChainFeeRate: (target) => getLndChainFeeRate(target),
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(estimates));
    return;
  }

  // Historical corn prices proxied from Cloudflare Worker.
  // Worker-side: subscriber-base scope.
  if (req.method === "GET" && req.url === "/api/corn-history") {
    try {
      const response = await workerFetch("/prices/corn-history");
      if (!response.ok) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "corn_history_unavailable" }));
        return;
      }
      const data = await response.json();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    } catch (err: any) {
      if (err instanceof WorkerFetchError && err.reason === "not_configured") {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "worker_not_configured" }));
        return;
      }
      console.error("[corn-history]", err);
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "corn_history_unavailable" }));
    }
    return;
  }

  // Daybreak member read proxied from the Cloudflare Worker (spec §3.4.2).
  // Worker-side: subscriber-base scope. Guarded the way the valuation reads
  // are (assertNonEmpty). Unlike the two proxies above, it KEEPS the Worker's
  // rejection reason — see daybreak/editionClient.ts. No cache.
  // The node-role 403 answers with a code, not assertNonEmpty's sentence
  // (ruled 2026-09-24, this route only): the shared thrower and the other
  // routes that relay its message are unchanged.
  if (req.method === "GET" && req.url === "/api/daybreak/edition") {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "node_role_required" }));
      return;
    }
    const result = await fetchDaybreakEdition();
    if (!result.ok) {
      const mapped = mapDaybreakErrorToHttp(result.error);
      res.writeHead(mapped.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(mapped.body));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result.value));
    return;
  }

  // Daybreak editor — the CMS's three treasury proxies (spec §3.4.5), each in
  // front of the Worker's /daybreak/editor* route with DAYBREAK_EDITOR_SECRET.
  // Treasury-only by assertTreasury; save and publish are exempt from
  // per-action confirmation (no money moves) and body-capped by the proxy.
  // See daybreak/editorProxy.ts.
  if (req.method === "GET" && req.url === "/api/daybreak/editor") {
    return handleDaybreakEditorProxy(req, res, "read", getNodeInfo()?.node_role);
  }
  if (req.method === "POST" && req.url === "/api/daybreak/editor/save") {
    return handleDaybreakEditorProxy(req, res, "save", getNodeInfo()?.node_role);
  }
  if (req.method === "POST" && req.url === "/api/daybreak/editor/publish") {
    return handleDaybreakEditorProxy(req, res, "publish", getNodeInfo()?.node_role);
  }

  // ─── Stablecoin rail (spec §8 + 2026-05-26 amendment) ─────────────────
  // All routes scoped under /api/stablecoin/*. Member identity is the local
  // node's pubkey via getNodeInfo(). These routes have no caller
  // authentication; CORS (applyCorsAndPreflight) only stops a foreign page
  // reading the response. Network reachability is a deployment property, not
  // enforced here: LAN/tailnet always, plus whatever a tunnel's edge rules
  // admit. More specific routes (/wallet/challenge) must come
  // before /wallet — the raw-http if/else chain matches by exact pathname.
  if (req.method === "POST" && req.url === "/api/stablecoin/wallet/challenge") {
    return handleStablecoinChallenge(req, res);
  }
  if (req.method === "POST" && req.url === "/api/stablecoin/wallet") {
    return handleStablecoinWalletRegister(req, res);
  }
  if (req.method === "GET" && req.url === "/api/stablecoin/wallet") {
    return handleStablecoinWalletStatus(req, res);
  }
  if (req.method === "DELETE" && req.url === "/api/stablecoin/wallet") {
    return handleStablecoinWalletUnregister(req, res);
  }
  if (req.method === "GET" && req.url === "/api/stablecoin/balance") {
    return handleStablecoinBalance(req, res);
  }
  if (req.method === "GET" && req.url === "/api/stablecoin/contract-state") {
    return handleStablecoinContractState(req, res);
  }
  if (req.method === "GET" && req.url === "/api/stablecoin/sync-cursor") {
    return handleStablecoinSyncCursor(req, res);
  }
  if (req.method === "GET" && req.url?.startsWith("/api/stablecoin/settlements")) {
    return handleStablecoinSettlements(req, res);
  }

  // Treasury connection info proxied from Cloudflare Worker.
  // Worker-side: public — no Bearer required, wrapper attaches one if
  // cached anyway (harmless on public endpoints).
  if (req.method === "GET" && req.url === "/api/treasury-info") {
    try {
      const response = await workerFetch("/treasury-info");
      if (!response.ok) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "treasury_info_unavailable" }));
        return;
      }
      const data = await response.json();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    } catch (err: any) {
      if (err instanceof WorkerFetchError && err.reason === "not_configured") {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "worker_not_configured" }));
        return;
      }
      console.error("[treasury-info]", err);
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "treasury_info_unavailable" }));
    }
    return;
  }

  if (req.method === "GET" && req.url === "/api/peers") {
    try {
      const data = getPeers();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    } catch {
      res.writeHead(500);
      res.end(JSON.stringify({ error: "failed_to_fetch_peers" }));
    }
    return;
  }

  if (req.method === "GET" && req.url === "/api/channels") {
    try {
      const data = getChannels();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    } catch (err) {
      console.warn("[channels] failed:", lndFaultDetail(err));
      res.writeHead(500);
      res.end(JSON.stringify({ error: "failed_to_fetch_channels" }));
    }
    return;
  }

  if (req.method === "GET" && req.url === "/api/channels/pending") {
    try {
      const { pending_channels } = await getLndPendingChannels();
      const all = (pending_channels ?? []).map((ch) => ({
        peer_pubkey: ch.partner_public_key,
        capacity_sat: ch.capacity,
        status: ch.is_opening ? "opening" : ch.is_closing ? "closing" : "pending",
      }));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(all));
    } catch (err) {
      console.warn("[channels/pending] failed:", lndFaultDetail(err));
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "failed_to_fetch_pending" }));
    }
    return;
  }

  if (req.method === "GET" && req.url === "/api/treasury/metrics") {
    try {
      const node = getNodeInfo();
      assertTreasury(node?.node_role);
      const data = getTreasuryMetrics();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    } catch (err: any) {
      const statusCode = String(err?.message).includes("Treasury privileges required") ? 403 : 500;
      res.writeHead(statusCode, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "failed_to_fetch_metrics" }));
    }
    return;
  }

  if (req.method === "GET" && req.url === "/api/treasury/channel-metrics") {
    try {
      const node = getNodeInfo();
      assertTreasury(node?.node_role);
      const data = getChannelMetrics();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    } catch (err: any) {
      const statusCode = String(err?.message).includes("Treasury privileges required") ? 403 : 500;
      res.writeHead(statusCode, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "failed_to_fetch_channel_metrics" }));
    }
    return;
  }

  if (req.method === "GET" && req.url === "/api/treasury/peers/performance") {
    try {
      const node = getNodeInfo();
      assertTreasury(node?.node_role);
      const data = getPeerScores();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    } catch (err: any) {
      const statusCode = String(err?.message).includes("Treasury privileges required") ? 403 : 500;
      res.writeHead(statusCode, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "failed_to_fetch_peer_scores" }));
    }
    return;
  }

  if (req.method === "GET" && req.url === "/api/treasury/peers/live") {
    try {
      const node = getNodeInfo();
      assertTreasury(node?.node_role);
      const { peers } = await getLndPeers();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(peers.map((p: any) => ({
        pubkey: p.public_key,
        address: p.socket,
        bytes_sent: p.bytes_sent,
        bytes_received: p.bytes_received,
        is_inbound: p.is_inbound,
        ping_time: p.ping_time,
      }))));
    } catch (err: any) {
      const statusCode = String(err?.message).includes("Treasury privileges required") ? 403 : 500;
      res.writeHead(statusCode, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "failed" }));
    }
    return;
  }

  if (req.method === "POST" && req.url === "/api/treasury/peers/connect") {
    const node = getNodeInfo();
    try { assertTreasury(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const parsed = JSON.parse(body || "{}");
        let { pubkey, address } = parsed;

        // Support URI format: pubkey@host:port
        if (!pubkey && parsed.uri) {
          const parts = parsed.uri.split("@");
          if (parts.length === 2) {
            pubkey = parts[0];
            address = parts[1];
          }
        }

        if (!pubkey || pubkey.length !== 66) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Valid 66-character pubkey required" }));
          return;
        }
        if (!address) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Node address (host:port) required" }));
          return;
        }

        await connectToPeer(pubkey, address);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, pubkey, address }));
      } catch (err: any) {
        const msg = err?.message ?? "Failed to connect";
        const status = /already.*connected/i.test(msg) ? 200 : 500;
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(status === 200
          ? { ok: true, pubkey: "already_connected", address: "" }
          : { error: msg }
        ));
      }
    });
    return;
  }

  if (req.method === "GET" && req.url === "/api/treasury/fee-policy") {
    try {
      const node = getNodeInfo();
      assertTreasury(node?.node_role);
      const policy = getTreasuryFeePolicy();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(policy));
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      const code = msg.includes("Treasury privileges required") ? 403 : 500;
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: msg }));
    }
    return;
  }

  if (req.method === "POST" && req.url === "/api/treasury/fee-policy") {
    try {
      const node = getNodeInfo();
      assertTreasury(node?.node_role);

      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        try {
          const parsed = JSON.parse(body || "{}");
          const base_fee_msat = Number(parsed.base_fee_msat);
          const fee_rate_ppm = Number(parsed.fee_rate_ppm);

          if (!Number.isFinite(base_fee_msat) || base_fee_msat < 0) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Invalid base_fee_msat" }));
            return;
          }
          if (!Number.isFinite(fee_rate_ppm) || fee_rate_ppm < 0) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Invalid fee_rate_ppm" }));
            return;
          }

          setTreasuryFeePolicy(base_fee_msat, fee_rate_ppm);
          await applyTreasuryFeePolicy(base_fee_msat, fee_rate_ppm);
          const applied = markTreasuryFeePolicyApplied();

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, policy: applied }));
        } catch (err: any) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: String(err?.message ?? err) }));
        }
      });
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      const code = msg.includes("Treasury privileges required") ? 403 : 500;
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: msg }));
    }
    return;
  }

  if (req.method === "GET" && req.url === "/api/treasury/alerts") {
    try {
      const node = getNodeInfo();
      assertTreasury(node?.node_role);
      const alerts = await getTreasuryAlerts();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(alerts));
    } catch (err: any) {
      const statusCode = String(err?.message).includes("Treasury privileges required") ? 403 : 500;
      res.writeHead(statusCode, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "failed_to_fetch_alerts" }));
    }
    return;
  }

  if (req.method === "GET" && req.url === "/api/treasury/fees/dynamic-preview") {
    try {
      const node = getNodeInfo();
      assertTreasury(node?.node_role);
      const adjustments = computeDynamicFeeAdjustments();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(adjustments));
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      const code = msg.includes("Treasury privileges required") ? 403 : 400;
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: msg }));
    }
    return;
  }

  if (req.method === "POST" && req.url === "/api/treasury/fees/apply-dynamic") {
    try {
      const node = getNodeInfo();
      assertTreasury(node?.node_role);
      const adjustments = computeDynamicFeeAdjustments();
      const results = await applyDynamicFees(adjustments);
      logChannelFeeAdjustments(adjustments.filter(adj =>
        results.find(r => r.channel_id === adj.channel_id && r.applied)
      ));
      const applied = results.filter(r => r.applied).length;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, applied, total: adjustments.length, results }));
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      const code = msg.includes("Treasury privileges required") ? 403 : 400;
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: msg }));
    }
    return;
  }

  if (req.method === "GET" && req.url === "/api/treasury/capital-policy") {
    try {
      const node = getNodeInfo();
      assertTreasury(node?.node_role);
      const policy = getCapitalPolicy();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(policy));
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      const code = msg.includes("Treasury privileges required") ? 403 : 500;
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: msg }));
    }
    return;
  }

  if (req.method === "POST" && req.url === "/api/treasury/capital-policy") {
    try {
      const node = getNodeInfo();
      assertTreasury(node?.node_role);

      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        try {
          const parsed = JSON.parse(body || "{}");
          const policy = setCapitalPolicy({
            min_onchain_reserve_sats: parsed.min_onchain_reserve_sats != null ? Number(parsed.min_onchain_reserve_sats) : undefined,
            max_deploy_ratio_ppm: parsed.max_deploy_ratio_ppm != null ? Number(parsed.max_deploy_ratio_ppm) : undefined,
            max_pending_opens: parsed.max_pending_opens != null ? Number(parsed.max_pending_opens) : undefined,
            max_peer_capacity_sats: parsed.max_peer_capacity_sats != null ? Number(parsed.max_peer_capacity_sats) : undefined,
            peer_cooldown_minutes: parsed.peer_cooldown_minutes != null ? Number(parsed.peer_cooldown_minutes) : undefined,
            max_expansions_per_day: parsed.max_expansions_per_day != null ? Number(parsed.max_expansions_per_day) : undefined,
            max_daily_deploy_sats: parsed.max_daily_deploy_sats != null ? Number(parsed.max_daily_deploy_sats) : undefined,
            max_daily_loss_sats: parsed.max_daily_loss_sats != null ? Number(parsed.max_daily_loss_sats) : undefined,
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(policy));
        } catch (err: any) {
          // An out-of-range policy write is the CALLER's error, not the
          // server's. It was a 500 before this branch existed, which told an
          // operator their treasury was broken when in fact their value was
          // refused and nothing was written — the opposite of what happened.
          // The bounds travel in the body so the UI can say which field and
          // what range without parsing the message.
          //
          // ⚠ `zero_permitted` IS NOT OPTIONAL DECORATION. Both zero-rejecting
          // fields carry min: 0, so {min, max} alone would advertise a range
          // that includes a value the server refuses. The permitted set is
          // [min, max] MINUS {0} when zero_permitted is false; `reason` says
          // which of the two refusals happened. Dropping either field makes this
          // payload untrue rather than merely terse.
          if (err instanceof CapitalPolicyValidationError) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: "capital_policy_out_of_range",
                field: err.field,
                reason: err.reason,
                min: err.min,
                max: err.max,
                zero_permitted: err.zeroPermitted,
                detail: err.message,
              }),
            );
            return;
          }
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: String(err?.message ?? err) }));
        }
      });
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      const code = msg.includes("Treasury privileges required") ? 403 : 500;
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: msg }));
    }
    return;
  }

  if (req.method === "GET" && req.url === "/api/treasury/liquidity-health") {
    try {
      const node = getNodeInfo();
      assertTreasury(node?.node_role);
      const data = getLiquidityHealth();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    } catch (err: any) {
      const statusCode = String(err?.message).includes("Treasury privileges required") ? 403 : 500;
      res.writeHead(statusCode, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "failed_to_fetch_liquidity_health" }));
    }
    return;
  }

  if (req.method === "GET" && req.url?.startsWith("/api/treasury/rebalance/executions")) {
    try {
      const node = getNodeInfo();
      assertTreasury(node?.node_role);
      const url = new URL(req.url ?? "", "http://localhost");
      const limitParam = url.searchParams.get("limit");
      const limit = Math.min(500, Math.max(1, parseInt(limitParam ?? "50", 10) || 50));
      const executions = getRebalanceExecutions(limit);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(executions));
    } catch (err: any) {
      const statusCode = String(err?.message).includes("Treasury privileges required") ? 403 : 500;
      res.writeHead(statusCode, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "failed_to_fetch_rebalance_executions" }));
    }
    return;
  }

  if (req.method === "POST" && req.url === "/api/treasury/expansion/execute") {
    try {
      const node = getNodeInfo();
      if (!node) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Node info unavailable" }));
        return;
      }
      assertTreasury(node.node_role);

      // Verify synced
      if (!node.synced_to_chain) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Node not synced to chain" }));
        return;
      }

      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        try {
          const parsed = JSON.parse(body || "{}");
          const peerPubkey = parsed.peer_pubkey;
          const capacitySats = Number(parsed.capacity_sats);
          const isPrivate = parsed.is_private ?? false;
          const isDryRun = parsed.dry_run === true;
          const feeCheck = checkFeeRate(parsed.fee_rate, isDryRun ? "optional" : "required");
          if (!feeCheck.ok) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: feeCheck.error, detail: feeCheck.detail }));
            return;
          }
          const feeRate = feeCheck.rate; // sat/vB — sent = shown (fee-estimates O2, O5; D4: not required on dry_run)

          if (!peerPubkey || typeof peerPubkey !== "string") {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Invalid peer_pubkey" }));
            return;
          }

          if (!Number.isFinite(capacitySats) || capacitySats < 100000 || capacitySats > 16_777_215) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Invalid capacity_sats (must be 100k–16.7M)" }));
            return;
          }

          // Capital guardrails (policy limits) — enforce before any LND call
          try {
            await assertCanExpand(peerPubkey, capacitySats);
          } catch (err: any) {
            const isGuardrail = err instanceof CapitalGuardrailError;
            const statusCode = isGuardrail ? 429 : 500;
            res.writeHead(statusCode, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: String(err?.message ?? err) }));
            return;
          }

          // Check wallet balance
          const { chain_balance } = await getLndChainBalance();
          if (chain_balance < capacitySats) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `Insufficient balance: ${chain_balance} < ${capacitySats}` }));
            return;
          }

          // Verify peer is connected (Phase 1 requirement)
          const { peers } = await getLndPeers();
          const peer = peers.find((p) => p.public_key === peerPubkey);
          if (!peer) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Peer not connected. Connect peer first." }));
            return;
          }

          if (isDryRun) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              dry_run: true,
              would_open: { peer_pubkey: peerPubkey, capacity_sats: capacitySats, is_private: isPrivate },
            }));
            return;
          }

          // Create execution record
          const execId = createExpansionExecution(peerPubkey, capacitySats);

          try {
            // Open channel
            const result = await openTreasuryChannel(peerPubkey, capacitySats, {
              isPrivate: isPrivate,
              partnerSocket: peer.socket,
              chainFeeTokensPerVbyte: feeRate,
            });

            // Mark execution as succeeded — funding tx is broadcast
            updateExpansionExecution(
              execId,
              "succeeded",
              result.transaction_id,
              null
            );

            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: true,
                status: "submitted",
                funding_txid: result.transaction_id,
                execution_id: execId,
              })
            );
          } catch (openErr: any) {
            // Update execution as failed
            updateExpansionExecution(execId, "failed", null, String(openErr?.message ?? openErr));
            // LND refused the rate as below this node's relay floor (D6 ruling).
            if (isFeeRateTooLowRefusal(openErr)) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: FEE_RATE_BELOW_NETWORK_MINIMUM }));
              return;
            }
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: String(openErr?.message ?? openErr) }));
          }
        } catch (err: any) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: String(err?.message ?? err) }));
        }
      });
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      const code = msg.includes("Treasury privileges required") ? 403 : 500;
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: msg }));
    }
    return;
  }

  if (req.method === "GET" && req.url === "/api/treasury/rotation/candidates") {
    try {
      const node = getNodeInfo();
      assertTreasury(node?.node_role);
      const candidates = getRotationCandidates();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(candidates));
    } catch (err: any) {
      const statusCode = String(err?.message).includes("Treasury privileges required") ? 403 : 500;
      res.writeHead(statusCode, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "failed_to_fetch_rotation_candidates" }));
    }
    return;
  }

  if (req.method === "GET" && req.url?.startsWith("/api/treasury/rotation/executions")) {
    try {
      const node = getNodeInfo();
      assertTreasury(node?.node_role);
      const url = new URL(req.url ?? "", "http://localhost");
      const limitParam = url.searchParams.get("limit");
      const limit = Math.min(500, Math.max(1, parseInt(limitParam ?? "50", 10) || 50));
      const executions = getRotationExecutions(limit);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(executions));
    } catch (err: any) {
      const statusCode = String(err?.message).includes("Treasury privileges required") ? 403 : 500;
      res.writeHead(statusCode, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "failed_to_fetch_rotation_executions" }));
    }
    return;
  }

  if (req.method === "POST" && req.url === "/api/treasury/rotation/execute") {
    try {
      const node = getNodeInfo();
      if (!node) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Node info unavailable" }));
        return;
      }
      assertTreasury(node.node_role);

      if (!node.synced_to_chain) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Node not synced to chain" }));
        return;
      }

      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        try {
          const parsed = JSON.parse(body || "{}");
          const channelId = parsed.channel_id;
          const isForceClose = parsed.is_force_close === true;
          const isDryRun = parsed.dry_run === true;
          const feeCheck = checkFeeRate(parsed.fee_rate, isForceClose ? "forbidden" : isDryRun ? "optional" : "required");
          if (!feeCheck.ok) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: feeCheck.error, detail: feeCheck.detail }));
            return;
          }
          const feeRate = feeCheck.rate; // sat/vB — proposed to the peer (fee-estimates R2; F1, D1, D4)

          if (!channelId || typeof channelId !== "string") {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Invalid channel_id" }));
            return;
          }

          // Look up channel in DB
          const channel = db
            .prepare(`SELECT channel_id, peer_pubkey, capacity_sat, local_balance_sat, active FROM lnd_channels WHERE channel_id = ?`)
            .get(channelId) as { channel_id: string; peer_pubkey: string; capacity_sat: number; local_balance_sat: number; active: number } | undefined;

          if (!channel) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Channel not found" }));
            return;
          }

          if (!channel.active) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Channel is not active — cannot cooperatively close" }));
            return;
          }

          // Safety: never rotate the treasury channel
          if (ENV.treasuryPubkey && channel.peer_pubkey === ENV.treasuryPubkey) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Cannot close the treasury channel" }));
            return;
          }

          // Fetch live LND channels to resolve transaction_id and transaction_vout
          const { channels: lndChannels } = await getLndChannels();
          const lndChannel = lndChannels.find(c => c.id === channelId);

          if (!lndChannel) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Channel not found in LND — may already be closed" }));
            return;
          }

          // Get rotation candidate info for the audit record
          const candidates = getRotationCandidates();
          const candidate = candidates.find(c => c.channel_id === channelId);
          const roiPpm = candidate?.roi_ppm ?? 0;
          const reason = candidate?.reason ?? "manual rotation";

          // Daily loss cap check (skip for dry runs)
          if (!isDryRun) {
            try {
              assertDailyLossCapNotExceeded(0);
            } catch (err: any) {
              const isCapError = err instanceof DailyLossCapError;
              res.writeHead(isCapError ? 429 : 500, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: String(err?.message ?? err) }));
              return;
            }
          }

          if (isDryRun) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              dry_run: true,
              would_close: {
                channel_id: channel.channel_id,
                peer_pubkey: channel.peer_pubkey,
                capacity_sats: channel.capacity_sat,
                local_sats: channel.local_balance_sat,
                roi_ppm: roiPpm,
                reason,
                is_force_close: isForceClose,
              },
            }));
            return;
          }

          const execId = createRotationExecution(
            channel.channel_id,
            channel.peer_pubkey,
            channel.capacity_sat,
            channel.local_balance_sat,
            roiPpm,
            reason,
            isForceClose
          );

          try {
            const result = await closeTreasuryChannel(
              lndChannel.transaction_id,
              lndChannel.transaction_vout,
              { isForce: isForceClose, chainFeeTokensPerVbyte: feeRate }
            );

            updateRotationExecution(execId, "submitted", result.transaction_id ?? null, null);

            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              ok: true,
              status: "submitted",
              closing_txid: result.transaction_id ?? null,
              execution_id: execId,
            }));
          } catch (closeErr: any) {
            updateRotationExecution(execId, "failed", null, String(closeErr?.message ?? closeErr));
            // LND refused the proposed rate as below this node's relay floor,
            // before anything reached the peer (D6 ruling, extended to the close).
            // A force close sends no rate, so it cannot get this refusal.
            if (!isForceClose && isFeeRateTooLowRefusal(closeErr)) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: FEE_RATE_BELOW_NETWORK_MINIMUM }));
              return;
            }
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: String(closeErr?.message ?? closeErr) }));
          }
        } catch (err: any) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: String(err?.message ?? err) }));
        }
      });
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      const code = msg.includes("Treasury privileges required") ? 403 : 500;
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: msg }));
    }
    return;
  }

  // ─── Loop Out rebalance endpoints ────────────────────────────────────────

  if (req.method === "GET" && req.url === "/api/treasury/rebalance/loop-out/terms") {
    try {
      const node = getNodeInfo();
      assertTreasury(node?.node_role);
      const loop = await isLoopAvailable();
      if (!loop.available) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Loop not available", details: loop.error }));
        return;
      }
      const terms = await getLoopOutTerms();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(terms));
    } catch (err: any) {
      const code = String(err?.message).includes("Treasury privileges required") ? 403 : 500;
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "failed_to_get_loop_terms" }));
    }
    return;
  }

  if (req.method === "GET" && req.url?.startsWith("/api/treasury/rebalance/loop-out/quote")) {
    try {
      const node = getNodeInfo();
      assertTreasury(node?.node_role);
      const loop = await isLoopAvailable();
      if (!loop.available) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Loop not available", details: loop.error }));
        return;
      }
      const url = new URL(req.url ?? "", "http://localhost");
      const amountSats = Number(url.searchParams.get("amount_sats"));
      const channelId = url.searchParams.get("channel_id") ?? undefined;
      if (!Number.isFinite(amountSats) || amountSats <= 0) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "amount_sats query param required (positive number)" }));
        return;
      }
      const quote = await getLoopOutQuote(amountSats);
      // "Acceptable" = execute would not refuse at this moment: the flag runs
      // the same pre-checks executeLoopOut runs before money moves, and none
      // of them moves money (loop-fee-ceilings spec §4, B7).
      let acceptable = true;
      let refusal: { code: string | null; detail: string } | null = null;
      try {
        await checkLoopOutPreconditions({ channel_id: channelId, amount_sats: amountSats });
      } catch (e: any) {
        if (e instanceof LoopOutError) {
          acceptable = false;
          refusal = { code: e.code ?? null, detail: e.message };
        } else if (e instanceof DailyLossCapError) {
          acceptable = false;
          refusal = { code: "daily_loss_cap", detail: e.message };
        } else {
          throw e;
        }
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ...quote, channel_id: channelId, acceptable, refusal }));
    } catch (err: any) {
      const code = String(err?.message).includes("Treasury privileges required") ? 403 : 500;
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "failed_to_get_loop_quote" }));
    }
    return;
  }

  if (req.method === "GET" && req.url === "/api/treasury/rebalance/loop-out/status") {
    try {
      const node = getNodeInfo();
      assertTreasury(node?.node_role);
      const loop = await isLoopAvailable();
      const executions = getRebalanceExecutions(100);
      const inFlight = executions.filter(
        (e) => e.type === "loop_out" && (e.status === "requested" || e.status === "submitted")
      );
      const since24h = Date.now() - 24 * 60 * 60 * 1000;
      const completedToday = executions.filter(
        (e) => e.type === "loop_out" && e.status === "succeeded" && e.created_at >= since24h
      );
      const totalCostToday = completedToday.reduce((sum, e) => sum + (e.fee_paid_sats ?? 0), 0);
      const { getDailyLossSats } = await import("./utils/loss-cap");
      const { getCapitalPolicy } = await import("./api/treasury-capital-policy");
      const policy = getCapitalPolicy();
      const dailyLoss = getDailyLossSats();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        loop_available: loop.available,
        loop_version: loop.version ?? null,
        in_flight_swaps: inFlight.length,
        completed_today: completedToday.length,
        total_cost_today_sats: totalCostToday,
        daily_loss_cap_remaining_sats: Math.max(0, policy.max_daily_loss_sats - dailyLoss),
      }));
    } catch (err: any) {
      const code = String(err?.message).includes("Treasury privileges required") ? 403 : 500;
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "failed_to_get_loop_status" }));
    }
    return;
  }

  if (req.method === "POST" && req.url === "/api/treasury/rebalance/loop-out/auto") {
    try {
      const node = getNodeInfo();
      assertTreasury(node?.node_role);
      const loop = await isLoopAvailable();
      if (!loop.available) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Loop not available", details: loop.error }));
        return;
      }
      const result = await autoLoopOutRebalance();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    } catch (err: any) {
      if (err instanceof DailyLossCapError) {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
        return;
      }
      const code = String(err?.message).includes("Treasury privileges required") ? 403 : 500;
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "auto_loop_out_failed" }));
    }
    return;
  }

  if (req.method === "POST" && req.url === "/api/treasury/rebalance/loop-out") {
    try {
      const node = getNodeInfo();
      assertTreasury(node?.node_role);
      const loop = await isLoopAvailable();
      if (!loop.available) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Loop not available", details: loop.error }));
        return;
      }
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        try {
          const parsed = JSON.parse(body || "{}");
          // Only the channel and the amount are read. The body's ceiling
          // overrides and conf_target are dropped: the ceilings come from the
          // swap's own in-call quote, and the sweep targets the default
          // (loop-fee-ceilings spec §4 C1–C3, F6, ruling 1).
          const { channel_id, amount_sats } = parsed;
          if (!channel_id || !amount_sats) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "channel_id and amount_sats are required" }));
            return;
          }
          const result = await executeLoopOut({
            channel_id: String(channel_id),
            amount_sats: Number(amount_sats),
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
        } catch (err: any) {
          if (err instanceof LoopOutError && err.code) {
            // A refusal before initiation, with its own code.
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err.code, detail: err.message }));
          } else if (err instanceof LoopOutError) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err.message }));
          } else if (err instanceof DailyLossCapError) {
            res.writeHead(429, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err.message }));
          } else {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err?.message ?? "loop_out_failed" }));
          }
        }
      });
    } catch (err: any) {
      const code = String(err?.message).includes("Treasury privileges required") ? 403 : 500;
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
    }
    return;
  }

  // ─── Member liquidity advisor endpoints (member node) ─────────────────────

  if (req.method === "GET" && req.url === "/api/liquidity/status") {
    try {
      const data = await getMemberLiquidityStatus();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
    }
    return;
  }

  if (req.method === "GET" && req.url?.startsWith("/api/liquidity/history")) {
    try {
      const urlObj = new URL(req.url, `http://localhost`);
      const channelId = urlObj.searchParams.get("channelId") ?? "";
      const limit = urlObj.searchParams.has("limit") ? Number(urlObj.searchParams.get("limit")) : undefined;
      if (!channelId) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "channelId query param required" }));
        return;
      }
      const data = getMemberLiquidityHistory(channelId, limit);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
    }
    return;
  }

  if (req.method === "PATCH" && req.url === "/api/liquidity/config") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try {
        const parsed = JSON.parse(body || "{}");
        const { channel_role } = parsed;
        if (!channel_role || !["merchant", "farmer", "unknown"].includes(channel_role)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "channel_role must be 'merchant', 'farmer', or 'unknown'" }));
          return;
        }
        db.prepare("UPDATE member_liquidity_advisor_config SET channel_role = ?, updated_at = ? WHERE id = 1")
          .run(channel_role, Date.now());
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, channel_role }));
      } catch (err: any) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err?.message }));
      }
    });
    return;
  }

  // Drive-mode P3: the automatic-transfer settings (transfers/transferSettings.ts).
  // Stored and shown only; nothing in P3 reads them to move money.
  if (req.method === "GET" && req.url === "/api/transfers/settings") {
    await handleTransferSettingsGet(res);
    return;
  }

  if (req.method === "PATCH" && req.url === "/api/transfers/settings") {
    await handleTransferSettingsPatch(req, res);
    return;
  }

  if (req.method === "POST" && req.url === "/api/pay") {
    try {
      let body = "";

      req.on("data", chunk => {
        body += chunk.toString();
      });

      req.on("end", async () => {
        try {
          const { payment_request } = JSON.parse(body);

          if (!payment_request) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: "missing_payment_request" }));
            return;
          }

          const node = getNodeInfo();
          if (!node) {
            res.writeHead(500);
            res.end(JSON.stringify({ error: "node_info_unavailable" }));
            return;
          }

          // Decode payment request first (needed for rate limiting and logging)
          const { lnd: lndClient } = getLndClient();
          let decodedRequest: { id: string; destination: string; tokens: number; mtokens: string } | null = null;
          try {
            // Raw ln-service call off getLndClient()'s handle, so it does not
            // inherit an lnd.ts wrapper's deadline and binds its own. Bounded
            // rather than held: the decode commits nothing, and a decode that
            // times out means no payment was attempted.
            decodedRequest = await withDeadline(
              "pay:decodePaymentRequest",
              () => decodePaymentRequest({ lnd: lndClient, request: payment_request }),
              LND_GOSSIP_CALL_TIMEOUT_MS,
            );
          } catch (decodeErr) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_payment_request" }));
            return;
          }

          if (!decodedRequest) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "failed_to_decode_payment_request" }));
            return;
          }

          try {
            // Treasury can always pay; members need active membership
            if (node.node_role !== "treasury") {
              assertActiveMember(node.membership_status);
            }
            assertRateLimit(decodedRequest.tokens);

            // A member's payment carries the fee limit (drive-mode P1 item 4).
            const result = await payInvoice(payment_request, decodedRequest.mtokens);

            // Persist successful payment
            insertOutboundPayment({
              payment_hash: result.id,
              payment_request,
              destination: decodedRequest.destination,
              tokens: result.tokens,
              fee: result.fee,
              status: "succeeded",
            });

            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(result));
          } catch (err: any) {
            console.error("PAY ERROR:", err);

            // Tier 2 routing-gate denial → HTTP 402 with structured body
            // per spec §5.2. Don't persist as a failed payment because
            // no LND attempt was made.
            if (err?.name === "Tier2Denied") {
              res.writeHead(402, { "Content-Type": "application/json" });
              res.end(JSON.stringify(err.body));
              return;
            }

            // Persist failed payment (includes rate-limited payments)
            insertOutboundPayment({
              payment_hash: decodedRequest.id,
              payment_request,
              destination: decodedRequest.destination,
              tokens: decodedRequest.tokens,
              fee: 0,
              status: "failed",
            });

            // Check if it's a rate limit error (429) or other error (403)
            const isRateLimitError = String(err).includes("Rate limit exceeded");
            const statusCode = isRateLimitError ? 429 : 403;

            res.writeHead(statusCode, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: String(err) }));
          }
        } catch (err: any) {
          console.error("PAY ERROR (outer):", err);
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err?.message ?? "payment_failed" }));
        }
      });
    } catch {
      res.writeHead(500);
      res.end(JSON.stringify({ error: "payment_failed" }));
    }
    return;
  }

  if (req.method === "GET" && req.url === "/api/node/preflight") {
    try {
      const keysendEnabled = await isKeysendEnabled();

      const checks = [
        {
          check: "keysend_enabled",
          passed: keysendEnabled,
          message: keysendEnabled
            ? "Keysend payments are enabled"
            : 'Keysend is not enabled. Go to Umbrel → Lightning → Settings → Enable "Receive Keysend Payments" → Restart LND, then retry.',
          required: true,
        },
      ];

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ checks, all_passed: checks.every((c) => c.passed) }));
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "preflight_check_failed" }));
    }
    return;
  }

  // LND credential/connectivity probe — per-scope, REPORT-ONLY, TREASURY-ONLY.
  // Gives the fault classifier in lightning/lndHealth.ts a consumer; before
  // this, no LND credential, permission or connectivity fault was observable
  // anywhere in the app.
  //
  // ⚠ SHIPS WITH NO CALLER AUTHENTICATION, BY DECISION. The check below is
  // assertTreasury(node_role) — a NODE-ROLE check ("am I the treasury node?"),
  // which passes for EVERY caller once this node is the treasury. It is not
  // caller authentication and must not be read as any. Port 3101 is published
  // on 0.0.0.0 (bitcorn-lightning-node/docker-compose.yml:5-6), so on the
  // treasury node anything that can route here can read this. What it discloses
  // — that an LND scope is faulted, and the raw fault text — is accepted
  // disclosure, recorded with its rationale in the bitcorn-research decision
  // record 2026-08-19-lnd-health-endpoint-unauthenticated-treasury-only.md.
  //
  // FLIP OBLIGATION: when caller authentication lands, this endpoint moves
  // behind it. The role check is deliberately INLINE here rather than inside
  // the handler module so that grepping this file for the route literal and
  // reading upward shows what actually gates the branch.
  //
  // Member nodes get 403 rather than a missing route: registered-and-refusing,
  // because a route absent at registration has no mechanism here (dispatch is a
  // flat if-sequence in one function) and the only startup-time trigger would be
  // node_role, which is 'external' until the first LND sync lands.
  //
  // The response is the classifier's LndHealthReport verbatim — no translation
  // layer, and deliberately NO aggregate verdict under any name, because a
  // rollup is what hides the dangerous case (onchain:read alive, offchain:read
  // lost). HTTP 200 means "the probe ran, here is what it found", whatever the
  // kinds are; making the status depend on the kinds would reintroduce the
  // aggregate through the status line. 403 = not the treasury node.
  if (req.method === "GET" && req.url === "/api/node/lnd-probe") {
    const node = getNodeInfo();
    try {
      assertTreasury(node?.node_role);
    } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "treasury_required", detail: err?.message }));
      return;
    }
    try {
      const report = await runTimeoutBoundLndProbe(Date.now());
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(report));
    } catch (err: any) {
      console.error("[lnd-probe] probe failed:", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "lnd_probe_failed" }));
    }
    return;
  }

  // drive-mode P2 item 14: fees paid over the last 30 days — payment fees and
  // swap fees, read-only (api/member-costs.ts).
  if (req.method === "GET" && req.url === "/api/member/costs") {
    try {
      const node = getNodeInfo();
      if (!node) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "node_info_unavailable" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(getMemberCosts(node.pubkey)));
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
    }
    return;
  }

  if (req.method === "GET" && req.url === "/api/member/stats") {
    try {
      const node = getNodeInfo();
      const hubPubkey = ENV.treasuryPubkey;

      // ⚠ THESE TWO LIVE READS ARE WHY THIS ENDPOINT LAUNDERED A FROZEN
      // BALANCE. Both were `catch {}` marked "non-fatal", which is honest about
      // intent (a peer or keysend probe should not 500 the dashboard) and wrong
      // about consequence: when LND is unreachable BOTH fail, both are
      // swallowed, and the handler still answers 200 with SQLite-sourced channel
      // numbers. The poll succeeds, so nothing downstream can tell. Staying
      // non-fatal is correct; being silent was not.
      let isPeeredToHub = false;
      let lndLiveReadOk = true;
      if (hubPubkey) {
        try {
          const { peers } = await getLndPeers();
          isPeeredToHub = peers.some((p: any) => p.public_key === hubPubkey);
        } catch (err) {
          // Still non-fatal. But recorded, and logged with the shared
          // unwrapper — ln-service throws [503, 'Name', {err}] arrays whose
          // top-level .message is undefined, so `err.message` here would print
          // nothing useful.
          lndLiveReadOk = false;
          console.warn("[member-stats] live peer check failed:", lndFaultDetail(err));
        }
      }

      let keysendEnabled = false;
      try {
        keysendEnabled = await isKeysendEnabled();
      } catch (err) {
        lndLiveReadOk = false;
        console.warn("[member-stats] live keysend check failed:", lndFaultDetail(err));
      }

      // updated_at is selected so the numbers can carry their own age. Without
      // it these balances are indistinguishable from live ones no matter how
      // long the sync loop has been failing.
      // The hub rule (drive-mode P1 item 1): the largest active channel, or —
      // with none active — the largest inactive one, for display only, which
      // keeps the dashboard's "inactive" badge (R18(2)).
      const treasuryChannel = hubPubkey ? getHubChannelForDisplay() ?? undefined : undefined;

      // Milliseconds: payments_forwarded.created_at is written as
      // `new Date(f.created_at).getTime()` (lightning/persist-forwarded.ts).
      // Seconds-based cutoffs put every row inside both windows, so each
      // reported the lifetime total. Pinned by
      // api/memberStatsForwardedFees.http.test.ts.
      const nowMs = Date.now();
      const cutoff24h = nowMs - 86_400_000;
      const cutoff30d = nowMs - 86_400_000 * 30;

      const feesTotal = db
        .prepare("SELECT COALESCE(SUM(fee), 0) as total FROM payments_forwarded")
        .get() as { total: number };
      const fees24h = db
        .prepare(
          "SELECT COALESCE(SUM(fee), 0) as total FROM payments_forwarded WHERE created_at >= ?"
        )
        .get(cutoff24h) as { total: number };
      const fees30d = db
        .prepare(
          "SELECT COALESCE(SUM(fee), 0) as total FROM payments_forwarded WHERE created_at >= ?"
        )
        .get(cutoff30d) as { total: number };

      // Lifetime received (P6-1, PR 6): the farmer dashboard's "Received,
      // lifetime" detail (J7 — never a headline number). payments_inbound holds
      // every settled inbound invoice, written by the sync loop
      // (lightning/persist-inbound.ts), so this is SQLite like the rest of the
      // route: no LND read, and no dependence on the Payments page's
      // settlement sync. It counts every settled receipt, a Loop In payment
      // included, which is why the UI calls it "received", not "earnings".
      const receivedLifetime = db
        .prepare("SELECT COALESCE(SUM(tokens), 0) as total FROM payments_inbound")
        .get() as { total: number };

      // ── The LND TLS certificate's expiry, read from local disk. ──
      //
      // WHY THIS FIELD RIDES THIS ENDPOINT AND NOT ANOTHER. An expired cert is
      // detected precisely when every gRPC call is failing, so a warning about
      // it is useless on a surface that fails with LND. This route survives
      // that state — its two live reads are swallowed into lnd_live_read_ok
      // above and everything else is SQLite — and the cert itself needs no LND
      // at all (readCertExpiry.ts reads /lnd/tls.cert, a live bind mount). So
      // the fact and its carrier are both available during the fault. Pinned by
      // api/memberStatsCertExpiry.http.test.ts, which asserts one body carrying
      // lnd_live_read_ok:false AND a non-null cert_expiry together.
      //
      // ⚠ COMPUTED PER REQUEST, deliberately. maybeCheckCertExpiry() is
      // rate-limited to once a day and retains no outcome, so calling it here
      // would return nulls on ~95 of every 96 calls. Reading directly also
      // sidesteps a live defect: certExpiryMessage's nowMs parameter is
      // accepted but never read (certExpiry.ts:157-180), so a message rendered
      // from a cached inspection would carry a daysRemaining frozen at check
      // time. A fresh read makes that unreachable rather than worked around.
      // Cost is one readFileSync + one X509 parse — the same order as the two
      // existsSync calls isLndAvailable() already makes on the LND hot path.
      //
      // ⚠ `unknown` TRAVELS TRUTHFULLY. It is NOT folded into `ok` or into
      // null: "the cert is fine" and "we could not read the cert" are different
      // claims, and collapsing them is the silent-failure pattern this arc
      // exists to remove (certExpiry.ts:124-130). Whether a farmer is SHOWN
      // `unknown` is a UI policy and lives in the web helper, not here.
      //
      // null means the computation itself threw. readLocalCertExpiry turns
      // every filesystem and parse outcome into a result rather than an
      // exception, so this is the residual "something we did not anticipate"
      // case — and it must not take the rest of the dashboard down with it.
      let certExpiry: { level: string; message: string | null; not_after_ms: number | null } | null;
      try {
        const inspection = readLocalCertExpiry(Date.now());
        certExpiry = {
          level: certExpiryLevel(inspection),
          message: certExpiryMessage(inspection, Date.now()),
          not_after_ms: inspection.ok ? inspection.notAfterMs : null,
        };
      } catch (err) {
        console.warn("[member-stats] cert expiry read failed:", lndFaultDetail(err));
        certExpiry = null;
      }

      const result = {
        hub_pubkey: hubPubkey || null,
        membership_status: node?.membership_status ?? "unsynced",
        node_role: node?.node_role ?? "external",
        is_peered_to_hub: isPeeredToHub,
        keysend_enabled: keysendEnabled,
        // Whether BOTH live LND reads above succeeded. false means these
        // channel numbers are SQLite-sourced and LND could not be reached this
        // request — the state that previously looked identical to healthy.
        lnd_live_read_ok: lndLiveReadOk,
        // Read from disk this request, independent of the two live reads above.
        cert_expiry: certExpiry,
        // node-version-alert (R4): the member line when LND is below the
        // minimum, else null. From the sync loop's in-memory read, so it needs
        // no LND this request (lightning/lndVersion.ts).
        node_update_notice: nodeUpdateNoticeText(getLndVersion()),
        treasury_channel: treasuryChannel
          ? {
              channel_id: treasuryChannel.channel_id,
              local_sats: treasuryChannel.local_balance_sat,
              remote_sats: treasuryChannel.remote_balance_sat,
              capacity_sats: treasuryChannel.capacity_sat,
              is_active: Boolean(treasuryChannel.active),
              // Both capacity figures and their components (drive-mode P1
              // item 2, spec §3.3): room_to_send_sats / room_to_receive_sats,
              // the reserves, in-flight HTLCs (reported, not subtracted,
              // R18(4)) and the commitment fee (reported only).
              ...capacityOf(treasuryChannel),
              // Provenance travels WITH the numbers it describes, rather than
              // as a sibling field a consumer has to remember to join.
              freshness: channelDataFreshness(treasuryChannel.updated_at, Date.now()),
            }
          : null,
        forwarded_fees: {
          total_sats: feesTotal.total,
          last_24h_sats: fees24h.total,
          last_30d_sats: fees30d.total,
        },
        lifetime_received_sats: receivedLifetime.total,
      };

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "failed_to_fetch_member_stats" }));
    }
    return;
  }

  if (req.method === "POST" && req.url === "/api/member/open-channel") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const parsed = JSON.parse(body || "{}");
        const capacitySats = Number(parsed.capacity_sats);
        const feeCheck = checkFeeRate(parsed.fee_rate, "required");
        if (!feeCheck.ok) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: feeCheck.error, detail: feeCheck.detail }));
          return;
        }
        const feeRate = feeCheck.rate; // sat/vB — sent = shown (fee-estimates O2, O5, P16)
        const partnerSocket: string | undefined =
          parsed.partner_socket && typeof parsed.partner_socket === "string"
            ? parsed.partner_socket.trim() || undefined
            : undefined;

        if (!Number.isFinite(capacitySats) || capacitySats < 100_000) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "capacity_sats must be at least 100,000" }));
          return;
        }

        const hubPubkey = ENV.treasuryPubkey;
        if (!hubPubkey) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Hub pubkey not configured on this node" }));
          return;
        }

        // Membership gate, app side (membership-gating M1, R4). The treasury's
        // own verdict rides on its status response; false refuses here, before
        // any funding step, so nothing goes on chain. Unknown — a treasury that
        // sends no verdict, a null verdict, a failed status fetch, or a status
        // that is not VERIFIED (treasury-price-trust spec §4 R9: `ok` is the
        // verified variant only) — lets the open through and the treasury's
        // channel acceptor decides.
        const local = await fetchLocalSubscriptionStatus();
        if (local.ok && local.status.open_channel_allowed === false) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "membership_not_paid" }));
          return;
        }

        // Connect to peer first if socket address provided
        if (partnerSocket) {
          await connectToPeer(hubPubkey, partnerSocket);
        }

        const result = await openTreasuryChannel(hubPubkey, capacitySats, {
          isPrivate: false,
          partnerSocket,
          chainFeeTokensPerVbyte: feeRate,
        });

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, funding_txid: result.transaction_id ?? null }));
      } catch (err: any) {
        // The treasury's acceptor refused (the verdict was unknown, or stale):
        // the same answer as the app check above (M1, item A).
        if (isAcceptorRefusal(err)) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "membership_not_paid" }));
          return;
        }
        // LND refused the rate as below this node's relay floor (D6 ruling).
        if (isFeeRateTooLowRefusal(err)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: FEE_RATE_BELOW_NETWORK_MINIMUM }));
          return;
        }
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err?.message ?? "failed_to_open_channel" }));
      }
    });
    return;
  }

  // ═══════════════════════════════════════════════════════════════════════
  // RECOMMENDED PEERS (curated external peer list from Worker)
  // ═══════════════════════════════════════════════════════════════════════

  if (req.method === "GET" && req.url === "/api/network/recommended-peers") {
    try {
      // Worker-side: public — no Bearer required.
      let response: Response;
      try {
        response = await workerFetch("/recommended-peers");
      } catch (err: any) {
        if (err instanceof WorkerFetchError && err.reason === "not_configured") {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "worker_not_configured" }));
          return;
        }
        throw err;
      }
      if (!response.ok) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "recommended_peers_unavailable" }));
        return;
      }
      const peers = (await response.json()) as Array<{
        id: string; label: string; pubkey: string; socket: string;
        description: string; recommended_channel_size_sat: number; advanced: boolean;
      }>;

      // Enrich with local LND state
      const [lndPeers, lndChannels] = await Promise.all([
        getLndPeers().then((p) => p.peers ?? []).catch(() => []),
        getLndChannels().then((c) => c.channels ?? []).catch(() => []),
      ]);

      const connectedPubkeys = new Set((lndPeers as any[]).map((p: any) => p.public_key));
      const channelsByPeer = new Map<string, any[]>();
      for (const ch of lndChannels as any[]) {
        const pk = ch.partner_public_key;
        if (!channelsByPeer.has(pk)) channelsByPeer.set(pk, []);
        channelsByPeer.get(pk)!.push(ch);
      }

      const enriched = peers.map((peer) => ({
        ...peer,
        connected: connectedPubkeys.has(peer.pubkey),
        has_channel: channelsByPeer.has(peer.pubkey),
        channels: (channelsByPeer.get(peer.pubkey) ?? []).map((ch: any) => ({
          channel_id: ch.id,
          capacity_sat: ch.capacity,
          local_balance_sat: ch.local_balance,
          remote_balance_sat: ch.remote_balance,
          active: ch.is_active,
        })),
      }));

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(enriched));
    } catch (err: any) {
      console.error("[recommended-peers]", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "recommended_peers_error" }));
    }
    return;
  }

  // POST /api/lightning/open-recommended-channel REMOVED.
  //
  // It funded a channel to a pubkey taken LIVE from the Worker's
  // /recommended-peers on every call — no local cache, no prior-seen check
  // against lnd_peers/lnd_channels/contacts, no operator approval step, and no
  // upper bound on local_funding_amount_sat beyond a 100k floor. It also
  // carried NO role gate, so it executed on member nodes as readily as on the
  // treasury, and it was one of the two openTreasuryChannel call sites that
  // never reached assertCanExpand() — so max_peer_capacity_sats could not catch
  // a duplicate open to a peer already funded.
  //
  // It had no caller. The UI panel that would have driven it was deleted
  // earlier on architectural grounds — see the note at web App.tsx where
  // RecommendedPeersPanel used to render: the hub-and-spoke model uses
  // intentionally unbalanced merchant/farmer lanes and members do not need
  // external peers. The route outlived the panel.
  //
  // The GET /api/network/recommended-peers enrichment route above is a
  // SEPARATE route with its own behaviour and deliberately stays.

  // ═══════════════════════════════════════════════════════════════════════
  // NETWORK PAYMENTS
  // ═══════════════════════════════════════════════════════════════════════

  // The cached rate with its age and state (drive-mode P1 item 3). Always
  // 200: "no rate" is state "none" with usd null, not an error (R18(9)).
  if (req.method === "GET" && req.url === "/api/exchange-rate") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(getBtcUsd()));
    return;
  }

  if (req.method === "POST" && req.url === "/api/network/sync-settlements") {
    try {
      const result = syncNetworkInvoiceSettlements();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...result }));
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "sync_failed" }));
    }
    return;
  }

  // Delete a pending/failed/expired payment record (not succeeded — those are audit records)
  if (req.method === "DELETE" && req.url?.startsWith("/api/network/payments/")) {
    const paymentId = req.url.split("/api/network/payments/")[1]?.split("?")[0];
    if (!paymentId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "payment_id_required" }));
      return;
    }
    try {
      const row = db.prepare("SELECT id, status FROM network_payments WHERE id = ?").get(Number(paymentId)) as { id: number; status: string } | undefined;
      if (!row) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "payment_not_found" }));
        return;
      }
      if (row.status === "succeeded") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "cannot_delete_succeeded_payment" }));
        return;
      }
      db.prepare("DELETE FROM network_payments WHERE id = ?").run(row.id);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, deleted_id: row.id }));
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "delete_failed" }));
    }
    return;
  }

  if (req.method === "POST" && req.url === "/api/network/decode") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const { payment_request } = JSON.parse(body || "{}");
        if (!payment_request) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "missing_payment_request" }));
          return;
        }
        const decoded = await decodeInvoice(payment_request);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(decoded));
      } catch (err: any) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err?.message ?? "invalid_payment_request" }));
      }
    });
    return;
  }

  if (req.method === "POST" && req.url === "/api/network/pay") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const { payment_request } = JSON.parse(body || "{}");
        if (!payment_request) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "missing_payment_request" }));
          return;
        }

        const node = getNodeInfo();
        if (!node) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "node_info_unavailable" }));
          return;
        }
        // Treasury can always pay; members need active membership
        if (node.node_role !== "treasury") {
          assertActiveMember(node.membership_status);
        }

        const result = await payNetworkInvoice(payment_request);
        res.writeHead(result.ok ? 200 : 402, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result));
      } catch (err: any) {
        // Tier 2 routing-gate denial → HTTP 402 with structured body
        // per spec §5.2.
        if (err?.name === "Tier2Denied") {
          res.writeHead(402, { "Content-Type": "application/json" });
          res.end(JSON.stringify(err.body));
          return;
        }
        const msg = String(err?.message ?? err);
        const isRateLimit = msg.includes("Rate limit exceeded");
        const isMembership = msg.includes("Active membership required");
        const code = isRateLimit ? 429 : isMembership ? 403 : 500;
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: msg }));
      }
    });
    return;
  }

  if (req.method === "POST" && req.url === "/api/network/invoice") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        // Tier 2 gate: invoice-generation routes that mint invoices
        // routed through the treasury are gated alongside payInvoice
        // per spec §5.2 ("the same check applies").
        try { assertTier2RoutingAllowed(); } catch (err: any) {
          if (err?.name === "Tier2Denied") {
            res.writeHead(402, { "Content-Type": "application/json" });
            res.end(JSON.stringify(err.body));
            return;
          }
          throw err;
        }
        const { amount_sats, memo } = JSON.parse(body || "{}");
        if (!amount_sats || amount_sats <= 0) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "amount_sats must be positive" }));
          return;
        }
        const result = await createPaymentInvoice(amount_sats, memo);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result));
      } catch (err: any) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err?.message ?? "invoice_creation_failed" }));
      }
    });
    return;
  }

  if (req.method === "GET" && req.url?.startsWith("/api/network/payments")) {
    try {
      const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
      const direction = url.searchParams.get("direction") ?? undefined;
      const status = url.searchParams.get("status") ?? undefined;
      const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined;
      const offset = url.searchParams.has("offset") ? Number(url.searchParams.get("offset")) : undefined;

      const payments = getNetworkPayments({ direction, status, limit, offset });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payments));
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "failed_to_fetch_payments" }));
    }
    return;
  }

  // ═══════════════════════════════════════════════════════════════════════
  // CONTACTS
  // ═══════════════════════════════════════════════════════════════════════

  // Helper: build contact response with parsed tags + joined channels
  function contactRow(row: any) {
    const channels = db
      .prepare(
        "SELECT channel_id, capacity_sat, local_balance_sat, remote_balance_sat, active FROM lnd_channels WHERE peer_pubkey = ?"
      )
      .all(row.pubkey) as Array<{
      channel_id: string;
      capacity_sat: number;
      local_balance_sat: number;
      remote_balance_sat: number;
      active: number;
    }>;
    return {
      id: row.id,
      pubkey: row.pubkey,
      name: row.name,
      notes: row.notes ?? null,
      tags: row.tags
        ? row.tags
            .split(",")
            .map((t: string) => t.trim())
            .filter(Boolean)
        : [],
      source: row.source,
      created_at: row.created_at,
      updated_at: row.updated_at,
      channels: channels.map((ch) => ({
        channel_id: ch.channel_id,
        capacity_sats: ch.capacity_sat,
        local_sats: ch.local_balance_sat,
        remote_sats: ch.remote_balance_sat,
        is_active: !!ch.active,
      })),
    };
  }

  // Helper: the contact a PATCH/DELETE URL addresses. The row whose stored
  // pubkey EQUALS the decoded parameter comes first — UNIQUE(pubkey) is
  // binary, so at most one can — because the Contacts page sends each row's
  // stored value, and an edit on a case twin's row must land on that twin.
  // Only if none equals it: the case-insensitive tie-break winner, the row
  // classification uses. The parameter is compared, never validated, so a
  // legacy malformed row stays editable and deletable (spec 2026-10-28-
  // billing-pubkey-case §2.2 C3/C4, O-1 as refined, O-4(b)).
  function contactForParam(pubkey: string): ContactRow | undefined {
    const exact = db.prepare("SELECT * FROM contacts WHERE pubkey = ?").get(pubkey) as ContactRow | undefined;
    return exact ?? findContactByPubkey(pubkey);
  }

  // Helper: the decoded :pubkey of a PATCH/DELETE URL, or null when it does
  // not URL-decode. A null is answered like no match (404) — it has no value
  // to compare — and is not format validation.
  function contactParam(url: string): string | null {
    try {
      return decodeURIComponent(url.slice("/api/contacts/".length));
    } catch {
      return null;
    }
  }

  // GET /api/contacts
  if (req.method === "GET" && req.url === "/api/contacts") {
    try {
      const rows = db
        .prepare("SELECT * FROM contacts ORDER BY name COLLATE NOCASE ASC")
        .all() as any[];
      const contacts = rows.map(contactRow);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(contacts));
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "failed_to_fetch_contacts" }));
    }
    return;
  }

  // POST /api/contacts/sync-peers  (must be before POST /api/contacts)
  if (req.method === "POST" && req.url === "/api/contacts/sync-peers") {
    try {
      // Collect pubkeys from both channels AND live connected peers
      const channelPubkeys = db
        .prepare("SELECT DISTINCT peer_pubkey FROM lnd_channels")
        .all() as Array<{ peer_pubkey: string }>;

      let livePeerPubkeys: string[] = [];
      try {
        const { peers } = await getLndPeers();
        livePeerPubkeys = (peers ?? []).map((p: any) => p.public_key as string);
      } catch {}

      const allPubkeys = new Set([
        ...channelPubkeys.map((r) => r.peer_pubkey),
        ...livePeerPubkeys,
      ]);

      // Lowercased on both sides: a contact entered in uppercase is the same
      // peer as LND's lowercase key, and must not get an `auto` twin.
      const existing = new Set(
        (
          db.prepare("SELECT pubkey FROM contacts").all() as Array<{ pubkey: string }>
        ).map((r) => r.pubkey.toLowerCase())
      );

      let added = 0;
      let skipped = 0;
      let none_announced = 0;
      let not_in_graph = 0;
      let failed = 0;
      const now = Date.now();

      for (const peer_pubkey of allPubkeys) {
        if (existing.has(peer_pubkey.toLowerCase())) {
          skipped++;
          continue;
        }

        // The shared gossip lookup (lightning/nodeAlias.ts — binds its own
        // deadline). ⚠ PER PEER, sequentially — the route's exposure is
        // peers × the deadline.
        //
        // A contacts row is inserted ONLY for a real alias. No placeholder,
        // no LND 20-hex default, no row: the roster treats ANY contacts row
        // as a name, so a pubkey-derived one would silence D4's Unidentified
        // marker on a member nobody has identified (spec
        // 2026-09-24-public-alias-refresh §9, D7 §4). This route does not
        // write the treasury's peer_public_alias store — it runs on member
        // nodes too, and stays ungated.
        const result = await lookupNodeAlias(peer_pubkey);
        if (result.outcome !== "alias") {
          if (result.outcome === "none_announced") none_announced++;
          else if (result.outcome === "not_in_graph") not_in_graph++;
          else failed++;
          continue;
        }

        db.prepare(
          "INSERT INTO contacts (pubkey, name, notes, tags, source, created_at, updated_at) VALUES (?, ?, NULL, NULL, 'auto', ?, ?)"
        ).run(peer_pubkey.toLowerCase(), result.alias, now, now);
        added++;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, added, skipped, none_announced, not_in_graph, failed }));
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "failed_to_sync_peers" }));
    }
    return;
  }

  // POST /api/contacts
  if (req.method === "POST" && req.url === "/api/contacts") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try {
        const parsed = JSON.parse(body || "{}");
        const { pubkey, name, notes, tags } = parsed;

        if (!pubkey || typeof pubkey !== "string") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "pubkey is required" }));
          return;
        }
        if (!name || typeof name !== "string") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "name is required" }));
          return;
        }

        // Stored lowercase, so it matches LND's spelling of the key.
        const normalized = normalizeContactPubkey(pubkey);
        if (!normalized) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: CONTACT_PUBKEY_REFUSAL }));
          return;
        }

        // UNIQUE(pubkey) is binary, so it would accept a case variant of a
        // legacy row as a second contact. Refuse it here; the UNIQUE catch
        // below stays as the backstop.
        if (db.prepare("SELECT 1 FROM contacts WHERE lower(pubkey) = ?").get(normalized)) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Contact with this pubkey already exists" }));
          return;
        }

        const tagsStr = Array.isArray(tags) ? tags.join(",") : tags ?? null;
        const now = Date.now();

        try {
          db.prepare(
            "INSERT INTO contacts (pubkey, name, notes, tags, source, created_at, updated_at) VALUES (?, ?, ?, ?, 'manual', ?, ?)"
          ).run(normalized, name.trim(), notes ?? null, tagsStr, now, now);
        } catch (sqlErr: any) {
          if (sqlErr?.message?.includes("UNIQUE constraint failed")) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Contact with this pubkey already exists" }));
            return;
          }
          throw sqlErr;
        }

        const row = db
          .prepare("SELECT * FROM contacts WHERE pubkey = ?")
          .get(normalized) as any;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, contact: contactRow(row) }));
      } catch (err: any) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err?.message ?? "failed_to_create_contact" }));
      }
    });
    return;
  }

  // PATCH /api/contacts/:pubkey
  if (req.method === "PATCH" && req.url?.startsWith("/api/contacts/")) {
    const pubkey = contactParam(req.url);
    if (pubkey === null) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Contact not found" }));
      return;
    }
    if (!pubkey) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "pubkey is required" }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try {
        const parsed = JSON.parse(body || "{}");
        const sets: string[] = [];
        const params: any[] = [];

        if (parsed.name !== undefined) {
          sets.push("name = ?");
          params.push(parsed.name);
        }
        if (parsed.notes !== undefined) {
          sets.push("notes = ?");
          params.push(parsed.notes);
        }
        if (parsed.tags !== undefined) {
          const tagsStr = Array.isArray(parsed.tags) ? parsed.tags.join(",") : parsed.tags;
          sets.push("tags = ?");
          params.push(tagsStr);
        }

        if (sets.length === 0) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "No fields to update" }));
          return;
        }

        const target = contactForParam(pubkey);
        if (!target) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Contact not found" }));
          return;
        }

        sets.push("updated_at = ?");
        params.push(Date.now());
        params.push(target.id);

        // One row, by id: a case twin is never touched.
        db.prepare(`UPDATE contacts SET ${sets.join(", ")} WHERE id = ?`).run(...params);

        const row = db.prepare("SELECT * FROM contacts WHERE id = ?").get(target.id) as any;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, contact: contactRow(row) }));
      } catch (err: any) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err?.message ?? "failed_to_update_contact" }));
      }
    });
    return;
  }

  // DELETE /api/contacts/:pubkey
  if (req.method === "DELETE" && req.url?.startsWith("/api/contacts/")) {
    const pubkey = contactParam(req.url);
    if (pubkey === null) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Contact not found" }));
      return;
    }
    if (!pubkey) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "pubkey is required" }));
      return;
    }
    try {
      // One row, by id: a case twin is never touched.
      const target = contactForParam(pubkey);
      const result = target
        ? db.prepare("DELETE FROM contacts WHERE id = ?").run(target.id)
        : { changes: 0 };
      if (result.changes === 0) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Contact not found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message ?? "failed_to_delete_contact" }));
    }
    return;
  }

  // ═══════════════════════════════════════════════════════════════════════
  // SWAP ENDPOINTS
  // ═══════════════════════════════════════════════════════════════════════

  // Member swap endpoints
  if (req.method === "POST" && req.url === "/api/swaps/loop-out/quote") {
    try { await handleMemberLoopOutQuote(req, res); } catch (e: any) {
      res.writeHead(e.message?.includes("privileges") || e.message?.includes("authorized") ? 403 : 500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (req.method === "POST" && req.url === "/api/swaps/loop-out") {
    try { await handleMemberLoopOut(req, res); } catch (e: any) {
      res.writeHead(e.message?.includes("privileges") || e.message?.includes("authorized") ? 403 : 500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ─── Member Loop In (refill) ──────────────────────────────────────────
  if (req.method === "POST" && req.url === "/api/swaps/loop-in/quote") {
    try { await handleMemberLoopInQuote(req, res); } catch (e: any) {
      res.writeHead(e.message?.includes("privileges") ? 403 : 500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (req.method === "POST" && req.url === "/api/swaps/loop-in") {
    try { await handleMemberLoopIn(req, res); } catch (e: any) {
      res.writeHead(e.message?.includes("privileges") ? 403 : 500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // Before the generic /api/swaps/:id read below (drive-mode P1 item 6).
  if (req.method === "GET" && req.url === "/api/swaps/limits") {
    try { await handleSwapLimits(req, res); } catch (e: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // Drive-mode P3: Withdraw's / Top Up's option cards. Read-only (raw loopd
  // quotes, no swap_requests row). Before the generic /api/swaps/:id below.
  if (req.method === "GET" && req.url?.startsWith("/api/swaps/options?")) {
    try { await handleSwapOptions(req, res); } catch (e: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (req.method === "GET" && (req.url === "/api/swaps/history" || req.url?.startsWith("/api/swaps/history?"))) {
    try { await handleSwapHistory(req, res); } catch (e: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (req.method === "GET" && req.url?.startsWith("/api/swaps/") && !req.url.includes("/admin/")) {
    const swapId = req.url.split("/api/swaps/")[1]?.split("?")[0];
    if (swapId && swapId !== "history") {
      try { await handleGetSwap(req, res, swapId); } catch (e: any) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }
  }

  // Admin swap endpoints
  if (req.method === "POST" && req.url === "/api/admin/swaps/loop-out/quote") {
    try { await handleAdminLoopOutQuote(req, res); } catch (e: any) {
      res.writeHead(e.message?.includes("privileges") ? 403 : 500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (req.method === "POST" && req.url === "/api/admin/swaps/loop-out") {
    try { await handleAdminLoopOut(req, res); } catch (e: any) {
      res.writeHead(e.message?.includes("privileges") ? 403 : 500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // Treasury-initiated Loop In — removed from active architecture (v1.7.1).
  // Treasury maintains its own inbound via Loop OUT on external channels (e.g. ACINQ),
  // not Loop In. Member-side Loop In (a merchant refilling their own channel via their
  // own local loopd) is a DIFFERENT flow, handled separately under /api/swaps/loop-in.
  if (req.method === "POST" && (req.url === "/api/admin/swaps/loop-in/quote" || req.url === "/api/admin/swaps/loop-in")) {
    res.writeHead(410, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      error: "treasury_loop_in_deprecated",
      message: "Treasury-initiated Loop In is not part of the active architecture. Treasury uses Loop Out on external channels for inbound capacity. For merchant refill, use member-side Loop In via /api/swaps/loop-in.",
    }));
    return;
  }

  if (req.method === "GET" && (req.url === "/api/admin/swaps" || req.url?.startsWith("/api/admin/swaps?"))) {
    try { await handleAdminSwapList(req, res); } catch (e: any) {
      res.writeHead(e.message?.includes("privileges") ? 403 : 500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (req.method === "GET" && req.url?.startsWith("/api/admin/swaps/")) {
    const swapId = req.url.split("/api/admin/swaps/")[1]?.split("?")[0];
    if (swapId) {
      try { await handleAdminGetSwap(req, res, swapId); } catch (e: any) {
        res.writeHead(e.message?.includes("privileges") ? 403 : 500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }
  }

  if (req.method === "POST" && req.url === "/api/autobuy/enable") {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      const cfg = db.prepare(`SELECT * FROM autobuy_config WHERE id = 1`).get() as any;
      if (!cfg) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "config_missing" }));
        return;
      }
      // The ACTIVE provider's credentials (kraken-autobuy P4b). A Kraken key is
      // usable only once the node's address was matched to a saved Kraken
      // address_id (P4d); until then the sweep would have nowhere to go.
      const provider = activeProvider(db);
      const creds = provider === "kraken"
        ? db.prepare(`SELECT withdraw_address_id FROM kraken_credentials WHERE id = 1`).get() as { withdraw_address_id: string | null } | undefined
        : db.prepare(`SELECT id FROM coinbase_credentials WHERE id = 1`).get();
      if (!creds) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "no_credentials" }));
        return;
      }
      if (provider === "kraken" && !(creds as { withdraw_address_id: string | null }).withdraw_address_id) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "address_not_whitelisted" }));
        return;
      }
      if (!cfg.withdraw_address_whitelisted_at) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "address_not_whitelisted" }));
        return;
      }
      db.prepare(
        `UPDATE autobuy_config SET enabled = 1, paused_reason = NULL, consecutive_failures = 0 WHERE id = 1`,
      ).run();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, enabled: true }));
    } catch (err: any) {
      console.error("[autobuy-enable]", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error" }));
    }
    return;
  }

  // The provider switch (kraken-autobuy P4b; D2, rulings D-P4-2/-4/-7).
  //
  // DRAIN GUARD: refused while any run or sweep is in flight on the current
  // provider, so one sweep never mixes exchanges (ruling S1) and every in-flight
  // row is finished by the adapter that started it. In flight = a run that is
  // buy_placed, buy_filled, awaiting_withdraw_hold, sweep_assigned or
  // withdraw_placed, or a sweep that is placed or awaiting_approval (D-P4-4).
  //
  // A switch PAUSES Auto-Buy and clears withdraw_address_whitelisted_at: the
  // address stays, but its approval on the old exchange says nothing about the
  // new one. Re-enabling runs /enable's checks against the new provider.
  //
  // A switch TO KRAKEN also deletes coinbase_credentials, in the same
  // transaction (ruling RB1, rollback safety); a switch to Coinbase keeps the
  // Kraken key.
  if (req.method === "POST" && req.url === "/api/autobuy/provider") {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try {
        const parsed = JSON.parse(body || "{}");
        const provider = parsed?.provider;
        if (provider !== "coinbase" && provider !== "kraken") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_provider" }));
          return;
        }
        if (provider === activeProvider(db)) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, provider, changed: false }));
          return;
        }
        const inFlight = db.prepare(
          `SELECT
             (SELECT COUNT(*) FROM autobuy_runs WHERE status IN
                ('buy_placed','buy_filled','awaiting_withdraw_hold','sweep_assigned','withdraw_placed')) AS runs,
             (SELECT COUNT(*) FROM autobuy_sweeps WHERE status IN ('placed','awaiting_approval')) AS sweeps`,
        ).get() as { runs: number; sweeps: number };
        if (inFlight.runs > 0 || inFlight.sweeps > 0) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "provider_switch_in_flight", in_flight_runs: inFlight.runs, in_flight_sweeps: inFlight.sweeps }));
          return;
        }
        db.transaction(() => {
          db.prepare(
            `UPDATE autobuy_config
                SET provider = ?, enabled = 0, paused_reason = 'provider_changed', withdraw_address_whitelisted_at = NULL
              WHERE id = 1`,
          ).run(provider);
          // RB1: a switch to Kraken removes the Coinbase key, so an older image
          // (which knows only Coinbase and ignores `provider`) finds no key and
          // places nothing on Coinbase after a rollback. A switch back to
          // Coinbase keeps the Kraken key.
          if (provider === "kraken") db.prepare(`DELETE FROM coinbase_credentials WHERE id = 1`).run();
        }).immediate();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, provider, changed: true }));
      } catch (err: any) {
        console.error("[autobuy-provider]", err);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal_error" }));
      }
    });
    return;
  }

  if (req.method === "POST" && req.url === "/api/autobuy/pause") {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      db.prepare(
        `UPDATE autobuy_config SET enabled = 0, paused_reason = 'user_paused' WHERE id = 1`,
      ).run();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, enabled: false }));
    } catch (err: any) {
      console.error("[autobuy-pause]", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error" }));
    }
    return;
  }

  if (req.method === "POST" && req.url === "/api/autobuy/execute-now") {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    // Force next_run_at to now so the next-tick check passes; then run a tick
    // immediately. Still respects caps + credential gates. The scheduler's
    // in-process re-entrancy guard (runTick's tickInFlight flag) prevents
    // overlap with the 15-min interval tick.
    try {
      db.prepare(`UPDATE autobuy_config SET next_run_at = ? WHERE id = 1`).run(Math.floor(Date.now() / 1000));
      await runTick(db);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (err: any) {
      console.error("[autobuy-execute-now]", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error" }));
    }
    return;
  }

  // The member-elected catch-up for passed-over intervals.
  //
  // Unlike execute-now above, this carries CONSEQUENTIAL CALLER-SUPPLIED
  // PARAMETERS (the count and amount the member saw and confirmed), so it is a
  // CONFIRMED_ROUTES entry rather than an EXEMPT_MUTATIONS one — see
  // action-confirmation.ts and its AST coverage test.
  //
  // Two distinct 409s reach this path and they are NOT the same refusal:
  //   · confirmation_mismatch — from the gate, before dispatch: the body does
  //     not match the confirmation header.
  //   · catch_up_amount_changed — from here: the header matched the body, but
  //     the SERVER re-derived a different number than the member was shown.
  // Spec: …-autobuy-scheduler-catchup-clamp-spec.md §4 A3/A4/A5.
  if (req.method === "POST" && req.url === "/api/autobuy/catch-up") {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const parsed = JSON.parse(body || "{}");
        const expectedIntervals = Number(parsed.expected_intervals);
        const expectedUsd = Number(parsed.expected_usd);
        if (!Number.isInteger(expectedIntervals) || expectedIntervals < 1 || !Number.isFinite(expectedUsd) || expectedUsd <= 0) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_expected_values" }));
          return;
        }
        const result = await runCatchUp(db, { intervals: expectedIntervals, usd: expectedUsd });
        if (result.ok) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        }
        // amount_changed is the replay-ish case and gets 409; every other
        // refusal is a precondition the member can act on, so 409 would
        // misdescribe it. 503 for a dependency that is simply not answering.
        // powerlaw-dca R22: not_entitled 403, price_unavailable 503.
        const status =
          result.code === "amount_changed" ? 409
          : result.code === "not_entitled" ? 403
          : result.code === "price_unavailable" || result.code === "account_check_failed" ? 503
          : result.code === "order_failed" || result.code === "order_outcome_unknown" ? 502
          : 400;
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: result.code === "amount_changed" ? "catch_up_amount_changed" : result.code,
          reason: result.reason,
          // Structured member-facing figures. Each is present only on the
          // refusal it belongs to, and an absent one is meaningful — see the
          // contracts on CatchUpResult in autoBuy/scheduler.ts. `reason` stays
          // for logs; the UI reads these and never parses that string.
          ...(result.actual ? { actual: result.actual } : {}),
          ...(result.cap ? { cap: result.cap } : {}),
          ...(result.funds ? { funds: result.funds } : {}),
          ...(result.price ? { price: result.price } : {}),
        }));
      } catch (err: any) {
        console.error("[autobuy-catch-up]", err);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal_error" }));
      }
    });
    return;
  }

  if (req.method === "POST" && req.url === "/api/autobuy/credentials") {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const parsed = JSON.parse(body || "{}");
        let keyName: string | undefined;
        let privateKeyPem: string | undefined;
        if (typeof parsed?.json_blob === "string") {
          try {
            const inner = JSON.parse(parsed.json_blob);
            keyName = inner?.name;
            privateKeyPem = inner?.privateKey;
          } catch {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_json_blob" }));
            return;
          }
        } else {
          keyName = parsed?.key_name;
          privateKeyPem = parsed?.private_key;
        }
        if (!keyName || !privateKeyPem) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "key_name_and_private_key_required" }));
          return;
        }
        if (!privateKeyPem.includes("-----BEGIN ") || !privateKeyPem.includes("PRIVATE KEY-----")) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_private_key_format" }));
          return;
        }
        const verifyResult = await listAccounts({ keyName, privateKeyPem });
        if (!verifyResult.ok) {
          console.error(
            `[autobuy-credentials-post] verification failed: coinbase HTTP ${verifyResult.status} — ${verifyResult.error}`,
          );
          const status = verifyResult.status === 401 || verifyResult.status === 403 ? 401 : 502;
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "verification_failed", detail: verifyResult.error }));
          return;
        }
        const { ciphertext, nonce } = encrypt(privateKeyPem);
        const now = Math.floor(Date.now() / 1000);
        db.prepare(
          `INSERT INTO coinbase_credentials (id, key_name, encrypted_private_key, nonce, connected_at, last_verified_at)
           VALUES (1, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             key_name = excluded.key_name,
             encrypted_private_key = excluded.encrypted_private_key,
             nonce = excluded.nonce,
             connected_at = excluded.connected_at,
             last_verified_at = excluded.last_verified_at`,
        ).run(keyName, ciphertext, nonce, now, now);
        db.prepare(
          `UPDATE autobuy_config SET paused_reason = CASE
             WHEN paused_reason IN ('no_credentials','credentials_invalid','credentials_corrupted') THEN NULL
             ELSE paused_reason END
           WHERE id = 1`,
        ).run();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, key_name: keyName, connected_at: now }));
      } catch (err: any) {
        console.error("[autobuy-credentials-post]", err);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal_error" }));
      }
    });
    return;
  }

  if (req.method === "DELETE" && req.url === "/api/autobuy/credentials") {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      db.prepare(`DELETE FROM coinbase_credentials WHERE id = 1`).run();
      db.prepare(
        `UPDATE autobuy_config SET enabled = 0, paused_reason = 'no_credentials' WHERE id = 1`,
      ).run();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (err: any) {
      console.error("[autobuy-credentials-delete]", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error" }));
    }
    return;
  }

  if (req.method === "POST" && req.url === "/api/autobuy/credentials/verify") {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      const row = db.prepare(
        `SELECT key_name, encrypted_private_key, nonce FROM coinbase_credentials WHERE id = 1`,
      ).get() as { key_name: string; encrypted_private_key: Buffer; nonce: Buffer } | undefined;
      if (!row) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "no_credentials" }));
        return;
      }
      let privateKeyPem: string;
      try {
        privateKeyPem = decrypt({ ciphertext: row.encrypted_private_key, nonce: row.nonce });
      } catch {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "credentials_corrupted" }));
        return;
      }
      const result = await listAccounts({ keyName: row.key_name, privateKeyPem });
      if (!result.ok) {
        console.error(
          `[autobuy-credentials-verify] verification failed: coinbase HTTP ${result.status} — ${result.error}`,
        );
        const status = result.status === 401 || result.status === 403 ? 401 : 502;
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, status: result.status, error: result.error }));
        return;
      }
      const now = Math.floor(Date.now() / 1000);
      db.prepare(`UPDATE coinbase_credentials SET last_verified_at = ? WHERE id = 1`).run(now);
      const accounts = (result.data?.accounts ?? []).map((a) => ({
        currency: a.currency,
        available: Number(a.available_balance.value),
      }));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, last_verified_at: now, accounts }));
    } catch (err: any) {
      console.error("[autobuy-credentials-verify]", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error" }));
    }
    return;
  }

  // ── Kraken credentials (kraken-autobuy P4d; rulings K1, D-P4-6/-11/-12/-13) ──
  // Separate from Coinbase's routes, which are unchanged. A key is stored only
  // after it is read live and its permissions are EXACTLY the five K1 allows;
  // then the node's withdraw_address is looked up among the account's saved
  // addresses. No match still stores the key (the farm adds the address in
  // Kraken's UI and presses Verify); /enable refuses until it matches.
  // Confirmation: exempt as credential storage / removal / check, the same
  // position as Coinbase's, and inside the same open residual
  // (utils/action-confirmation.ts).

  if (req.method === "POST" && req.url === "/api/autobuy/kraken/credentials") {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const parsed = JSON.parse(body || "{}");
        const apiKey = typeof parsed?.api_key === "string" ? parsed.api_key.trim() : "";
        const secret = typeof parsed?.api_secret === "string" ? parsed.api_secret.trim() : "";
        if (!apiKey || !secret) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "api_key_and_api_secret_required" }));
          return;
        }
        if (apiKey.length > 128 || !/^[A-Za-z0-9+/]+={0,2}$/.test(secret) || Buffer.from(secret, "base64").length < 32) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_kraken_key_format" }));
          return;
        }
        const auth: KrakenAuth = { apiKey, secret, nonce: krakenNonceSource(db) };

        const key = await verifyKrakenKey(auth);
        if (!key.ok && "failure" in key) {
          console.error(`[autobuy-kraken-credentials-post] verification failed: ${krakenFailureDetail(key.failure)}`);
          res.writeHead(krakenSetupFailureStatus(key.failure), { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "verification_failed", detail: krakenFailureDetail(key.failure) }));
          return;
        }
        if (!key.ok) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify(key.refused));
          return;
        }

        const cfg = db.prepare(`SELECT withdraw_address FROM autobuy_config WHERE id = 1`).get() as { withdraw_address: string } | undefined;
        const address = await resolveKrakenWithdrawAddress(auth, cfg?.withdraw_address ?? "");
        if (!address.ok) {
          res.writeHead(krakenSetupFailureStatus(address.failure), { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "address_lookup_failed", detail: krakenFailureDetail(address.failure) }));
          return;
        }
        if (address.resolution.status === "ambiguous") {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "ambiguous_withdraw_method", method_ids: address.resolution.methodIds }));
          return;
        }

        const { ciphertext, nonce } = encrypt(secret, "kraken-autobuy");
        const now = Math.floor(Date.now() / 1000);
        db.prepare(
          `INSERT INTO kraken_credentials (id, api_key, encrypted_secret, nonce, connected_at, last_verified_at)
           VALUES (1, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             api_key = excluded.api_key,
             encrypted_secret = excluded.encrypted_secret,
             nonce = excluded.nonce,
             connected_at = excluded.connected_at,
             last_verified_at = excluded.last_verified_at`,
        ).run(apiKey, ciphertext, nonce, now, now);
        applyKrakenAddress(address.resolution);
        if (activeProvider(db) === "kraken") {
          db.prepare(
            `UPDATE autobuy_config SET paused_reason = CASE
               WHEN paused_reason IN ('no_credentials','credentials_invalid','credentials_corrupted') THEN NULL
               ELSE paused_reason END
             WHERE id = 1`,
          ).run();
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          connected_at: now,
          address_status: address.resolution.status,
          minimum_warning: await krakenMinimumWarning(),
        }));
      } catch (err: any) {
        console.error("[autobuy-kraken-credentials-post]", err);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal_error" }));
      }
    });
    return;
  }

  if (req.method === "DELETE" && req.url === "/api/autobuy/kraken/credentials") {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      db.prepare(`DELETE FROM kraken_credentials WHERE id = 1`).run();
      if (activeProvider(db) === "kraken") {
        db.prepare(`UPDATE autobuy_config SET enabled = 0, paused_reason = 'no_credentials' WHERE id = 1`).run();
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (err: any) {
      console.error("[autobuy-kraken-credentials-delete]", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error" }));
    }
    return;
  }

  if (req.method === "POST" && req.url === "/api/autobuy/kraken/credentials/verify") {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      const row = db.prepare(
        `SELECT api_key, encrypted_secret, nonce FROM kraken_credentials WHERE id = 1`,
      ).get() as { api_key: string; encrypted_secret: Buffer; nonce: Buffer } | undefined;
      if (!row) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "no_credentials" }));
        return;
      }
      let secret: string;
      try {
        secret = decrypt({ ciphertext: row.encrypted_secret, nonce: row.nonce }, "kraken-autobuy");
      } catch {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "credentials_corrupted" }));
        return;
      }
      const auth: KrakenAuth = { apiKey: row.api_key, secret, nonce: krakenNonceSource(db) };

      const key = await verifyKrakenKey(auth);
      if (!key.ok && "failure" in key) {
        res.writeHead(krakenSetupFailureStatus(key.failure), { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "verification_failed", detail: krakenFailureDetail(key.failure) }));
        return;
      }
      if (!key.ok) {
        // The key on file no longer passes K1 (its permissions changed on Kraken).
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify(key.refused)); // { ok: false, error, extra | missing }
        return;
      }
      const cfg = db.prepare(`SELECT withdraw_address FROM autobuy_config WHERE id = 1`).get() as { withdraw_address: string } | undefined;
      const address = await resolveKrakenWithdrawAddress(auth, cfg?.withdraw_address ?? "");
      if (!address.ok) {
        res.writeHead(krakenSetupFailureStatus(address.failure), { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "address_lookup_failed", detail: krakenFailureDetail(address.failure) }));
        return;
      }
      if (address.resolution.status === "ambiguous") {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "ambiguous_withdraw_method", method_ids: address.resolution.methodIds }));
        return;
      }
      applyKrakenAddress(address.resolution);
      const now = Math.floor(Date.now() / 1000);
      db.prepare(`UPDATE kraken_credentials SET last_verified_at = ? WHERE id = 1`).run(now);

      const balances = await krakenGetBalances(auth);
      const available = (k: string) => (balances.ok ? balances.balances[k]?.available ?? 0 : null);
      // P5: this read refreshes the balance snapshot too (ruling S3: "refreshed
      // wherever a balance is already read"), with the adapter's basis.
      if (balances.ok) {
        writeKrakenSnapshot(db, {
          usd: available(KRAKEN_BALANCE_KEYS.usd) ?? 0,
          usdc: available(KRAKEN_BALANCE_KEYS.usdc) ?? 0,
          btc: available(KRAKEN_BALANCE_KEYS.btc) ?? 0,
        }, now);
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        last_verified_at: now,
        address_status: address.resolution.status,
        balances: balances.ok
          ? { usd: available(KRAKEN_BALANCE_KEYS.usd), usdc: available(KRAKEN_BALANCE_KEYS.usdc), btc: available(KRAKEN_BALANCE_KEYS.btc) }
          : null,
        minimum_warning: await krakenMinimumWarning(),
      }));
    } catch (err: any) {
      console.error("[autobuy-kraken-credentials-verify]", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error" }));
    }
    return;
  }

  if (req.method === "GET" && req.url === "/api/autobuy/status") {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      const cfg = db.prepare(`SELECT * FROM autobuy_config WHERE id = 1`).get() as any;
      const creds = db.prepare(
        `SELECT key_name, connected_at, last_verified_at FROM coinbase_credentials WHERE id = 1`,
      ).get() as { key_name: string; connected_at: number; last_verified_at: number | null } | undefined;
      // kraken-autobuy P4e: the Kraken key's state for the web (never the key or secret).
      const krakenCreds = db.prepare(
        `SELECT connected_at, last_verified_at, withdraw_address_id FROM kraken_credentials WHERE id = 1`,
      ).get() as { connected_at: number; last_verified_at: number | null; withdraw_address_id: string | null } | undefined;
      // Generate withdraw_address on first call if absent (per spec §7 edge case)
      if (cfg && !cfg.withdraw_address) {
        try {
          const addr = await ensureWithdrawAddress(db);
          cfg.withdraw_address = addr;
        } catch (err) {
          console.warn("[autobuy-status] ensureWithdrawAddress failed:", err);
        }
      }
      // Each run carries its provider and hold end (kraken-autobuy ruling S2):
      // the hold depends on the provider, so the web never computes it.
      const next = (db.prepare(
        `SELECT id, scheduled_for, ${RUN_DECISION_SELECT}, intended_buy_usd, status, filled_at, provider
         FROM autobuy_runs WHERE status IN ('scheduled','buy_placed','awaiting_withdraw_hold','sweep_assigned','withdraw_placed')
         ORDER BY scheduled_for ASC LIMIT 10`,
      ).all() as Array<{ provider: string; filled_at: number | null }>).map(withHoldEnd);
      const recent = (db.prepare(
        `SELECT id, scheduled_for, ${RUN_DECISION_SELECT}, intended_buy_usd, filled_btc, filled_usd,
                status, filled_at, withdraw_txid, error_code, error_message, currencies_checked, currency_used, provider
         FROM autobuy_runs ORDER BY id DESC LIMIT 20`,
      ).all() as Array<{ provider: string; filled_at: number | null }>).map(withHoldEnd);
      // Unclaimed passed-over intervals, and what buying them would cost.
      // NULL when there are none — the UI renders nothing at all in that case
      // (spec §4 A1: no empty state, no "0 missed"). A valuation failure
      // degrades this to counts and dates rather than removing it.
      //
      // ⚠ A THROW IS NOT "NOTHING MISSED". This catch used to set `missed =
      // null`, which is the same value the route sends when there genuinely
      // are no unclaimed intervals — so a status-side failure made the block
      // silently vanish and every downstream surface read it as "all caught
      // up". The two are now distinguishable on the wire: `missed_error`
      // carries the fault and `missed` stays null.
      //
      // The web UI CONSUMES this (it did not when the field first landed): the
      // Missed-buys block mounts on `missed || missed_error` and renders a
      // one-sentence body in this state instead of vanishing. Any other client
      // that ignores the field still degrades exactly as it did before.
      let missed = null;
      let missedError: string | null = null;
      try {
        missed = await computeMissedSummary(db);
      } catch (err) {
        missedError = err instanceof Error ? err.message.slice(0, 200) : "unknown_error";
        console.warn("[autobuy-status] computeMissedSummary failed:", err);
      }
      // kraken-autobuy P5 (S3, G11, D-P5-5): the persisted balance snapshot and
      // "buys left", from the DATABASE and the cached spot price only. This poll
      // must never call the exchange (a call-counting test pins zero). Both come
      // from fundsCoverage, the function the low-funds warning uses.
      let balanceSnapshot: (ReturnType<typeof readKrakenSnapshot> & { stale: boolean }) | null = null;
      let funds: ReturnType<typeof fundsCoverage> = null;
      if (cfg && activePolicy(db).snapshotBalances) {
        const snap = readKrakenSnapshot(db);
        const nowS = Math.floor(Date.now() / 1000);
        if (snap) {
          balanceSnapshot = { ...snap, stale: isSnapshotStale(snap, nowS) };
          const d = currentDecision();
          if (d) funds = fundsCoverage(snap, cfg.base_unit_usd, d.multiplier, nowS);
        }
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        config: cfg ? {
          enabled: cfg.enabled === 1,
          base_unit_usd: cfg.base_unit_usd,
          frequency: cfg.frequency,
          currency_preference: cfg.currency_preference,
          withdraw_address: cfg.withdraw_address,
          withdraw_address_whitelisted_at: cfg.withdraw_address_whitelisted_at,
          sweep_day_of_week: cfg.sweep_day_of_week,
          consecutive_failures: cfg.consecutive_failures,
          paused_reason: cfg.paused_reason,
          last_run_at: cfg.last_run_at,
          next_run_at: cfg.next_run_at,
          provider: activeProvider(db),
          // The active exchange's post-fill withdrawal hold (P6, D-P6-2): the
          // web words "72-hour" or "7-day" from it and never mirrors a constant.
          hold_seconds: holdSecondsFor(activeProvider(db)),
          // powerlaw-dca R4/R21: would 3× the base exceed a cap at this pace?
          cap_warning: caps.capWarning(cfg.base_unit_usd, cfg.frequency, LARGEST_MULTIPLIER),
        } : null,
        // powerlaw-dca R16: the entitlement gate's state, so a lapsed member
        // sees why Auto-Buy has stopped buying. Read locally, no network call.
        entitlement: entitlementOf(db, Date.now()),
        credentials: creds ? {
          key_name: creds.key_name,
          connected_at: creds.connected_at,
          last_verified_at: creds.last_verified_at,
        } : null,
        kraken_credentials: krakenCreds ? {
          connected_at: krakenCreds.connected_at,
          last_verified_at: krakenCreds.last_verified_at,
          address_matched: krakenCreds.withdraw_address_id !== null,
        } : null,
        balance_snapshot: balanceSnapshot,
        funds,
        in_flight: next,
        recent,
        missed,
        missed_error: missedError,
      }));
    } catch (err: any) {
      console.error("[autobuy-status]", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error" }));
    }
    return;
  }

  // powerlaw-dca S4: the one read route for the model. The web reads A, B and
  // the tiers from here for the Auto-Buy page and the Charts trend, and holds
  // no copy. Any role (the constants ship in every release); reads the spot
  // cache and the config only — never the Worker, never an exchange.
  if (req.method === "GET" && req.url === "/api/autobuy/model") {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      const nowMs = Date.now();
      const fv = fairValueUsd(nowMs);
      const rate = getBtcUsd(nowMs);
      const spot = usableSpotUsd(rate);
      const ratio = spot === null ? null : spot / fv;
      const tier = ratio === null ? null : tierForRatio(ratio);
      const cfg = db.prepare(`SELECT base_unit_usd FROM autobuy_config WHERE id = 1`).get() as { base_unit_usd: number } | undefined;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        model: {
          a: POWER_LAW_A,
          b: POWER_LAW_B,
          genesis_date: GENESIS_DATE,
          days_per_year: DAYS_PER_YEAR,
          spot_max_age_minutes: SPOT_MAX_AGE_MS / 60_000,
        },
        tiers: TIERS.map((t) => ({ from: t.from, below: t.below, multiplier: t.multiplier })),
        today: {
          date_utc: new Date(nowMs).toISOString().slice(0, 10),
          fair_value_usd: fv,
          // Today's dollar threshold for each tier boundary (spec §7).
          thresholds: TIERS.filter((t) => t.from > 0).map((t) => ({ ratio: t.from, price_usd: t.from * fv })),
          spot: { usd: rate.usd, fetched_at: rate.fetched_at, age_ms: rate.age_ms, usable: spot !== null },
          ratio,
          multiplier: tier,
          next_buy_usd: tier === null || !cfg ? null : intendedBuyUsd(cfg.base_unit_usd, tier),
        },
      }));
    } catch (err: any) {
      console.error("[autobuy-model]", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error" }));
    }
    return;
  }

  if (req.method === "GET" && req.url?.startsWith("/api/autobuy/history")) {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      const url = new URL(req.url, "http://localhost");
      const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get("limit") ?? "50", 10)));
      const offset = Math.max(0, parseInt(url.searchParams.get("offset") ?? "0", 10));
      const statusFilter = url.searchParams.get("status");
      const params: Array<string | number> = [];
      let where = "";
      if (statusFilter) {
        where = "WHERE status = ?";
        params.push(statusFilter);
      }
      params.push(limit, offset);
      const rows = (db.prepare(
        `SELECT id, scheduled_for, ${RUN_DECISION_SELECT}, base_unit_usd, intended_buy_usd,
                status, coinbase_order_id, filled_btc, filled_usd, filled_at,
                withdraw_txid, error_code, error_message, currencies_checked, currency_used,
                created_at, updated_at, provider
         FROM autobuy_runs ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
      ).all(...params) as Array<{ provider: string; filled_at: number | null }>).map(withHoldEnd);
      const total = db.prepare(
        `SELECT COUNT(*) AS c FROM autobuy_runs ${where}`,
      ).get(...(statusFilter ? [statusFilter] : [])) as { c: number };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ rows, total: total.c, limit, offset }));
    } catch (err: any) {
      console.error("[autobuy-history]", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error" }));
    }
    return;
  }

  // ── Auto-Buy failure alerts (Phase 2) ──────────────────────────────────
  // Gated assertNonEmpty (matches /api/autobuy/status), not assertTreasury —
  // the Auto-Buy page and its alerts are available to treasury and members
  // alike. More-specific routes (history, badge-count, dismiss) are matched
  // before the bare /api/autobuy/alerts list.

  if (req.method === "GET" && req.url?.startsWith("/api/autobuy/alerts/history")) {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ alerts: getAlertHistory(db) }));
    } catch (err: any) {
      console.error("[autobuy-alerts-history]", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error" }));
    }
    return;
  }

  if (req.method === "GET" && req.url?.startsWith("/api/autobuy/alerts/badge-count")) {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(getBadgeCount(db)));
    } catch (err: any) {
      console.error("[autobuy-alerts-badge]", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error" }));
    }
    return;
  }

  if (
    req.method === "POST" &&
    req.url?.startsWith("/api/autobuy/alerts/") &&
    req.url?.endsWith("/dismiss")
  ) {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      const idStr = req.url.slice("/api/autobuy/alerts/".length, -"/dismiss".length);
      const id = Number(idStr);
      if (!Number.isInteger(id) || id <= 0) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_alert_id" }));
        return;
      }
      // Idempotent: dismissing an already-dismissed/resolved alert returns the
      // current row unchanged (spec §5). A missing id is a 404.
      const updated = dismissAlert(db, id);
      if (!updated) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "alert_not_found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, alert: updated }));
    } catch (err: any) {
      console.error("[autobuy-alerts-dismiss]", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error" }));
    }
    return;
  }

  if (
    req.method === "GET" &&
    (req.url === "/api/autobuy/alerts" || req.url?.startsWith("/api/autobuy/alerts?"))
  ) {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ alerts: getActiveAlerts(db) }));
    } catch (err: any) {
      console.error("[autobuy-alerts]", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error" }));
    }
    return;
  }

  if (req.method === "PATCH" && req.url === "/api/autobuy/config") {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const parsed = JSON.parse(body || "{}");
        const updates: string[] = [];
        const params: Array<string | number> = [];

        // powerlaw-dca R13: the tiers are fixed (Q4). Any attempt to set
        // multipliers is refused before any field is validated or written.
        if (parsed && typeof parsed === "object" && ["zone_multipliers", "multipliers", "tiers"].some((k) => k in parsed)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "multipliers_fixed" }));
          return;
        }

        if (parsed.base_unit_usd !== undefined) {
          const n = Number(parsed.base_unit_usd);
          if (!Number.isFinite(n) || n <= 0) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_base_unit_usd" }));
            return;
          }
          const cap = caps.checkBaseUnitCap(n);
          if (!cap.ok) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "base_unit_exceeds_cap", detail: cap.reason }));
            return;
          }
          updates.push("base_unit_usd = ?");
          params.push(n);
        }
        if (parsed.frequency !== undefined) {
          if (!["daily", "weekly", "biweekly", "monthly"].includes(parsed.frequency)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_frequency" }));
            return;
          }
          updates.push("frequency = ?");
          params.push(parsed.frequency);
        }
        if (parsed.currency_preference !== undefined) {
          // Defense in depth alongside the DB CHECK constraint (migration 049).
          if (!["usd_only", "usdc_only", "usd_preferred", "usdc_preferred"].includes(parsed.currency_preference)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_currency_preference" }));
            return;
          }
          updates.push("currency_preference = ?");
          params.push(parsed.currency_preference);
        }
        if (parsed.sweep_day_of_week !== undefined) {
          const d = Number(parsed.sweep_day_of_week);
          if (!Number.isInteger(d) || d < 0 || d > 6) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_sweep_day_of_week" }));
            return;
          }
          updates.push("sweep_day_of_week = ?");
          params.push(d);
        }
        if (parsed.whitelist_confirmed === true) {
          updates.push("withdraw_address_whitelisted_at = ?");
          params.push(Math.floor(Date.now() / 1000));
        }

        if (updates.length === 0) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "no_fields_to_update" }));
          return;
        }

        params.push(1);
        db.prepare(`UPDATE autobuy_config SET ${updates.join(", ")} WHERE id = ?`).run(...params);
        const cfg = db.prepare(`SELECT * FROM autobuy_config WHERE id = 1`).get() as Record<string, unknown> & {
          base_unit_usd: number; frequency: string;
        };
        // kraken-autobuy P4d (D-P4-13): with Kraken active, the response also
        // says whether these settings can produce a buy below Kraken's minimum.
        const minimumWarning = activeProvider(db) === "kraken" ? await krakenMinimumWarning() : undefined;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          config: serveConfigRow(cfg),
          // powerlaw-dca R4/R21: advisory; null when no cap would be exceeded.
          cap_warning: caps.capWarning(cfg.base_unit_usd, cfg.frequency, LARGEST_MULTIPLIER),
          ...(minimumWarning !== undefined ? { minimum_warning: minimumWarning } : {}),
        }));
      } catch (err: any) {
        console.error("[autobuy-config-patch]", err);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal_error" }));
      }
    });
    return;
  }

  if (req.method === "GET" && req.url === "/api/valuation/current") {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      const result = await getCurrent();
      if (!result.ok) {
        const mapped = mapValuationErrorToHttp(result.error);
        res.writeHead(mapped.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(mapped.body));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result.value));
    } catch (err: any) {
      console.error("[valuation-current]", err);
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "valuation_unavailable" }));
    }
    return;
  }

  if (req.method === "GET" && req.url?.startsWith("/api/valuation/history")) {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      const url = new URL(req.url, "http://localhost");
      const since = url.searchParams.get("since") ?? undefined;
      const until = url.searchParams.get("until") ?? undefined;
      const result = await getHistory(since, until);
      if (!result.ok) {
        const mapped = mapValuationErrorToHttp(result.error);
        res.writeHead(mapped.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(mapped.body));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result.value));
    } catch (err: any) {
      console.error("[valuation-history]", err);
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "valuation_unavailable" }));
    }
    return;
  }

  if (req.method === "GET" && req.url === "/api/valuation/inputs") {
    const node = getNodeInfo();
    try { assertNonEmpty(node?.node_role); } catch (err: any) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message }));
      return;
    }
    try {
      const result = await getInputs();
      if (!result.ok) {
        const mapped = mapValuationErrorToHttp(result.error);
        res.writeHead(mapped.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(mapped.body));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result.value));
    } catch (err: any) {
      console.error("[valuation-inputs]", err);
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "valuation_unavailable" }));
    }
    return;
  }

  // ✅ 404 MUST BE LAST
  res.writeHead(404);
  res.end();
}


// Startup re-assert of the member's public alias (member-naming spec §4).
// LND does not persist a runtime-set alias across restart, so on every boot a
// member node must re-apply its stored alias. Member-scope only: the treasury's
// alias is set via Umbrel/lnd.conf and must not be touched by app code. Failure
// is logged and ignored — a missed re-assert is recoverable (re-save from the
// Profile UI, or the next boot retries). Deferred ~5s like the member advisor so
// the initial LND sync has populated node_role/pubkey before we read them.
async function reassertMemberAlias(): Promise<void> {
  try {
    const node = getNodeInfo();
    if (!node || node.node_role === "treasury") return;
    const profile = getMemberProfile(node.pubkey);
    if (!profile?.alias) return;
    await updateNodeAlias(profile.alias);
    markAliasApplied(node.pubkey, Math.floor(Date.now() / 1000));
    console.log(`[profile] re-asserted member alias on startup: ${profile.alias}`);
  } catch (err: any) {
    console.warn("[profile] startup alias re-assert failed (will retry next boot):", err?.message ?? err);
  }
}

// Process entrypoint. Everything with a side effect lives in here, so that
// importing this module (a test, a tool) is inert and only running it boots.
function main(): void {
  bootSideEffects();

  const server = http.createServer(handleRequest);

  server.listen(PORTS.userApi, PORTS.listenHost, () => {
    console.log(`[api] listening on port ${PORTS.userApi}`);
    // Re-assert the member's stored alias once LND is reachable (~5s, matching
    // the member advisor's startup delay). Member-scoped inside the function.
    setTimeout(() => { void reassertMemberAlias(); }, 5000);
    // Loop Out rebalance scheduler — requires REBALANCE_SCHEDULER_ENABLED=true
    // and the loopd sidecar to be running (included in the Bitcorn app stack).
    startRebalanceScheduler();
    // Member liquidity advisor — classifies treasury channel health on member nodes.
    // Runs on all nodes but only acts on non-treasury nodes.
    startMemberAdvisorScheduler();
    // Swap poller — monitors in-flight Loop swaps and updates status every 15s.
    startSwapPoller();
    // BTC/USD cache — background refresh every 60 s (drive-mode P1 item 3).
    startBtcUsdRefresh();
    // Coinbase Auto-Buy scheduler — 15-min tick that runs the 5-step state
    // machine. Gated by autobuy_config.enabled and ENV.autoBuyEnabled.
    startScheduler(db);
    // Subscription Tier 3 scheduler — close-due close (DRY-RUN by default
    // per spec §10 step 7; promotes to live in Stage 6 after a ≥60-day
    // observation window).
    startTier3Scheduler();
    // Subscription entitlement-token refresh — every node (treasury and
    // members) refreshes its local JWT every ~12h. Treasury self-mints
    // full-scope; members mint full (current tier) or payment (any other
    // subscriber tier — prepay or any lapsed state).
    startTokenRefreshScheduler();
    // Subscription auto-pay scheduler — member-node-local renewal. Runs on all
    // nodes but acts only on members; observes the member's own tier with the
    // browser closed and fires pay-from-node when a member who opted in is
    // observed in a recoverable-lapsed state. Off by default per member (opt-in).
    startAutoPayScheduler();
    // Treasury-side: best-effort check that the Worker's published
    // SUBSCRIPTION_PUBLIC_KEY matches the local Ed25519 keypair. Member
    // nodes early-out inside the function. Logs a WARN with the operator
    // runbook if drift is detected.
    startKeypairSyncCheck(() => getNodeInfo()?.pubkey ?? null);
    // Treasury-side channel gate (membership-gating T4): an LND ChannelAcceptor
    // admitting inbound opens only from paid members and peers classified
    // external. Registers only while this node's own pubkey is TREASURY_PUBKEY
    // — re-read every tick, same thunk as above — and re-subscribes after the
    // stream ends or the LND client is rebuilt. Its state feeds the
    // "Channel gate offline" alert (T5).
    startChannelAcceptor(() => getNodeInfo()?.pubkey ?? null);
    // BASE sync loop — polls the Worker /base/* endpoints at 60s cadence to
    // refresh per-wallet USDC balances and the SettlementRouter governance
    // state. No-op on a MEMBER node until it registers a BASE wallet; the
    // TREASURY proceeds with zero wallets because it syncs as the fleet's
    // indexer (see the guard in base/sync.ts for the full reasoning + cost).
    // Gated on COINBASE_WORKER_URL being configured, since the loop can't run
    // without Worker access.
    // Spec: bitcorn-research/specs/2026-05-20-stablecoin-settlement-rail-v1.md §7
    if (ENV.coinbaseWorkerUrl) {
      // Thunk, not a value: node_role is written by the LND sync from the
      // unawaited IIFE above and defaults to 'external' until then, so it must be
      // re-read each tick. Same shape as startKeypairSyncCheck just above.
      startBaseSyncLoop({
        getNodeRole: () => getNodeInfo()?.node_role ?? null,
        runImmediately: false,
      });
    } else {
      console.warn("[base/sync] COINBASE_WORKER_URL not configured; BASE sync loop disabled");
    }
  });
}

// CommonJS entrypoint guard (tsconfig module=CommonJS, package.json
// type=commonjs, Dockerfile CMD ["node", "dist/index.js"]). True only when
// this file is the process entrypoint; false on any import, including under
// vitest, where require/module exist but require.main is undefined.
if (require.main === module) {
  main();
}
