// HTTP handlers for the stablecoin rail's member-facing API surface.
//
// Spec: bitcorn-research/specs/2026-05-20-stablecoin-settlement-rail-v1.md §8
// Spec amendment: bitcorn-research/specs/2026-05-26-stablecoin-rail-frontend-ux.md
//
// The handlers follow the raw-http convention from app/api/src/index.ts:
// each takes (req, res) and writes the response directly. The "member"
// identity is the local node's pubkey from getNodeInfo() — same trust
// model as the existing subscription endpoints: gated by local-node-pubkey
// identity + local-network CORS, NOT by subscription scope.

import type { IncomingMessage, ServerResponse } from "http";
import { isIPv4 } from "net";
import type { Hex } from "viem";
import { SiweInvalidMessageFieldError } from "viem/siwe";
import { db } from "../db";
import { ENV } from "../config/env";
import {
    COINBASE_NOT_CONFIGURED,
    isBaseOnrampAsset,
    onrampConfigured,
    openOnrampSession,
    sendOnrampFailure,
} from "../api/coinbase-onramp";
import { getNodeInfo } from "../api/read";
import { readRawBody } from "../utils/request-replay";
import {
    getContractState,
    getSyncCursor,
    getSyncPlace,
    getUsdcBalance,
    listActiveBaseWallets,
    ONE_ROW_PER_PAYMENT,
    upsertMemberBaseWallet,
} from "../base/store";
import {
    NONCE_LIFETIME_MS,
    buildSiweMessage,
    newNonce,
    verifySiwe,
} from "./siwe";
import {
    consumeChallengeNonce,
    getChallengeNonce,
    upsertChallengeNonce,
} from "./nonceStore";
import {
    BASE_MAINNET,
    handlePaymentEnded as answerPaymentEnded,
    handlePaymentNote as answerPaymentNote,
    handleTicket as answerTicket,
    linkedKind,
    linkedSince,
    madeAt,
    notesFor,
    setLinkedKind,
    walletStatusExtras,
} from "./bitcornWallet";
import { handleSaveName as answerSaveName } from "./payeeNames";
import { screenAddresses } from "./sanctions";
import { classifyRailStaleness, railStalenessSeconds } from "./staleness";
import type {
    BalanceResponse,
    ChallengeRequest,
    ChallengeResponse,
    ContractStateResponse,
    OnrampSessionRequest,
    OnrampSessionResponse,
    ScreenRequest,
    ScreenResponse,
    SettlementRow,
    SettlementsResponse,
    SyncCursorResponse,
    WalletRegisterRequest,
    WalletRegisterResponse,
    WalletStatusResponse,
} from "./types";

const JSON_CT = { "Content-Type": "application/json" };

// Capped at readRawBody's 1 MiB, as handleRequest caps every mutation before
// dispatch (security swarm 2026-12-21, inputs-1); over the cap reads as no
// body, which the handlers answer with 400 invalid_body.
async function readJsonBody<T>(req: IncomingMessage): Promise<T | null> {
    let raw: string;
    try {
        raw = (await readRawBody(req)).toString("utf8");
    } catch {
        return null;
    }
    if (!raw) return null;
    try {
        return JSON.parse(raw) as T;
    } catch {
        return null;
    }
}

function jsonError(res: ServerResponse, status: number, code: string, detail?: string): void {
    res.writeHead(status, JSON_CT);
    res.end(JSON.stringify({ error: code, detail: detail ?? code }));
}

function getLocalMemberPubkey(): string | null {
    const info = getNodeInfo();
    return info?.pubkey?.toLowerCase() ?? null;
}

