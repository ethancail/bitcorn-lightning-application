// The BitCorn wallet, from the node's side: whether this node offers it, the
// ticket its page passes on so that BitCorn pays, and the payments asked of it.
//
// OFF unless BITCORN_WALLET_URL is set (config/env.ts), and always off on the
// treasury, whose page stays with MetaMask, and while this node doesn't know yet
// whether it is the treasury. Off, every route here answers 404, and on a node
// that never had it on no other route's answer changes. docs/API.md says what
// stays on one that had.
//
// THE MEMBERSHIP TOKEN STAYS IN THE NODE. The page is plain HTTP and this API has
// no login, so whatever the page can read, any device on the member's network
// can. The node hands its token to the wallet's own server over HTTPS and gets a
// ticket back: good for an hour, a few tries, and one wallet, the linked one. The
// caller never picks that wallet. wallet/SECURITY.md says what a stolen ticket does.

import type { IncomingMessage, ServerResponse } from "http";
import { createPublicClient, http, size, type Hex } from "viem";
import { db } from "../db";
import { ENV } from "../config/env";
import { getNodeInfo } from "../api/read";
import { getSyncPlace, listActiveBaseWallets, ONE_ROW_PER_PAYMENT } from "../base/store";
import { tokenRefreshMayRecover, treasuryTurnedUsDown, workerFetch } from "../lib/workerFetch";
import { resolveSiweChain, siweRpcUrl } from "./siwe";
import type { AskedPayment, AskedPaymentsResponse, PaymentEnded, PaymentRequest, TicketRequest, TicketResponse, WalletKind, WalletRegisterRequest, WalletStatusResponse, WentPayment } from "./types";

type Row = {
    trade_ref: string;
    wallet_address: string;
    recipient_address: string;
    amount_units: string;
    note: string | null;
    /** The first time. */
    asked_at: number;
    state: "maybe" | "sent" | "not_sent" | "dismissed" | "noted";
    /** The last request to the wallet for it. */
    attempt: string | null;
    tx_hash: string | null;
};
type Asked = Pick<Row, "trade_ref" | "recipient_address" | "amount_units"> & { /** undefined: nothing said about it. */ note: string | null | undefined };

/** The node waits this long for a ticket; the member is watching the wallet open. */
const TICKET_TIMEOUT_MS = 8_000;
const NOTE_MAX = 120;
/** "Sent" is somebody's word, and it comes after the payment went. When this node's list is whole this far past it and doesn't have the payment, it isn't believed any more. The ten minutes are for a wrong clock. */
const BELIEVED_MS = 10 * 60_000;

/** The indexer has this payment: that settles it, whoever says what. */
const SETTLED = "EXISTS (SELECT 1 FROM base_settlement_event e WHERE e.trade_ref = p.trade_ref AND e.sender_address = p.wallet_address)";
/**
 * Nobody knows how it ended: nobody has said, or somebody said "sent" and the chain doesn't have it. The second takes the list being whole up to ten minutes past the
 * "sent": @wholeTo (listIsWholeTo, below), by the network's clock.
 */
const OPEN = `(p.state = 'maybe' OR (p.state = 'sent' AND p.told_at < @wholeTo - ${BELIEVED_MS}))`;

/**
 * How long a payment that went from another wallet of this member's is told of. The page then asks before the same bill is paid with the wallet linked now. Four weeks: a
 * bill that somebody comes back to is paid by then, and the same amount for the next month, which is another bill, isn't asked about.
 * They count from when it went: when the indexer read it, or somebody said so. A payment tried again keeps the time of its first try, which can be long before.
 */
const TOLD_FOR_MS = 28 * 24 * 60 * 60_000;
/**
 * The wallets that have been this member's on this node. The indexer keeps every member's payments (base/sync.ts), so a sender has to be known as ours: this node reads the
 * balance of the linked wallet only, and keeps the last one of each; and a payment is only written down for the wallet that is linked then.
 */
const OURS = "(SELECT wallet_address FROM base_usdc_balance_cache UNION SELECT wallet_address FROM stablecoin_payment)";

