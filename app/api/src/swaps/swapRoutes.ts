// Swap API route handlers — member withdrawal + treasury swap operations.
// Follows the same pattern as the other route handlers.

import type { IncomingMessage, ServerResponse } from "http";
import { getNodeInfo } from "../api/read";
import { assertTreasury } from "../utils/role";
import { assertActiveMember } from "../utils/membership";
import {
  createLoopOutQuote,
  createLoopInQuote,
  initiateSwap,
  getSwapRequest,
  getSwapExecution,
  getSwapEvents,
  listSwapRequests,
  type SwapRequest,
} from "./swapService";
import { SwapRefusalError } from "./swapRefusal";
import { LoopCallError, LOOP_FAILED_SENTENCE, LOOP_UNCONFIRMED_SENTENCE, loopdRefused } from "./loopCallError";
import { loopOutUnavailableSentence } from "./loopOutUnavailable";
import { memberSwapEvents, memberSwapRequest } from "./memberFailureReason";
import { ceilingsFor } from "./swapCeilings";
import {
  checkMemberLoopOutPolicy,
  checkTreasuryLoopOutPolicy,
  checkMemberLoopInPolicy,
  getMemberSwapLimits,
} from "./swapPolicy";
import { checkTreasuryLoopOutGuards } from "./treasuryLoopOutGuards";
import { isLoopAvailable } from "./loopProvider";
import { assertNoneRunning } from "./running";
import { lostPrepayOf, receiptFor } from "./swapReceipt";
import { validateOnchainAddress } from "../utils/btc-address";
import { queryNumber } from "../utils/query-number";
import { getLndChainAddresses, getLndChannels, ownsLndChainAddress } from "../lightning/lnd";
import { getHubChannelForDisplay } from "../lightning/hubChannel";
import { persistChannels } from "../lightning/persist-channels";
import { channelDataFreshness } from "../api/memberStatsFreshness";
import { LND_GOSSIP_CALL_TIMEOUT_MS } from "../lightning/callDeadline";
import { ENV } from "../config/env";

type Res = ServerResponse;