/**
 * The SIWE `domain` and `uri`, taken from the browser's Origin header — the PAGE
 * that asks the wallet to sign — and derived identically at issue and at verify.
 *
 * ⚠ NOT THE HOST HEADER. Host is the API's address (`<host>:3101`; dev
 * `localhost:3102`), but the page lives elsewhere (`<host>:3200`; dev
 * `localhost:5174`), and the wallet compares the message's domain with the
 * page's origin. MetaMask's isValidSIWEOrigin compares the port whenever the
 * domain carries one, so a Host-derived domain raised "Suspicious sign-in
 * request" on every genuine registration (code-audit-2, Ethan's ruling
 * 2026-11-30).
 *
 * Returns null when Origin is absent, and the callers refuse with 400
 * origin_required — there is deliberately NO fallback to Host. The only caller
 * of these endpoints is the web app, whose cross-origin fetch always sends
 * Origin; a request without one is not a browser on a member's page, and
 * nothing it could be issued would name a page a wallet will be shown.
 *
 * A present Origin has already passed refuseCrossSiteMutation (index.ts), which
 * parses it and admits only this node's own page, so the URL parse here cannot
 * throw and the domain is always a private-network page.
 *
 * No EIP-4361 `scheme` field is emitted (ruled out of this slice); `uri`
 * carries the page's real scheme, and verifySiwe compares it. That http or https
 * is the browser's own word for the page it shows. The node has no other: what
 * reaches it is always plain http, whatever stands in front of the page.
 */
function siweSite(req: IncomingMessage): { domain: string; uri: string } | null {
    const origin = req.headers.origin;
    if (!origin) return null;
    return { domain: new URL(origin).host, uri: origin };
}

/**
 * The pages a sign-in message may name: `localhost`, an IPv4 address, or a plain
 * `.local` name. refuseCrossSiteMutation lets in two more, and a wallet can't be
 * linked from those: an IPv6 address, and a `.local` name with characters a host
 * name can't have (`my_node.local`). Our own rule, because viem's moves: from
 * 2.58.9 it names an IPv6 page.
 */
function canBeNamed(uri: string): boolean {
    const { hostname } = new URL(uri);
    return hostname === "localhost" || isIPv4(hostname)
        || /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+local$/i.test(hostname);
}

const ORIGIN_REQUIRED_DETAIL =
    "wallet registration must come from the BitCorn web app (no Origin header was sent)";

// The page shows this as written.
const PAGE_ADDRESS_DETAIL =
    "A wallet can't be linked from this page's address. Open the app at its .local name, or at an address like 192.168.1.5, and try again.";

function isLowercaseHexAddress(s: unknown): s is string {
    return typeof s === "string" && /^0x[0-9a-f]{40}$/.test(s);
}

function readChainId(): number {
    return ENV.baseChainId;
}

/**
 * ⚠ TRUNCATES to 2dp — it does not round. `slice(0, 2)` below. A fee of 9999
 * base units ($0.009999) formats to "0.00", which at the launch fee of 25 bps
 * is every settlement under $4.
 *
 * Exported (2026-08-10) for the treasury fee-revenue read rather than copied:
 * a second implementation would drift, and the two would disagree about
 * sub-cent amounts — the exact case that matters here.
 */
export function formatUsdcUnits(units: bigint, decimals: number): string {
    if (decimals === 0) return units.toString();
    const divisor = 10n ** BigInt(decimals);
    const whole = units / divisor;
    const frac = units % divisor;
    if (frac === 0n) return whole.toString() + ".00";
    const fracStr = frac.toString().padStart(decimals, "0");
    const twoDecimals = fracStr.slice(0, 2);
    return whole.toString() + "." + twoDecimals;
}