/** The newest block up to which the list was whole and whose time we know, in ms. `tried`: the last one whose time was asked for. */
let known = { chain: 0, block: 0, at: 0, tried: 0 };
/** Two plain reads at once, and the page waits for them. */
const BLOCK_TIMEOUT_MS = 4_000;
/** The page calls a payment missing from the list only by a block that was made more than 85 minutes after it was asked for (tradeRef.ts in the web app). Before that no time is of use to it. */
const IN_DOUBT_MS = 85 * 60_000;
/**
 * Up to when this node's list of settled payments is whole: when the block was made up to which the indexer has read everything twice (`complete_to`, docs/API.md, "How
 * far the settlement history has been read"). A payment can be missing from what it has read once, seconds after the blocks were made. The Worker gives the
 * time only of a block with a payment in it, so this node asks the network itself, where it also checks a link (siweRpcUrl): BASE_RPC_URL, or Base's public node, which answers this on the main network too.
 * It is asked with the block which network it is. The same block number was made 104 days later on the test network than on the main one, so a BASE_RPC_URL left over from
 * the other network would call every list whole at once. Any other network, or no answer to that, is no answer.
 *
 * Only asked while a "sent" is old enough to be doubted and this doesn't settle it yet, or a payment is in doubt for so long that the page may call it missing (`madeAt`); and
 * once for each block: about every half hour. No answer: the time known before, or 0. A "sent" is then believed for longer, and nothing can call that payment unsent.
 */
async function listIsWholeTo(): Promise<number> {
    const place = getSyncPlace();
    // A place kept from another network, until the first run on this one, says nothing.
    const block = place.chainId === ENV.baseChainId ? place.completeTo : 0;
    // Another network, or the indexer was put back.
    if (known.chain !== ENV.baseChainId || known.block > block) known = { chain: ENV.baseChainId, block: 0, at: 0, tried: 0 };
    const chain = resolveSiweChain(ENV.baseChainId);
    if (!chain || !block || known.tried === block) return known.at;
    const unsettled = db.prepare(`SELECT 1 FROM stablecoin_payment p WHERE p.chain_id = @chain AND NOT ${SETTLED}
        AND ((p.state = 'sent' AND p.told_at < @old AND p.told_at >= @known) OR (p.state = 'maybe' AND p.asked_at < @doubted)) LIMIT 1`)
        .get({ chain: ENV.baseChainId, old: Date.now() - BELIEVED_MS, known: known.at - BELIEVED_MS, doubted: Date.now() - IN_DOUBT_MS });
    if (!unsettled) return known.at;
    known.tried = block;
    try {
        const network = createPublicClient({ chain, transport: http(siweRpcUrl(chain, ENV.baseRpcUrl), { retryCount: 0, timeout: BLOCK_TIMEOUT_MS }) });
        const [is, { timestamp }] = await Promise.all([network.getChainId(), network.getBlock({ blockNumber: BigInt(block) })]);
        if (is !== chain.id) {
            console.warn(`[bitcorn-wallet] BASE_RPC_URL leads to network ${is}, and this node is on ${chain.id}: its block times aren't used`);
            return known.at;
        }
        if (known.tried === block) Object.assign(known, { block, at: Number(timestamp) * 1000 });
    } catch {
        // Not its words: they can name the address, which can hold a key.
        console.warn(`[bitcorn-wallet] the network didn't say when block ${block} was made, so a payment that was said to be sent stays "sent"`);
    }
    return known.at;
}

/**
 * When the network made that block, for the page, which goes by it before it calls a payment missing: a member's browser can be cut off from the network's public node, by an
 * ad blocker for the whole house for instance, and would then never know. undefined: not known here, or not yet. Nobody waits for it: the page asks again in 15 seconds.
 */
export function madeAt(block: number): number | undefined {
    if (!bitcornWalletUrl()) return undefined;
    void listIsWholeTo().catch(() => {});
    return known.chain === ENV.baseChainId && known.block === block ? known.at : undefined;
}

/** Base's main network, the only one Coinbase sells on. */
export const BASE_MAINNET = 8453;

const localPubkey = () => getNodeInfo()?.pubkey?.toLowerCase() ?? null;