function json(res: Res, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

/** initiateSwap, with a refusal before initiation answered as a 409 carrying
 *  its own code. Returns null when it has already answered. */
async function initiateOrRefuse(
  res: Res,
  swapRequestId: string,
  destinationAddress: string | undefined,
  body: Record<string, unknown>
): Promise<SwapRequest | null> {
  try {
    // The body carries the echoed ceilings (F4); initiateSwap checks them
    // against the stored quote.
    return await initiateSwap(swapRequestId, destinationAddress, body);
  } catch (e) {
    if (e instanceof SwapRefusalError) {
      json(res, 409, { error: e.code, detail: e.message });
      return null;
    }
    throw e;
  }
}

/** A second swap in the same direction, answered before the balance checks: the
 *  running one holds sats, and their words would hide why. initiateSwap checks
 *  again as it starts. */
function refusedWhileRunning(res: Res, nodePubkey: string, swapType: "loop_out" | "loop_in", exceptId?: string): boolean {
  try {
    assertNoneRunning(nodePubkey, swapType, exceptId);
    return false;
  } catch (e) {
    if (!(e instanceof SwapRefusalError)) throw e;
    json(res, 409, { error: e.code, detail: e.message });
    return true;
  }
}

/** A member route's answer to a failed Loop call (loop-out-errors R9, R10): a
 *  code and a sentence; the daemon text to the log only (R5). */
function answerLoopFailed(res: Res, route: string, e: LoopCallError): void {
  console.error(`[swaps] member ${e.site === "loop_in" ? "Loop In" : "Loop Out"} ${route}: Loop call failed (${e.site}):`, e.message);
  const unconfirmed = e.site !== "quote" && !loopdRefused(e);
  json(res, 502, {
    error: "loop_failed",
    detail: unconfirmed ? LOOP_UNCONFIRMED_SENTENCE[e.site as "loop_out" | "loop_in"] : LOOP_FAILED_SENTENCE[e.site],
  });
}

/** A member's withdrawal goes only to the node's own wallet (Ethan's yes,
 *  2026-12-28). The page always sends an address it has just made, which LND lists
 *  at once; this stops any other caller. True when it has already answered: the
 *  address is another wallet's, or LND couldn't say. LND is asked to sign with the
 *  address first, which is as quick with 50,000 addresses as with one. Only when it
 *  can't is the whole list read, which takes longer than a fast read. */
async function refusedAddress(res: Res, address: unknown): Promise<boolean> {
  // Bech32 may be written in capitals; LND knows it in small letters.
  const wanted = typeof address === "string" ? address.toLowerCase() : null;
  if (wanted !== null && (await ownsLndChainAddress(wanted))) return false;
  let own: string[];
  try {
    own = await getLndChainAddresses(LND_GOSSIP_CALL_TIMEOUT_MS);
  } catch (e) {
    console.error("[swaps] member Loop Out: LND couldn't list the wallet's addresses:", e);
    json(res, 503, {
      error: "address_unchecked",
      detail: "Your node couldn't check that this address is its own, so nothing was sent. Try again in a few minutes.",
    });
    return true;
  }
  if (wanted !== null && own.includes(wanted)) return false;
  console.warn("[swaps] member Loop Out refused: the address isn't this node's own");
  json(res, 400, {
    error: "address_not_own",
    detail: "A withdrawal goes only to your node's own bitcoin wallet, and this address isn't in it. Nothing was sent. Reload the page to get a new address.",
  });
  return true;
}

/** A withdrawal is judged by the connection's stored figures. When they are 5
 *  minutes old or more, LND is asked again first. If it doesn't answer, nothing more
 *  is refused (Ethan's ruling of 2026-08-25 for figures like these): the withdrawal
 *  is judged as before, and the answer says from when the figures are. */
async function refreshOldFigures(): Promise<{ figures_from_ms?: number }> {
  const from = getHubChannelForDisplay()?.updated_at;
  if (from === undefined || channelDataFreshness(from, Date.now()).staleness === "fresh") return {};
  try {
    await persistChannels((await getLndChannels()).channels);
    return {};
  } catch (e) {
    console.warn("[swaps] member Loop Out: the connection's figures are old, and LND couldn't be read:", e);
    return { figures_from_ms: from };
  }
}

/** The body's text; an empty one reads as `{}`, so the route's own checks answer it. */
function parseBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (c: Buffer) => { body += c.toString(); });
    req.on("end", () => resolve(body || "{}"));
  });
}

/** The member Loop Out has none of the treasury's limits, so it is closed on the
 *  treasury, which has its own (Ethan's ruling, 2026-12-22). */
const TREASURY_USES_SWAP_OPERATIONS = {
  error: "treasury_uses_swap_operations",
  detail: "The treasury's Loop Out runs from Swap Operations and pays only the treasury's own wallet.",
};

/** The treasury doesn't Loop In (v1.7.1), and the member's daily limit counts
 *  none of its swaps, so Top Up is closed on it. */
const TREASURY_DOES_NOT_TOP_UP = {
  error: "treasury_does_not_top_up",
  detail: "Top Up is for members' nodes. The treasury gets room to receive with Loop Out, from Swap Operations.",
};

// ─── Member endpoints ────────────────────────────────────────────────────