// POST /api/stablecoin/wallet/challenge
export async function handleChallenge(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const member = getLocalMemberPubkey();
    if (!member) return jsonError(res, 503, "node_not_ready", "local LND identity not available yet");

    const site = siweSite(req);
    if (!site) return jsonError(res, 400, "origin_required", ORIGIN_REQUIRED_DETAIL);

    const body = await readJsonBody<ChallengeRequest>(req);
    if (!body || typeof body.wallet_address !== "string") {
        return jsonError(res, 400, "invalid_body", "wallet_address (string) is required");
    }
    const walletAddress = body.wallet_address.toLowerCase();
    if (!isLowercaseHexAddress(walletAddress)) {
        return jsonError(res, 400, "invalid_wallet_address", "must be 0x + 40 hex chars");
    }

    // Before the member is asked to sign (D3). The web app words both refusals
    // from the code (app/web/src/stablecoin/sanctionsCopy.ts).
    const screened = screenAddresses({ ownWallet: walletAddress, context: "link" });
    if (screened.result === "listed") {
        return jsonError(res, 403, "wallet_sanctioned", "this wallet address is on the US sanctions list");
    }
    if (screened.result !== "clear") {
        return jsonError(res, 503, "sanctions_list_unavailable", "no current copy of the US sanctions list");
    }

    if (!canBeNamed(site.uri)) return jsonError(res, 400, "page_address_unsupported", PAGE_ADDRESS_DETAIL);

    const chainId = readChainId();
    const issuedAt = Date.now();
    const expiresAt = issuedAt + NONCE_LIFETIME_MS;
    const nonce = newNonce();
    let message: string;
    try {
        message = buildSiweMessage({
            memberPubkey: member,
            walletAddress,
            domain: site.domain,
            uri: site.uri,
            chainId,
            nonce,
            issuedAtMs: issuedAt,
            expiresAtMs: expiresAt,
        });
    } catch (err) {
        // An Origin no browser sends, such as one with a path viem can't write. Uncaught, it would stop the API.
        if (!(err instanceof SiweInvalidMessageFieldError)) throw err;
        return jsonError(res, 400, "page_address_unsupported", PAGE_ADDRESS_DETAIL);
    }

    upsertChallengeNonce(member, walletAddress, nonce, issuedAt, expiresAt);

    const response: ChallengeResponse = { message, nonce, expires_at: expiresAt };
    res.writeHead(200, JSON_CT);
    res.end(JSON.stringify(response));
}

// POST /api/stablecoin/screen: the check before a send (spec §8.5). Answered
// from this node's copy of the list; the addresses go nowhere.
export async function handleScreen(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJsonBody<ScreenRequest>(req);
    const recipient = typeof body?.recipient_address === "string" ? body.recipient_address.toLowerCase() : null;
    const ownWallet = typeof body?.sender_address === "string" ? body.sender_address.toLowerCase() : null;
    if (!isLowercaseHexAddress(recipient) || !isLowercaseHexAddress(ownWallet)) {
        return jsonError(res, 400, "invalid_address", "recipient_address and sender_address must be 0x + 40 hex chars");
    }
    const amountUnits = body?.amount_units;
    if (typeof amountUnits !== "string" || !/^\d{1,78}$/.test(amountUnits)) {
        return jsonError(res, 400, "invalid_amount", "amount_units must be a whole number of USDC base units, as a string");
    }
    const outcome = screenAddresses({ recipient, ownWallet, context: "send", amountUnits });
    const response: ScreenResponse =
        outcome.result === "listed"
            ? { result: "listed", listed: outcome.role }
            : { result: outcome.result, listed: null };
    res.writeHead(200, JSON_CT);
    res.end(JSON.stringify(response));
}

