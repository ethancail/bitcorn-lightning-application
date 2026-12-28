// What a member's node may say about its own membership while BitCorn gives no
// answer at all: from the last status that passed the signature check, and from
// what this node sent itself.
//
// ⚠ A member who has paid must never be asked to pay again, and while BitCorn is
// away nobody can tell this node that a payment counted. So the address shows only
// when everything below holds, and any doubt withholds it:
//
//   - BitCorn gave no answer (memberStatusClient.ts, `no_answer`). Its "I'm still
//     looking for payments" is an answer.
//   - Its last word was the checked answer. If it said anything else since, "I'm
//     still looking for payments" above all, it may have found one of this member's.
//   - It has been silent for ten minutes. A restart takes less, and is when a
//     payment made just before it isn't counted yet.
//   - The last checked answer is at most a week old. A node that was off for longer
//     can't know what happened meanwhile, nor today's price.
//   - By that answer the membership had been paid for once and has run out.
//   - This node would pay that price to that address (payTargetRefusal).
//   - Nothing left this node's wallet for that address since the last payment that
//     counted: no send marker, and no transaction, which also catches one sent
//     with the Lightning app on the same Umbrel.
//
// A payment from a wallet elsewhere can't be seen. The panel says so in words, and
// shows the address only to someone who says they haven't paid.
//
// It is for display. No payment this node makes reads it.

import type Database from "better-sqlite3";
import { getCurrentPin } from "./depositAddressPin";
import { parseStatusForPayment, payTargetRefusal } from "./payFromNode";
import { pendingPaymentOf } from "./pendingPayment";
import { SUBSCRIPTION_PRICE_CAP_SATS } from "./priceCap";

export const SILENT_BEFORE_ADDRESS_MS = 10 * 60 * 1000;
export const LAST_STATUS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

interface LastStatusRow {
  current_tier: string;
  paid_through: number;
  price_sats: number;
  period_days: number;
  deposit_address: string;
  last_payment_at: number | null;
  last_payment_txid: string | null;
  checked_at: number;
  doubted_at: number | null;
}

export type OfflineMembership =
  /** Paid for beyond today, so nothing is due. */
  | { state: "paid_up"; paid_through: number; checked_at: number }
  /** This node paid, or may have (`sent` false). `amount_sats` null: sent outside this app. */
  | { state: "waiting"; sent: boolean; amount_sats: number | null; sent_at: number }
  | { state: "renew"; paid_through: number; deposit_address: string; price_sats: number; period_days: number; checked_at: number }
  /** Run out, but this node can't stand behind an address or an amount. */
  | { state: "ask"; checked_at: number };

/** The slice of a wallet transaction this reads. */
export interface WalletTransaction {
  id: string;
  created_at: string;
  is_outgoing: boolean;
  output_addresses: string[];
}

const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * Keeps the newest VERIFIED status of this node's own membership; the one caller is
 * the verifying fetch. A verified answer without a usable membership in it (not a
 * member, or a field missing) takes the kept one away: it is no longer the last word.
 */
export function rememberStatus(db: Database.Database, memberPubkey: string, status: unknown, nowMs: number): void {
  const target = parseStatusForPayment(status);
  const s = (status && typeof status === "object" ? status : {}) as Record<string, unknown>;
  if (!target || typeof s.current_tier !== "string" || !isNumber(s.paid_through) || !isNumber(s.period_days)) {
    db.prepare("DELETE FROM subscription_last_status WHERE member_pubkey = ?").run(memberPubkey);
    return;
  }
  db.prepare(
    `INSERT OR REPLACE INTO subscription_last_status
       (member_pubkey, current_tier, paid_through, price_sats, period_days,
        deposit_address, last_payment_at, last_payment_txid, checked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    memberPubkey,
    s.current_tier,
    s.paid_through,
    target.price_sats,
    s.period_days,
    target.deposit_address,
    isNumber(s.last_payment_at) ? s.last_payment_at : null,
    typeof s.last_payment_txid === "string" ? s.last_payment_txid : null,
    nowMs,
  );
}

/** BitCorn answered, but not with a checked status: the kept one stops counting until the next that is. */
export function doubtStatus(db: Database.Database, memberPubkey: string, nowMs: number): void {
  db.prepare("UPDATE subscription_last_status SET doubted_at = ? WHERE member_pubkey = ? AND doubted_at IS NULL").run(nowMs, memberPubkey);
}

/** Null: nothing more to say than that BitCorn can't be reached. Call only when it gave no answer. */
export async function offlineMembership(
  db: Database.Database,
  memberPubkey: string,
  nowMs: number,
  walletTransactions: () => Promise<{ transactions: WalletTransaction[] }>,
): Promise<OfflineMembership | null> {
  const pending = pendingPaymentOf(db, memberPubkey);
  if (pending) {
    return { state: "waiting", sent: pending.txid != null, amount_sats: pending.amount_sats, sent_at: pending.sent_at * 1000 };
  }
  const last = db.prepare("SELECT * FROM subscription_last_status WHERE member_pubkey = ?").get(memberPubkey) as
    | LastStatusRow
    | undefined;
  if (!last) return null;
  const { paid_through, price_sats, period_days, deposit_address, checked_at } = last;
  if (nowMs <= paid_through) return { state: "paid_up", paid_through, checked_at };
  if (last.current_tier === "prepay") return null;

  const silentMs = nowMs - checked_at;
  if (silentMs < SILENT_BEFORE_ADDRESS_MS) return null;
  const ask: OfflineMembership = { state: "ask", checked_at };
  if (last.doubted_at !== null || silentMs > LAST_STATUS_MAX_AGE_MS) return ask;
  const pin = getCurrentPin(db, memberPubkey)?.deposit_address ?? null;
  if (payTargetRefusal({ deposit_address, price_sats }, pin, SUBSCRIPTION_PRICE_CAP_SATS)) return ask;

  let sentAt: number[];
  try {
    sentAt = (await walletTransactions()).transactions
      .filter((t) => t.is_outgoing && t.output_addresses.includes(deposit_address) && t.id !== last.last_payment_txid)
      .map((t) => Date.parse(t.created_at))
      // Sent before the last counted one confirmed: that one, or an older one.
      .filter((ms) => !(ms <= (last.last_payment_at ?? 0)));
  } catch {
    return ask;
  }
  if (sentAt.length > 0) return { state: "waiting", sent: true, amount_sats: null, sent_at: Math.max(...sentAt) };
  return { state: "renew", paid_through, deposit_address, price_sats, period_days, checked_at };
}