/** The wallet page this node offers its member, or null: not set, or this is the treasury, or nobody can tell yet whether it is. */
export function bitcornWalletUrl(): string | null {
    const [me, treasury] = [localPubkey(), ENV.treasuryPubkey];
    return !me || !treasury || me === treasury ? null : ENV.bitcornWalletUrl;
}

/** What to remember a newly linked wallet as. A plain key's signature is never the BitCorn wallet's, whatever the page says. */
export function linkedKind(claimed: unknown, signature: string): WalletKind {
    return bitcornWalletUrl() !== null && claimed === "bitcorn" && size(signature as Hex) !== 65 ? "bitcorn" : "other";
}

/** With the network it is on, where this wallet is offered. Off, the network stays unknown, and the link holds whatever network the node is on, as it always has. */
export function setLinkedKind(member: string, kind: WalletKind): void {
    db.prepare("UPDATE member_base_wallet SET kind = ?, chain_id = ? WHERE member_pubkey = ?").run(kind, bitcornWalletUrl() ? ENV.baseChainId : null, member);
}

/**
 * A link from the BitCorn wallet: the wallet that is linked instead of the one the member was asked about, or null when
 * nothing stands in the way. That window asks "replace it?" with both addresses, but only about what was linked when it opened.
 */
export function linkedSince(body: Pick<WalletRegisterRequest, "kind" | "replaces">, walletAddress: string): string | null {
    if (!bitcornWalletUrl() || body.kind !== "bitcorn") return null;
    const now = linkedWallet();
    const told = typeof body.replaces === "string" ? body.replaces.toLowerCase() : null;
    return now && now !== walletAddress && now !== told ? now : null;
}

/** What GET /wallet adds when this node offers the BitCorn wallet. When it doesn't: nothing at all, but for a member who still has one from before. */
export function walletStatusExtras(member: string): Pick<WalletStatusResponse, "bitcorn_wallet_url" | "wallet_kind" | "test_network"> {
    const url = bitcornWalletUrl();
    // Off, but a BitCorn wallet is still the last one this member linked: there can be money in it that this page can't open any more, and it says where to go.
    if (!url) return leftWallet(member) ? { wallet_kind: "bitcorn" } : {};
    const row = linkedWallet() && db.prepare("SELECT kind FROM member_base_wallet WHERE member_pubkey = ?").get(member) as { kind: WalletKind };
    return { bitcorn_wallet_url: url, wallet_kind: row ? row.kind : null, test_network: ENV.baseChainId !== BASE_MAINNET };
}

/** Linked or since unlinked, on this node's network. Another wallet linked after it takes its row, and then nobody knows here any more. */
const leftWallet = (member: string): boolean =>
    db.prepare("SELECT 1 FROM member_base_wallet WHERE member_pubkey = ? AND kind = 'bitcorn' AND chain_id = ?").get(member, ENV.baseChainId) !== undefined;

function linkedWallet(): string | null {
    const member = localPubkey();
    return (member && listActiveBaseWallets().find((w) => w.memberPubkey === member)?.walletAddress) || null;
}

function answer(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
}
const refuse = (res: ServerResponse, status: number, code: string, detail: string) => answer(res, status, { error: code, detail });

const isHash = (x: unknown): x is string => typeof x === "string" && /^0x[0-9a-f]{64}$/.test(x);

const isAttempt = (x: unknown): x is string => typeof x === "string" && /^[\w-]{1,64}$/.test(x);

/** The payment as asked, checked, or null. */
function readPayment(body: Partial<PaymentRequest> | null | undefined): Asked | null {
    const { trade_ref, recipient_address, amount_units, note } = body ?? {};
    const recipient = typeof recipient_address === "string" ? recipient_address.toLowerCase() : "";
    // An empty reference is nobody's: two payments would share it.
    if (!isHash(trade_ref) || /^0x0+$/.test(trade_ref) || !/^0x[0-9a-f]{40}$/.test(recipient)) return null;
    if (typeof amount_units !== "string" || !/^[1-9]\d{0,17}$/.test(amount_units)) return null;
    if (note !== undefined && note !== null && (typeof note !== "string" || note.length > NOTE_MAX)) return null;
    return { trade_ref, recipient_address: recipient, amount_units, note: note === undefined ? undefined : note?.trim() || null };
}