// POST /api/stablecoin/wallet (submit signed SIWE)
export async function handleWalletRegister(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const member = getLocalMemberPubkey();
    if (!member) return jsonError(res, 503, "node_not_ready");

    const site = siweSite(req);
    if (!site) return jsonError(res, 400, "origin_required", ORIGIN_REQUIRED_DETAIL);

    const body = await readJsonBody<WalletRegisterRequest>(req);
    if (!body || typeof body.message !== "string" || typeof body.signature !== "string") {
        return jsonError(res, 400, "invalid_body", "message and signature (strings) are required");
    }

    const m = /(0x[0-9a-fA-F]{40})/.exec(body.message);
    if (!m) return jsonError(res, 400, "parse_failed", "could not extract address from message");
    const walletAddress = m[1].toLowerCase();

    const stored = getChallengeNonce(member, walletAddress);
    if (!stored) {
        return jsonError(
            res,
            400,
            "no_outstanding_challenge",
            "no outstanding SIWE challenge; request /wallet/challenge first",
        );
    }

    const outcome = await verifySiwe({
        message: body.message,
        signature: body.signature as Hex,
        expectedDomain: site.domain,
        expectedUri: site.uri,
        expectedChainId: readChainId(),
        expectedMemberPubkey: member,
        expectedWalletAddress: stored.walletAddress,
        expectedNonce: stored.nonce,
        baseRpcUrl: ENV.baseRpcUrl,
    });

    if (!outcome.ok) {
        // A node that cannot verify smart-wallet signatures is UNCONFIGURED, not
        // rejecting the caller: 503, not 401. The member did nothing wrong and
        // cannot do anything about it, so telling them their signature was
        // invalid was both untrue and unactionable.
        // Operator misconfiguration: BASE_CHAIN_ID names a chain we cannot verify
        // against. Permanent until someone changes it, so the member must NOT be
        // told to try again — that would be false advice.
        if (outcome.reason === "siwe_chain_unsupported") {
            console.error(
                "[stablecoin] SIWE verification cannot run — BASE_CHAIN_ID names an " +
                    "unsupported chain. Set it to 8453 (Base mainnet) or 84532 (Base " +
                    `Sepolia). detail: ${outcome.detail ?? "(none)"}`,
            );
            return jsonError(
                res,
                503,
                outcome.reason,
                "This node is configured for a network the stablecoin rail does not " +
                    "support, so wallet registration cannot run. This needs the node " +
                    "operator.",
            );
        }
        // ⚠ REWORDED because this commit changed the cause. It used to mean
        // "BASE_RPC_URL is unset", so the copy said "this node is not set up" and
        // pointed at the operator. Verification now falls back to the chain's
        // public RPC, so unset is no longer a failure — reaching here means the
        // chain read itself did not complete (endpoint unreachable, rate-limited,
        // or erroring). That is transient and not the member's or the operator's
        // setup, so the copy now says so. Leaving the old text would have been the
        // same class of mislabel this reason code was introduced to fix.
        if (outcome.reason === "smart_wallet_verification_unavailable") {
            // Detail stays in the operator log, not the response body — this
            // endpoint is reachable before a wallet is bound, and internal state is
            // not owed to an unauthenticated caller.
            console.error(
                "[stablecoin] smart-wallet SIWE verification could not complete — the BASE " +
                    "chain read failed. Verification uses BASE_RPC_URL when set and the " +
                    "chain's public RPC otherwise; check egress and rate limits, or set " +
                    `BASE_RPC_URL to a dedicated endpoint. detail: ${outcome.detail ?? "(none)"}`,
            );
            return jsonError(
                res,
                503,
                outcome.reason,
                "Couldn't check this wallet's signature — verifying a smart-contract " +
                    "wallet needs a connection to the Base network, and that didn't " +
                    "complete. Try again in a moment. An EOA wallet (e.g. MetaMask) " +
                    "doesn't need it.",
            );
        }
        const status = outcome.reason === "signature_invalid" ? 401 : 400;
        return jsonError(res, status, outcome.reason, outcome.detail);
    }

    consumeChallengeNonce(member, walletAddress);
    const registeredAt = Date.now();
    const instead = db.transaction((): string | null => {
        // The wallet's window can have been open for a while. It asked about replacing the wallet that was linked then.
        const since = linkedSince(body, walletAddress);
        if (since) return since;
        upsertMemberBaseWallet(member, walletAddress, registeredAt);
        setLinkedKind(member, linkedKind(body.kind, body.signature));
        return null;
    })();
    if (instead) {
        return jsonError(res, 409, "linked_changed", `another wallet is linked by now (${instead}), and the member wasn't asked about replacing that one; nothing was changed`);
    }

    const response: WalletRegisterResponse = {
        wallet_address: walletAddress,
        registered_at: registeredAt,
    };
    res.writeHead(200, JSON_CT);
    res.end(JSON.stringify(response));
}

// The BitCorn wallet's three (bitcornWallet.ts): a ticket for its page, a payment's
// note, and how a payment ended.
export const handleWalletTicket = async (req: IncomingMessage, res: ServerResponse): Promise<void> => answerTicket(await readJsonBody(req), res);
export const handlePaymentNote = async (req: IncomingMessage, res: ServerResponse): Promise<void> => answerPaymentNote(await readJsonBody(req), res);
export const handleSaveName = async (req: IncomingMessage, res: ServerResponse): Promise<void> => answerSaveName(await readJsonBody(req), res);
export const handlePaymentEnded = async (req: IncomingMessage, res: ServerResponse): Promise<void> => answerPaymentEnded(await readJsonBody(req), res);