export async function handleMemberLoopOutQuote(req: IncomingMessage, res: Res): Promise<void> {
  const node = getNodeInfo();
  if (!node) return json(res, 503, { error: "node_info_unavailable" });
  if (node.node_role === "treasury") return json(res, 403, TREASURY_USES_SWAP_OPERATIONS);
  assertActiveMember(node.membership_status);

  const body = JSON.parse(await parseBody(req));
  const amountSat = Number(body.amount_sat);
  const destinationAddress = body.destination_address as string | undefined;
  // No max_fee_sat: the parameter is removed (loop-fee-ceilings B6). A body
  // that still sends one is ignored.

  if (!amountSat || amountSat <= 0) return json(res, 400, { error: "invalid_amount" });

  if (refusedWhileRunning(res, node.pubkey, "loop_out")) return;

  // Loop down (paths 1–2) or its terms failing (path 3): one code, and
  // loopAlertFor's sentence from the check already made (loop-out-errors R1,
  // R11). The daemon text goes to the log only (R5).
  const loopStatus = await isLoopAvailable();
  if (!loopStatus.available) {
    console.error("[swaps] member Loop Out quote: Loop unavailable:", loopStatus.error);
    return json(res, 503, { error: "loop_unavailable", detail: loopOutUnavailableSentence(loopStatus) });
  }

  const figures = await refreshOldFigures();

  // Phase 1: the pre-quote policy, before any swap_requests row or loopd quote
  // exists (drive-mode P1 item 7) — the shape Loop In already has.
  const preCheck = await checkMemberLoopOutPolicy({ nodePubkey: node.pubkey, amountSat });
  if (!preCheck.ok) {
    if (preCheck.code === "loop_unavailable") {
      console.error("[swaps] member Loop Out quote: Loop Out terms unavailable:", preCheck.reason);
      return json(res, 503, { error: "loop_unavailable", detail: loopOutUnavailableSentence(loopStatus) });
    }
    return json(res, 429, { error: "policy_violation", detail: preCheck.reason, code: preCheck.code, ...figures });
  }

  if (destinationAddress && (await refusedAddress(res, destinationAddress))) return;

  let created: Awaited<ReturnType<typeof createLoopOutQuote>>;
  try {
    created = await createLoopOutQuote({
      nodePubkey: node.pubkey,
      role: "member",
      amountSat,
      destinationAddress,
    });
  } catch (e) {
    if (e instanceof LoopCallError) return answerLoopFailed(res, "quote", e);
    throw e;
  }
  const { swapRequest, quote } = created;

  // Phase 2: the fee phase (advisory — the quote is already created)
  // The policy's fee is swap + miner, without the prepay: the prepay is an
  // advance on the principal, not a fee. Polar gate 1's L3 measured it (regtest
  // loopserver, not production): swap invoice + prepay − on-chain HTLC = the
  // quoted swap fee, so the prepay counts toward the amount withdrawn. The
  // authorised maximum shown to the member therefore excludes it (P12 p,
  // superseding ruling 11), and max_prepay_amt is bound to the quoted prepay.
  // The post-deploy mainnet Loop Out confirms it; if it disagrees, mainnet
  // governs (spec §7, §12 P1).
  const netFeeSat = (quote.swap_fee_sat ?? 0) + (quote.miner_fee_sat ?? 0);
  const policy = await checkMemberLoopOutPolicy({
    nodePubkey: node.pubkey,
    amountSat,
    quotedFeeSat: netFeeSat,
    excludeSwapRequestId: swapRequest.id, // drive-mode P3, R26(1): not its own row twice
  });

  json(res, 200, { swap_request: swapRequest, quote, ceilings: ceilingsFor(swapRequest), policy_check: policy, ...figures });
}

export async function handleMemberLoopOut(req: IncomingMessage, res: Res): Promise<void> {
  const node = getNodeInfo();
  if (!node) return json(res, 503, { error: "node_info_unavailable" });
  if (node.node_role === "treasury") return json(res, 403, TREASURY_USES_SWAP_OPERATIONS);
  assertActiveMember(node.membership_status);

  const body = JSON.parse(await parseBody(req));
  const swapRequestId = body.swap_request_id as string;
  const destinationAddress = body.destination_address as string;

  if (!swapRequestId) return json(res, 400, { error: "swap_request_id_required" });
  if (!destinationAddress) return json(res, 400, { error: "destination_address_required" });

  const memberDestCheck = validateOnchainAddress(destinationAddress, ENV.bitcoinNetwork);
  if (!memberDestCheck.ok) {
    return json(res, 400, { error: "invalid_destination_address", detail: memberDestCheck.detail });
  }

  const existing = getSwapRequest(swapRequestId);
  if (!existing) return json(res, 404, { error: "swap_request_not_found" });
  if (existing.node_pubkey !== node.pubkey) return json(res, 403, { error: "not_your_swap" });

  if (refusedWhileRunning(res, node.pubkey, "loop_out", existing.id)) return;

  const figures = await refreshOldFigures();

  // Enforce policy before execution
  const policy = await checkMemberLoopOutPolicy({
    nodePubkey: node.pubkey,
    amountSat: existing.amount_sat,
    quotedFeeSat: existing.quoted_fee_sat ?? 0,
    excludeSwapRequestId: existing.id, // drive-mode P3, R26(1): not its own row twice
  });
  if (!policy.ok) {
    if (policy.code === "loop_unavailable") {
      // 503, as the quote route (R3). This route has no daemon check of its
      // own, so it makes one, here only, to pick the sentence (R11).
      const loopStatus = await isLoopAvailable();
      console.error(
        "[swaps] member Loop Out execute: Loop unavailable:",
        loopStatus.available ? policy.reason : loopStatus.error
      );
      return json(res, 503, { error: "loop_unavailable", detail: loopOutUnavailableSentence(loopStatus) });
    }
    return json(res, 429, { error: "policy_violation", detail: policy.reason, code: policy.code, ...figures });
  }

  if (await refusedAddress(res, destinationAddress)) return;

  let result: SwapRequest | null;
  try {
    result = await initiateOrRefuse(res, swapRequestId, destinationAddress, body);
  } catch (e) {
    if (e instanceof LoopCallError) return answerLoopFailed(res, "execute", e);
    throw e;
  }
  if (!result) return;
  json(res, 200, { swap_request: result, execution: getSwapExecution(swapRequestId) });
}