/**
 * Write a payment down before any wallet is asked for it. The same one again is
 * the same row, first asked for when it was. False: that reference is another payment's.
 */
export function writeDown(p: Asked, wallet: string, state: "maybe" | "noted", attempt: string | null = null, now = Date.now()): boolean {
    // Asked again after a certain no, it may leave after all. After "sent" that stays.
    // The note is the last one given before the indexer had the payment, or before somebody said that it went. MetaMask can be asked again with another,
    // and when the first try went after all, the payment has the newer one: both tries carry the same reference, so nothing tells them apart.
    return db.prepare(
        `INSERT INTO stablecoin_payment AS p (trade_ref, chain_id, wallet_address, recipient_address, amount_units, note, asked_at, state, attempt)
         VALUES (@trade_ref, @chain, @wallet, @recipient_address, @amount_units, @note, @now, @state, @attempt)
         ON CONFLICT (trade_ref) DO UPDATE SET
             attempt = CASE excluded.state WHEN 'noted' THEN p.attempt ELSE excluded.attempt END,
             note = CASE WHEN @saysNote = 0 OR p.state = 'sent' OR ${SETTLED} THEN p.note ELSE excluded.note END,
             state = CASE WHEN p.state = 'sent' OR (p.state = 'maybe' AND excluded.state = 'noted') THEN p.state ELSE excluded.state END
         WHERE p.wallet_address = excluded.wallet_address AND p.recipient_address = excluded.recipient_address AND p.amount_units = excluded.amount_units
             AND p.chain_id = excluded.chain_id`,
    ).run({ ...p, note: p.note ?? null, saysNote: p.note === undefined ? 0 : 1, chain: ENV.baseChainId, wallet, state, attempt, now }).changes === 1;
}

/** The member's token in, a ticket out. The token goes to the wallet's own server and nowhere else. */
async function getTicket(url: string, wallet: string | null): Promise<TicketResponse> {
    let res: Response;
    try {
        res = await workerFetch("/ticket", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ wallet }),
            redirect: "error",
            signal: AbortSignal.timeout(TICKET_TIMEOUT_MS),
        }, url);
    } catch {
        return { ticket: null, why: "unreachable" };
    }
    const body = (await res.json().catch(() => null)) as { ticket?: unknown; error?: unknown } | null;
    if (res.ok && typeof body?.ticket === "string") return { ticket: body.ticket };
    // Only the treasury's own word is about the member: a token without full scope, or none given to this node at all.
    if ((res.status === 403 && body?.error === "scope_insufficient") || (res.status === 401 && treasuryTurnedUsDown())) return { ticket: null, why: "not_a_member" };
    if (res.status === 429) return { ticket: null, why: "limit" };
    // The treasury gave this node a token, and the wallet's server can't read it. That is BitCorn's to put right.
    if (body?.error === "service_unconfigured" || (res.status === 401 && typeof body?.error === "string" && NOT_READ.has(body.error) && !tokenRefreshMayRecover())) {
        if (Date.now() - toldOfKeyAt > LOG_AGAIN_MS) {
            toldOfKeyAt = Date.now();
            console.error(`[bitcorn-wallet] the wallet's server can't check this node's membership token (${res.status} ${body.error}): its SUBSCRIPTION_PUBLIC_KEY is missing or wrong. BitCorn has to fix that; the membership is not the problem`);
        }
        return { ticket: null, why: "not_set_up" };
    }
    return { ticket: null, why: "unreachable" };
}
/** When that was last logged: anything on the member's network can ask again and again. */
const LOG_AGAIN_MS = 10 * 60_000;
let toldOfKeyAt = 0;
/** What the wallet's server says about a token of the treasury's own when it has the wrong key. */
const NOT_READ = new Set(["bad_signature", "malformed", "bad_issuer", "bad_subject"]);