// GET /api/stablecoin/wallet
export function handleWalletStatus(_req: IncomingMessage, res: ServerResponse): void {
    const member = getLocalMemberPubkey();
    if (!member) return jsonError(res, 503, "node_not_ready");
    const wallets = listActiveBaseWallets();
    const mine = wallets.find((w) => w.memberPubkey === member);
    const response: WalletStatusResponse = {
        ...(mine
            ? {
                wallet_address: mine.walletAddress,
                registered_at: mine.registeredAt,
                registered_seconds_ago: Math.floor((Date.now() - mine.registeredAt) / 1000),
                is_active: mine.isActive,
            }
            : { wallet_address: null, registered_at: null, registered_seconds_ago: null, is_active: false }),
        ...walletStatusExtras(member),
    };
    res.writeHead(200, JSON_CT);
    res.end(JSON.stringify(response));
}

// DELETE /api/stablecoin/wallet
export function handleWalletUnregister(_req: IncomingMessage, res: ServerResponse): void {
    const member = getLocalMemberPubkey();
    if (!member) return jsonError(res, 503, "node_not_ready");
    db.prepare("UPDATE member_base_wallet SET is_active = 0 WHERE member_pubkey = ?").run(member);
    res.writeHead(204);
    res.end();
}

// GET /api/stablecoin/balance
export function handleBalance(_req: IncomingMessage, res: ServerResponse): void {
    const member = getLocalMemberPubkey();
    if (!member) return jsonError(res, 503, "node_not_ready");
    const wallets = listActiveBaseWallets();
    const mine = wallets.find((w) => w.memberPubkey === member);
    if (!mine) return jsonError(res, 404, "no_wallet", "register a BASE wallet first");
    const row = getUsdcBalance(mine.walletAddress);
    if (!row) {
        return jsonError(
            res,
            404,
            "balance_not_cached_yet",
            "sync loop has not yet observed this wallet; try again in ~60s",
        );
    }
    const now = Date.now();
    const decimals = 6;
    const response: BalanceResponse = {
        wallet_address: row.walletAddress,
        balance_units_raw: row.balanceUnits.toString(),
        decimals,
        balance_human: formatUsdcUnits(row.balanceUnits, decimals),
        as_of_block_number: row.asOfBlockNumber,
        as_of_at: row.asOfAt,
        staleness_seconds: railStalenessSeconds(row.asOfAt, now),
        staleness_label: classifyRailStaleness(row.asOfAt, now),
    };
    res.writeHead(200, JSON_CT);
    res.end(JSON.stringify(response));
}

// POST /api/stablecoin/onramp-session  { asset: "USDC" | "ETH" }
//
// A Coinbase page that sells `asset` on Base and delivers it to the LINKED
// wallet. The destination comes from member_base_wallet and nowhere else: the
// request picks the asset only, so a caller cannot redirect a purchase. The
// response names the destination so the page shows it before the member leaves.
export async function handleOnrampSession(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const member = getLocalMemberPubkey();
    if (!member) return jsonError(res, 503, "node_not_ready", "Your node isn't ready yet. Try again in a minute.");
    const body = await readJsonBody<OnrampSessionRequest>(req);
    const asset = body?.asset;
    if (!isBaseOnrampAsset(asset)) return jsonError(res, 400, "invalid_asset", "asset must be USDC or ETH");
    const mine = listActiveBaseWallets().find((w) => w.memberPubkey === member);
    if (!mine) {
        return jsonError(res, 404, "no_wallet", "Link a wallet first. What you buy is sent to your linked wallet.");
    }
    // Coinbase always delivers on the main network. This node's wallet may not exist there: a BitCorn wallet made on the test
    // network with a second device could never be opened there, by anyone.
    if (readChainId() !== BASE_MAINNET) {
        return jsonError(res, 409, "test_network", "This node is on a test network, and Coinbase sells real USDC. It could be lost, so nothing was bought.");
    }
    if (!onrampConfigured()) return sendOnrampFailure(res, COINBASE_NOT_CONFIGURED);

    const session = await openOnrampSession({ asset, address: mine.walletAddress });
    if (!session.ok) return sendOnrampFailure(res, session.failure);

    const response: OnrampSessionResponse = {
        url: session.url,
        wallet_address: mine.walletAddress,
        asset,
    };
    res.writeHead(200, JSON_CT);
    res.end(JSON.stringify(response));
}