// ─── Member Loop In (refill) ────────────────────────────────────────────

export async function handleMemberLoopInQuote(req: IncomingMessage, res: Res): Promise<void> {
  const node = getNodeInfo();
  if (!node) return json(res, 503, { error: "node_info_unavailable" });
  if (node.node_role === "treasury") return json(res, 403, TREASURY_DOES_NOT_TOP_UP);
  assertActiveMember(node.membership_status);

  const body = JSON.parse(await parseBody(req));
  const amountSat = Number(body.amount_sat);
  if (!amountSat || amountSat <= 0) return json(res, 400, { error: "invalid_amount" });
  if (refusedWhileRunning(res, node.pubkey, "loop_in")) return;

  const loopStatus = await isLoopAvailable();
  if (!loopStatus.available) return json(res, 503, { error: "loop_unavailable", detail: loopStatus.error });

  // Phase 1: pre-quote policy check (includes route probe)
  const preCheck = await checkMemberLoopInPolicy({
    nodePubkey: node.pubkey,
    amountSat,
  });
  if (!preCheck.ok) {
    const status = preCheck.code === "route_unavailable" || preCheck.code === "loop_unavailable" ? 503 : 429;
    return json(res, status, { error: "policy_violation", detail: preCheck.reason, code: preCheck.code });
  }

  // Create quote (calls loopd GetLoopInQuote). A failed or zero HTLC-fee
  // estimate is refused here with its own code (Ruling Z).
  let created: Awaited<ReturnType<typeof createLoopInQuote>>;
  try {
    created = await createLoopInQuote({
      nodePubkey: node.pubkey,
      role: "member",
      amountSat,
    });
  } catch (e) {
    if (e instanceof SwapRefusalError) return json(res, 409, { error: e.code, detail: e.message });
    throw e;
  }
  const { swapRequest, quote } = created;

  // Phase 2: post-quote policy check (fee cap — advisory)
  const postCheck = await checkMemberLoopInPolicy({
    nodePubkey: node.pubkey,
    amountSat,
    quotedFeeSat: quote.total_fee_sat,
    minerFeeSat: quote.htlc_publish_fee_sat, // the quote's, R18(10)
  });

  // miner_fee_margin_pct (ruling tt): the margin minerFeeExceedsMargin allows
  // before initiation, so the web's "Most you authorize in fees" can include
  // it. Beside `ceilings`, never in them: the ceilings are echoed and hashed (F4),
  // and this is not a ceiling sent to loopd.
  json(res, 200, {
    swap_request: swapRequest,
    quote,
    ceilings: ceilingsFor(swapRequest),
    miner_fee_margin_pct: ENV.loopMinerFeeMarginPct,
    policy_check: postCheck,
  });
}

