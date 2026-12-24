// The BitCorn wallet, from the node's side: whether this node offers it, the
// ticket its page passes on so that BitCorn pays, and the payments asked of it.
//
// OFF unless BITCORN_WALLET_URL is set (config/env.ts), and always off on the
// treasury, whose page stays with MetaMask. Off, every route here answers 404
// and no other route's answer changes.
//
// THE MEMBERSHIP TOKEN STAYS IN THE NODE. The page is plain HTTP and this API has
// no login, so whatever the page can read, any device on the member's network
// can. The node hands its token to the wallet's own server over HTTPS and gets a
// ticket back: good for an hour, a few tries, and one wallet, the linked one. The
// caller never picks that wallet. wallet/SECURITY.md says what a stolen ticket does.

import type { IncomingMessage, ServerResponse } from "http";
import { size, type Hex } from "viem";
import { db } from "../db";
import { ENV } from "../config/env";
import { getNodeInfo } from "../api/read";
import { listActiveBaseWallets } from "../base/store";
import { tokenRefreshMayRecover, workerFetch } from "../lib/workerFetch";
import type { AskedPayment, AskedPaymentsResponse, PaymentRequest, TicketRequest, TicketResponse, WalletKind } from "./types";

type Row = {
    trade_ref: string;
    wallet_address: string;
    recipient_address: string;
    amount_units: string;
    note: string | null;
    asked_at: number;
    state: "maybe" | "sent" | "not_sent" | "dismissed" | "noted";
    tx_hash: string | null;
};

/** The node waits this long for a ticket; the member is watching the wallet open. */
const TICKET_TIMEOUT_MS = 8_000;
const NOTE_MAX = 120;

const localPubkey = () => getNodeInfo()?.pubkey?.toLowerCase() ?? null;

/** The wallet page this node offers its member, or null: not set, or this is the treasury. */
export function bitcornWalletUrl(): string | null {
    return localPubkey() === ENV.treasuryPubkey.toLowerCase() ? null : ENV.bitcornWalletUrl;
}

/** What to remember a newly linked wallet as. A plain key's signature is never the BitCorn wallet's, whatever the page says. */
export function linkedKind(claimed: unknown, signature: string): WalletKind {
    return bitcornWalletUrl() !== null && claimed === "bitcorn" && size(signature as Hex) !== 65 ? "bitcorn" : "other";
}

export function setLinkedKind(member: string, kind: WalletKind): void {
    db.prepare("UPDATE member_base_wallet SET kind = ? WHERE member_pubkey = ?").run(kind, member);
}

/** What GET /wallet adds when this node offers the BitCorn wallet. Nothing at all when it doesn't. */
export function walletStatusExtras(member: string): { bitcorn_wallet_url?: string; wallet_kind?: WalletKind | null } {
    const url = bitcornWalletUrl();
    if (!url) return {};
    const row = db.prepare("SELECT kind FROM member_base_wallet WHERE member_pubkey = ? AND is_active = 1").get(member) as { kind: WalletKind } | undefined;
    return { bitcorn_wallet_url: url, wallet_kind: row?.kind ?? null };
}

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

/** The payment as asked, checked, or null. */
function readPayment(body: Partial<PaymentRequest> | null | undefined): Pick<Row, "trade_ref" | "recipient_address" | "amount_units" | "note"> | null {
    const { trade_ref, recipient_address, amount_units, note } = body ?? {};
    const recipient = typeof recipient_address === "string" ? recipient_address.toLowerCase() : "";
    // An empty reference is nobody's: two payments would share it.
    if (!isHash(trade_ref) || /^0x0+$/.test(trade_ref) || !/^0x[0-9a-f]{40}$/.test(recipient)) return null;
    if (typeof amount_units !== "string" || !/^[1-9]\d{0,17}$/.test(amount_units)) return null;
    if (note !== undefined && note !== null && (typeof note !== "string" || note.length > NOTE_MAX)) return null;
    return { trade_ref, recipient_address: recipient, amount_units, note: note?.trim() || null };
}

/**
 * Write a payment down before any wallet is asked for it. The same one again is
 * the same row. False: that reference is another payment's.
 */