// GET /api/stablecoin/contract-state
export function handleContractState(_req: IncomingMessage, res: ServerResponse): void {
    const state = getContractState();
    if (!state) {
        return jsonError(
            res,
            404,
            "contract_state_not_cached_yet",
            "sync loop has not yet refreshed the contract state cache",
        );
    }
    const response: ContractStateResponse = {
        settlement_router_address: state.settlementRouterAddress,
        current_fee_bps: state.currentFeeBps,
        is_paused: state.isPaused,
        fee_recipient_address: state.feeRecipientAddress,
        as_of_block_number: state.asOfBlockNumber,
        as_of_at: state.asOfAt,
    };
    res.writeHead(200, JSON_CT);
    res.end(JSON.stringify(response));
}

// GET /api/stablecoin/sync-cursor
export function handleSyncCursor(_req: IncomingMessage, res: ServerResponse): void {
    const cursor = getSyncCursor();
    const { chainId, routerAddress, completeTo } = getSyncPlace();
    const now = Date.now();
    // Staleness derives from lastSuccessAt, never lastAttemptAt — see migration
    // 053. Driving it off the attempt timestamp is what let a node with dead
    // event ingestion report "fresh".
    const response: SyncCursorResponse = {
        last_synced_block_number: cursor.lastSyncedBlockNumber,
        last_synced_at: cursor.lastSuccessAt,
        last_success_at: cursor.lastSuccessAt,
        last_attempt_at: cursor.lastAttemptAt,
        // A place kept from another network, until the first run on this one, promises nothing.
        complete_to:
            completeTo > 0 && chainId === readChainId() && routerAddress != null
                ? { chain_id: chainId, settlement_router_address: routerAddress, block_number: completeTo, made_at: madeAt(completeTo) }
                : null,
        staleness_seconds: railStalenessSeconds(cursor.lastSuccessAt, now),
        staleness_label: classifyRailStaleness(cursor.lastSuccessAt, now),
    };
    res.writeHead(200, JSON_CT);
    res.end(JSON.stringify(response));
}

// GET /api/stablecoin/settlements
const SETTLEMENTS_PAGE_SIZE = 50;
const SETTLEMENTS_MAX_PAGE_SIZE = 200;
/** With `without_dust`, what came in under a cent is left out: anyone can send that, to fill the list. */
const DUST_UNDER_UNITS = 10_000;

/** The shape `handleSettlements` reads out of `base_settlement_event`. */
export interface SettlementEventRow {
    block_number: number;
    tx_hash: string;
    log_index: number;
    sender_address: string;
    recipient_address: string;
    amount_units: string;
    fee_units: string;
    trade_ref: string;
    settled_at: number;
    discovered_at: number;
    block_made_at: number | null;
    missing_since: number | null;
}

/**
 * Map one stored Settled event to its wire row, from the point of view of
 * `myWalletAddress`.
 *
 * Extracted from handleSettlements purely so the arithmetic and the
 * direction call are unit-testable: the handler itself is bound to the
 * module-level `db` and `getLocalMemberPubkey()` and takes no injection
 * point.
 *
 * NET IS DERIVED IN BASE UNITS, NEVER FROM THE FORMATTED STRINGS.
 * `formatUsdcUnits` truncates six decimals to two, so a sub-cent fee
 * formats to "0.00" — subtracting formatted values would silently return
 * the gross unchanged. BigInt subtraction of the stored units is exact.
 *
 * Both addresses are compared lowercased at the source: wallets via
 * listActiveBaseWallets (base/store.ts:44), event addresses at insert
 * (base/store.ts:232-233).
 */