export async function handleMemberLoopIn(req: IncomingMessage, res: Res): Promise<void> {
  const node = getNodeInfo();
  if (!node) return json(res, 503, { error: "node_info_unavailable" });
  if (node.node_role === "treasury") return json(res, 403, TREASURY_DOES_NOT_TOP_UP);
  assertActiveMember(node.membership_status);

  const body = JSON.parse(await parseBody(req));
  const swapRequestId = body.swap_request_id as string;
  if (!swapRequestId) return json(res, 400, { error: "swap_request_id_required" });

  const existing = getSwapRequest(swapRequestId);
  if (!existing) return json(res, 404, { error: "swap_request_not_found" });
  if (existing.node_pubkey !== node.pubkey) return json(res, 403, { error: "not_your_swap" });

  if (refusedWhileRunning(res, node.pubkey, "loop_in", existing.id)) return;

  // Full policy enforcement (with stored fee)
  const policy = await checkMemberLoopInPolicy({
    nodePubkey: node.pubkey,
    amountSat: existing.amount_sat,
    quotedFeeSat: existing.quoted_fee_sat ?? 0,
    // The stored quote's HTLC fee (migration 062), R18(10). NULL only on a row
    // quoted before 062, which execute refuses with requote_required anyway.
    minerFeeSat: existing.quoted_miner_fee_sat ?? undefined,
  });
  if (!policy.ok) return json(res, 429, { error: "policy_violation", detail: policy.reason, code: policy.code });

  let result: SwapRequest | null;
  try {
    result = await initiateOrRefuse(res, swapRequestId, undefined, body);
  } catch (e) {
    // A refusal by loopd keeps its own words here, as before (R4).
    if (e instanceof LoopCallError && !loopdRefused(e)) return answerLoopFailed(res, "execute", e);
    throw e;
  }
  if (!result) return;
  json(res, 200, { swap_request: result, execution: getSwapExecution(swapRequestId) });
}

/** With how long it has been unchanged, by this node's clock: a browser's may differ. The pages wait on a swap by it. */
const withAge = (swap: SwapRequest) => ({ ...swap, unchanged_seconds: Math.floor((Date.now() - swap.updated_at) / 1000) });

export async function handleGetSwap(req: IncomingMessage, res: Res, swapId: string): Promise<void> {
  const node = getNodeInfo();
  if (!node) return json(res, 503, { error: "node_info_unavailable" });

  const swap = getSwapRequest(swapId);
  if (!swap) return json(res, 404, { error: "swap_not_found" });

  // Members can only see their own swaps; treasury can see all
  if (node.node_role !== "treasury" && swap.node_pubkey !== node.pubkey) {
    return json(res, 403, { error: "not_your_swap" });
  }

  const execution = getSwapExecution(swapId);
  const events = getSwapEvents(swapId);
  // drive-mode P2 item 14 (D2.6): a completed swap's fee summary and its parts,
  // from the poller's stored costs; null otherwise (swapReceipt.ts).
  const receipt = receiptFor(swap, events);
  const lost_prepay_sat = lostPrepayOf(events);
  if (node.node_role === "treasury") {
    return json(res, 200, { swap_request: withAge(swap), execution, events, receipt, lost_prepay_sat });
  }
  // A member node: no daemon text in a loop-out row (loop-out-errors R8, R20–R22).
  json(res, 200, {
    swap_request: withAge(memberSwapRequest(swap)),
    execution,
    events: memberSwapEvents(swap, events),
    receipt,
    lost_prepay_sat,
  });
}

export async function handleSwapHistory(req: IncomingMessage, res: Res): Promise<void> {
  const node = getNodeInfo();
  if (!node) return json(res, 503, { error: "node_info_unavailable" });

  const url = new URL(req.url ?? "", "http://localhost");
  const limit = queryNumber(url, "limit", 20) || 20;
  const type = url.searchParams.get("type");

  const treasury = node.node_role === "treasury";
  const swaps = listSwapRequests({
    nodePubkey: treasury ? undefined : node.pubkey,
    swapType: type === "loop_out" || type === "loop_in" ? type : undefined,
    startedOnly: url.searchParams.get("started") === "true",
    runningOnly: url.searchParams.get("running") === "true",
    limit,
  });

  // A member node: no daemon text in a loop-out row (loop-out-errors R8, R20–R22).
  json(res, 200, { swaps: (treasury ? swaps : swaps.map(memberSwapRequest)).map(withAge) });
}

/** GET /api/swaps/limits — the effective member swap limits per direction
 *  and today's remaining daily amount (drive-mode P1 item 6). A read. */