// POST /api/stablecoin/wallet/ticket: just before the page asks the BitCorn wallet
// for something BitCorn pays for. A payment is written down here first.
export async function handleTicket(body: TicketRequest | null, res: ServerResponse): Promise<void> {
    const url = bitcornWalletUrl();
    if (!url) return refuse(res, 404, "wallet_off", "the BitCorn wallet is not turned on for this node");
    if (body?.for === "new_wallet") return answer(res, 200, await getTicket(url, null));
    if (body?.for !== "linked_wallet" && body?.for !== "payment") return refuse(res, 400, "invalid_body", "for must be new_wallet, linked_wallet or payment");
    let wallet = linkedWallet();
    if (body.for === "payment") {
        const payment = readPayment(body.payment);
        if (!payment || (body.attempt !== undefined && !isAttempt(body.attempt))) return refuse(res, 400, "invalid_payment", "trade_ref, recipient_address and amount_units are required");
        // One that was asked of a wallet linked earlier stays that wallet's. It can still say what became of it, but nothing more is paid for there.
        const before = db.prepare("SELECT wallet_address FROM stablecoin_payment WHERE trade_ref = ?").get(payment.trade_ref) as Pick<Row, "wallet_address"> | undefined;
        const from = before?.wallet_address ?? wallet;
        if (from && !writeDown(payment, from, "maybe", body.attempt ?? null)) return refuse(res, 409, "reference_used", "another payment has this trade_ref");
        if (from && from !== wallet) return answer(res, 200, { ticket: null, why: "other_wallet" } satisfies TicketResponse);
        wallet = from;
    }
    if (!wallet) return refuse(res, 404, "no_wallet", "link a wallet first");
    return answer(res, 200, await getTicket(url, wallet));
}

// POST /api/stablecoin/payments/note: a payment by another wallet, for its note.
export function handlePaymentNote(body: PaymentRequest | null, res: ServerResponse): void {
    if (!bitcornWalletUrl()) return refuse(res, 404, "wallet_off", "the BitCorn wallet is not turned on for this node");
    const wallet = linkedWallet();
    const payment = readPayment(body);
    if (!wallet || !payment) return refuse(res, 400, "invalid_payment", "a linked wallet, trade_ref, recipient_address and amount_units are required");
    if (!writeDown(payment, wallet, "noted")) return refuse(res, 409, "reference_used", "another payment has this trade_ref");
    res.writeHead(204);
    res.end();
}

// POST /api/stablecoin/payments/ended: how a payment that may have left turned out.
export async function handlePaymentEnded(body: Partial<Record<"trade_ref" | "state" | "tx_hash" | "attempt", unknown>> | null, res: ServerResponse): Promise<void> {
    if (!bitcornWalletUrl()) return refuse(res, 404, "wallet_off", "the BitCorn wallet is not turned on for this node");
    const { trade_ref, state, tx_hash, attempt } = body ?? {};
    const known = state === "sent" ? isHash(tx_hash) : tx_hash === undefined && (state === "dismissed" || (state === "not_sent" && isAttempt(attempt)));
    if (!isHash(trade_ref) || !known) return refuse(res, 400, "invalid_body", "trade_ref, and state not_sent with its attempt, dismissed, or sent with its tx_hash");
    // "Sent" can follow a no that was given too soon, and a later transaction takes the place of an earlier one: the chain has
    // the last word (SETTLED). A no counts only from the last request for this payment. Neither it nor "dismissed" undoes a
    // "sent" that is still believed.
    const may = {
        sent: "p.state <> 'noted'",
        not_sent: `p.attempt = @attempt AND ${OPEN}`,
        dismissed: OPEN,
    }[state as PaymentEnded["state"]];
    const wholeTo = state === "sent" ? {} : { wholeTo: await listIsWholeTo() };
    db.prepare(`UPDATE stablecoin_payment AS p SET state = @state, tx_hash = @tx, told_at = @now WHERE p.trade_ref = @trade_ref AND ${may}`)
        .run({ trade_ref, state, tx: state === "sent" ? tx_hash : null, now: Date.now(), ...wholeTo, ...(state === "not_sent" ? { attempt } : {}) });
    res.writeHead(204);
    res.end();
}