export function writeDown(p: Pick<Row, "trade_ref" | "recipient_address" | "amount_units" | "note">, wallet: string, state: "maybe" | "noted", now = Date.now()): boolean {
    // Asked again after a certain no, it may leave after all. After "sent" nothing changes.
    return db.prepare(
        `INSERT INTO stablecoin_payment (trade_ref, wallet_address, recipient_address, amount_units, note, asked_at, state)
         VALUES (@trade_ref, @wallet, @recipient_address, @amount_units, @note, @now, @state)
         ON CONFLICT (trade_ref) DO UPDATE SET asked_at = excluded.asked_at, state = CASE state WHEN 'sent' THEN 'sent' ELSE excluded.state END
         WHERE wallet_address = excluded.wallet_address AND recipient_address = excluded.recipient_address AND amount_units = excluded.amount_units`,
    ).run({ ...p, wallet, state, now }).changes === 1;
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
    const body = (await res.json().catch(() => null)) as { ticket?: unknown } | null;
    if (res.ok && typeof body?.ticket === "string") return { ticket: body.ticket };
    if (res.status === 403 || (res.status === 401 && !tokenRefreshMayRecover())) return { ticket: null, why: "not_a_member" };
    return { ticket: null, why: res.status === 429 ? "limit" : "unreachable" };
}

// POST /api/stablecoin/wallet/ticket: just before the page asks the BitCorn wallet
// for something BitCorn pays for. A payment is written down here first.
export async function handleTicket(body: TicketRequest | null, res: ServerResponse): Promise<void> {
    const url = bitcornWalletUrl();
    if (!url) return refuse(res, 404, "wallet_off", "the BitCorn wallet is not turned on for this node");
    if (body?.for === "new_wallet") return answer(res, 200, await getTicket(url, null));
    if (body?.for !== "linked_wallet" && body?.for !== "payment") return refuse(res, 400, "invalid_body", "for must be new_wallet, linked_wallet or payment");
    const wallet = linkedWallet();
    if (!wallet) return refuse(res, 404, "no_wallet", "link a wallet first");
    if (body.for === "payment") {
        const payment = readPayment(body.payment);
        if (!payment) return refuse(res, 400, "invalid_payment", "trade_ref, recipient_address and amount_units are required");
        if (!writeDown(payment, wallet, "maybe")) return refuse(res, 409, "reference_used", "another payment has this trade_ref");
    }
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
export function handlePaymentEnded(body: { trade_ref?: unknown; state?: unknown; tx_hash?: unknown } | null, res: ServerResponse): void {
    if (!bitcornWalletUrl()) return refuse(res, 404, "wallet_off", "the BitCorn wallet is not turned on for this node");
    const { trade_ref, state, tx_hash } = body ?? {};
    const known = state === "not_sent" || state === "dismissed" ? tx_hash === undefined : state === "sent" && isHash(tx_hash);
    if (!isHash(trade_ref) || !known) return refuse(res, 400, "invalid_body", "trade_ref, and state not_sent, dismissed, or sent with its tx_hash");
    // What went is never taken back, and "sent" can still follow a no that was given too soon.
    db.prepare(`UPDATE stablecoin_payment SET state = ?, tx_hash = ? WHERE trade_ref = ? AND state IN ('maybe'${state === "sent" ? ", 'not_sent', 'dismissed'" : ""})`)
        .run(state, state === "sent" ? tx_hash : null, trade_ref);
    res.writeHead(204);
    res.end();
}

// GET /api/stablecoin/payments/asked: payments from the linked wallet that left, or
// may have, and that the indexer hasn't seen yet. Every browser gets the same list.
export function handleAskedPayments(_req: IncomingMessage, res: ServerResponse): void {
    if (!bitcornWalletUrl()) return refuse(res, 404, "wallet_off", "the BitCorn wallet is not turned on for this node");
    const rows = db.prepare(
        `SELECT p.* FROM stablecoin_payment p
         WHERE p.wallet_address = ? AND p.state IN ('maybe', 'sent')
           AND NOT EXISTS (SELECT 1 FROM base_settlement_event e WHERE e.trade_ref = p.trade_ref AND e.sender_address = p.wallet_address)
         ORDER BY p.asked_at DESC LIMIT 100`,
    ).all(linkedWallet() ?? "") as Row[];
    const payments = rows.map((r): AskedPayment => ({
        trade_ref: r.trade_ref, recipient_address: r.recipient_address, amount_units_raw: r.amount_units, note: r.note,
        asked_at: r.asked_at, state: r.state as AskedPayment["state"], tx_hash: r.tx_hash,
    }));
    answer(res, 200, { payments } satisfies AskedPaymentsResponse);
}

/** The member's own notes, by reference. They are on this node only. */
export function notesFor(wallet: string, tradeRefs: string[]): Map<string, string> {
    const read = db.prepare("SELECT note FROM stablecoin_payment WHERE trade_ref = ? AND wallet_address = ? AND note IS NOT NULL");
    return new Map(tradeRefs.flatMap((ref): [string, string][] => {
        const row = read.get(ref, wallet) as { note: string } | undefined;
        return row ? [[ref, row.note]] : [];
    }));
}