export async function handleSwapLimits(_req: IncomingMessage, res: Res): Promise<void> {
  const node = getNodeInfo();
  if (!node) return json(res, 503, { error: "node_info_unavailable" });
  json(res, 200, await getMemberSwapLimits(node.pubkey));
}

// ─── Treasury (admin) endpoints ──────────────────────────────────────────

export async function handleAdminLoopOutQuote(req: IncomingMessage, res: Res): Promise<void> {
  const node = getNodeInfo();
  assertTreasury(node?.node_role);

  const body = JSON.parse(await parseBody(req));
  const amountSat = Number(body.amount_sat);
  const channelId = body.channel_id as string | undefined;
  if (!amountSat || amountSat <= 0) return json(res, 400, { error: "invalid_amount" });

  // Loop down: the member quotes' code. The detail is the daemon's own text,
  // which the treasury's routes show the operator (loop-out-errors R12).
  const loopStatus = await isLoopAvailable();
  if (!loopStatus.available) return json(res, 503, { error: "loop_unavailable", detail: loopStatus.error });

  const { swapRequest, quote } = await createLoopOutQuote({
    nodePubkey: node!.pubkey,
    role: "treasury",
    amountSat,
    channelId,
  });

  const treasuryNetFee = (quote.swap_fee_sat ?? 0) + (quote.miner_fee_sat ?? 0);
  let policy = await checkTreasuryLoopOutPolicy({ amountSat, quotedFeeSat: treasuryNetFee });
  if (policy.ok) {
    // The limits initiateSwap enforces, shown before the operator confirms.
    const verdict = await checkTreasuryLoopOutGuards(swapRequest);
    policy = verdict.ok ? { ok: true } : verdict;
  }
  json(res, 200, { swap_request: swapRequest, quote, ceilings: ceilingsFor(swapRequest), policy_check: policy });
}

// Takes no address: initiateSwap makes one in the treasury's own wallet. A body
// that carries destination_address never gets here; the confirmation gate
// refuses it (refusedFields, utils/action-confirmation.ts).
export async function handleAdminLoopOut(req: IncomingMessage, res: Res): Promise<void> {
  const node = getNodeInfo();
  assertTreasury(node?.node_role);

  const body = JSON.parse(await parseBody(req));
  const swapRequestId = body.swap_request_id as string;

  if (!swapRequestId) return json(res, 400, { error: "swap_request_id_required" });

  // Only the treasury's own Loop Out quotes: initiateSwap's address and limits
  // go by the row's role and type.
  const existing = getSwapRequest(swapRequestId);
  if (!existing || existing.role !== "treasury" || existing.swap_type !== "loop_out") {
    return json(res, 404, { error: "swap_request_not_found" });
  }

  const policy = await checkTreasuryLoopOutPolicy({
    amountSat: existing.amount_sat,
    quotedFeeSat: existing.quoted_fee_sat ?? 0,
  });
  if (!policy.ok) return json(res, 429, { error: "policy_violation", detail: policy.reason, code: policy.code });

  const result = await initiateOrRefuse(res, swapRequestId, undefined, body);
  if (!result) return;
  json(res, 200, { swap_request: result, execution: getSwapExecution(swapRequestId) });
}

// Treasury-initiated Loop In handlers removed from active architecture (v1.7.1).
// Treasury maintains inbound via Loop OUT. Member-side Loop In (merchant refill)
// is handled above by handleMemberLoopInQuote / handleMemberLoopIn.

export async function handleAdminSwapList(req: IncomingMessage, res: Res): Promise<void> {
  const node = getNodeInfo();
  assertTreasury(node?.node_role);

  const url = new URL(req.url ?? "", "http://localhost");
  const limit = queryNumber(url, "limit", 50) || 50;
  const swaps = listSwapRequests({ limit });
  json(res, 200, { swaps: swaps.map(withAge) });
}

export async function handleAdminGetSwap(req: IncomingMessage, res: Res, swapId: string): Promise<void> {
  const node = getNodeInfo();
  assertTreasury(node?.node_role);

  const swap = getSwapRequest(swapId);
  if (!swap) return json(res, 404, { error: "swap_not_found" });
  const execution = getSwapExecution(swapId);
  const events = getSwapEvents(swapId);
  json(res, 200, { swap_request: withAge(swap), execution, events });
}