// GET /api/stablecoin/payments/asked: payments that left, or may have, and that the
// indexer hasn't seen yet. Every browser gets the same list. One that may have left is
// in it whichever wallet it was asked of: linking another doesn't settle it. The
// newest 100 of each wallet: payments made up for the linked one, which any device on
// the member's network can post, can't push another wallet's off the list.
export async function handleAskedPayments(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!bitcornWalletUrl()) return refuse(res, 404, "wallet_off", "the BitCorn wallet is not turned on for this node");
    const rows = db.prepare(
        `SELECT * FROM (SELECT p.*, ${OPEN} AS open, ROW_NUMBER() OVER (PARTITION BY p.wallet_address ORDER BY p.asked_at DESC) AS nth FROM stablecoin_payment p
         WHERE p.state IN ('maybe', 'sent') AND p.chain_id = @chain AND (p.wallet_address = @wallet OR ${OPEN}) AND NOT ${SETTLED})
         WHERE nth <= 100 ORDER BY asked_at DESC`,
    ).all({ chain: ENV.baseChainId, wallet: linkedWallet() ?? "", wholeTo: await listIsWholeTo() }) as (Row & { open: 0 | 1 })[];
    const payments = rows.map((r): AskedPayment => ({
        trade_ref: r.trade_ref, wallet_address: r.wallet_address, recipient_address: r.recipient_address, amount_units_raw: r.amount_units, note: r.note,
        asked_at: r.asked_at, state: r.open ? "maybe" : "sent", tx_hash: r.open ? null : r.tx_hash,
    }));
    answer(res, 200, { payments, went: wentElsewhere() } satisfies AskedPaymentsResponse);
}

/** Payments on this node's network that went from a wallet of this member's that isn't the linked one: those the indexer has, whatever was said of them, and those the wallet said went and that aren't doubted (`OPEN` ones are in the other list). */
function wentElsewhere(): WentPayment[] {
    const at = { chain: ENV.baseChainId, wallet: linkedWallet() ?? "", since: Date.now() - TOLD_FOR_MS, wholeTo: known.at };
    return db.prepare(
        `SELECT e.trade_ref, e.sender_address AS wallet_address, e.recipient_address, e.amount_units AS amount_units_raw, p.note, p.asked_at, COALESCE(e.block_made_at, e.discovered_at) AS seen_at, e.tx_hash,
                CASE WHEN p.state IS NULL OR p.state = 'noted' THEN 'other' ELSE 'bitcorn' END AS by, 1 AS indexed, e.block_number AS place
         FROM base_settlement_event e LEFT JOIN stablecoin_payment p ON p.trade_ref = e.trade_ref AND p.wallet_address = e.sender_address AND p.chain_id = @chain
         WHERE e.sender_address <> @wallet AND e.sender_address IN ${OURS} AND MAX(COALESCE(p.asked_at, 0), e.discovered_at) > @since
             AND (e.chain_id IS NULL OR e.chain_id = @chain) AND ${ONE_ROW_PER_PAYMENT}
         UNION ALL
         SELECT p.trade_ref, p.wallet_address, p.recipient_address, p.amount_units, p.note, p.asked_at, NULL, p.tx_hash, 'bitcorn', 0, -1
         FROM stablecoin_payment p
         WHERE p.state = 'sent' AND p.chain_id = @chain AND p.wallet_address <> @wallet AND MAX(p.asked_at, COALESCE(p.told_at, 0)) > @since AND NOT ${OPEN} AND NOT ${SETTLED}
         ORDER BY place DESC LIMIT 100`,
    ).all(at).map((row) => { const { place: _, indexed, ...went } = row as Omit<WentPayment, "indexed"> & { place: number; indexed: 0 | 1 }; return { ...went, indexed: indexed === 1 }; });
}

/** The member's own notes, by reference. They are on this node only, and shown only where this wallet is on. */
export function notesFor(wallet: string, tradeRefs: string[]): Map<string, string> {
    if (!bitcornWalletUrl()) return new Map();
    const read = db.prepare("SELECT note FROM stablecoin_payment WHERE trade_ref = ? AND wallet_address = ? AND note IS NOT NULL");
    return new Map(tradeRefs.flatMap((ref): [string, string][] => {
        const row = read.get(ref, wallet) as { note: string } | undefined;
        return row ? [[ref, row.note]] : [];
    }));
}