export function toSettlementRow(r: SettlementEventRow, myWalletAddress: string): SettlementRow {
    const amountUnits = BigInt(r.amount_units);
    const feeUnits = BigInt(r.fee_units);
    const netUnits = amountUnits - feeUnits;
    return {
        block_number: r.block_number,
        tx_hash: r.tx_hash,
        log_index: r.log_index,
        sender_address: r.sender_address,
        recipient_address: r.recipient_address,
        amount_units_raw: r.amount_units,
        fee_units_raw: r.fee_units,
        net_units_raw: netUnits.toString(),
        amount_human: formatUsdcUnits(amountUnits, 6),
        fee_human: formatUsdcUnits(feeUnits, 6),
        trade_ref: r.trade_ref,
        settled_at: r.settled_at,
        discovered_at: r.discovered_at,
        block_made_at: r.block_made_at,
        missing_since: r.missing_since,
        direction: r.sender_address === myWalletAddress ? "sent" : "received",
    };
}

export function handleSettlements(req: IncomingMessage, res: ServerResponse): void {
    const member = getLocalMemberPubkey();
    if (!member) return jsonError(res, 503, "node_not_ready");
    const wallets = listActiveBaseWallets();
    const mine = wallets.find((w) => w.memberPubkey === member);
    if (!mine) {
        const response: SettlementsResponse = { settlements: [], next_before_block: null };
        res.writeHead(200, JSON_CT);
        res.end(JSON.stringify(response));
        return;
    }

    const url = new URL(req.url ?? "/", "http://" + (req.headers.host ?? "localhost"));
    const limit = Math.min(
        SETTLEMENTS_MAX_PAGE_SIZE,
        Number(url.searchParams.get("limit") ?? SETTLEMENTS_PAGE_SIZE),
    );
    const beforeBlock = url.searchParams.get("before_block");
    const cursorBlock = beforeBlock ? Number(beforeBlock) : Number.MAX_SAFE_INTEGER;
    // Of the last block before `before_block`, only what is below this one: a page can end inside a block.
    const cursorLog = Number(url.searchParams.get("before_log_index") ?? Number.MAX_SAFE_INTEGER);
    const leastIn = url.searchParams.has("without_dust") ? DUST_UNDER_UNITS : 0;

    const rows = db
        .prepare(
            "SELECT block_number, tx_hash, log_index, sender_address, recipient_address, " +
                "amount_units, fee_units, trade_ref, settled_at, discovered_at, block_made_at, missing_since " +
                "FROM base_settlement_event e " +
                "WHERE (sender_address = ? OR recipient_address = ?) " +
                "  AND block_number < ? AND NOT (block_number = ? AND log_index >= ?) " +
                "  AND (sender_address = ? OR CAST(amount_units AS INTEGER) >= ?) AND " + ONE_ROW_PER_PAYMENT + " " +
                "ORDER BY block_number DESC, log_index DESC " +
                "LIMIT ?",
        )
        .all(mine.walletAddress, mine.walletAddress, cursorBlock, cursorBlock - 1, cursorLog, mine.walletAddress, leastIn, limit + 1) as SettlementEventRow[];

    const hasMore = rows.length > limit;
    const visible = hasMore ? rows.slice(0, limit) : rows;

    const notes = notesFor(mine.walletAddress, visible.filter((r) => r.sender_address === mine.walletAddress).map((r) => r.trade_ref));
    const settlements: SettlementRow[] = visible.map((r) => {
        const row = toSettlementRow(r, mine.walletAddress);
        const note = row.direction === "sent" ? notes.get(r.trade_ref) : undefined;
        return note === undefined ? row : { ...row, note };
    });

    const response: SettlementsResponse = {
        settlements,
        next_before_block: hasMore ? visible[visible.length - 1].block_number : null,
    };
    res.writeHead(200, JSON_CT);
    res.end(JSON.stringify(response));
}
