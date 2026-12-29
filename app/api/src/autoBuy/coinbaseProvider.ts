import type Database from "better-sqlite3";
import {
  findOrderByClientId,
  getPublicProductMinimum,
  hasOrder as clientHasOrder,
  listAccounts,
  placeMarketBuy,
  placeWithdraw,
  pollOrder,
  pollWithdraw,
  type CoinbaseAccount,
  type CoinbaseCredentials,
} from "./coinbaseClient";
import { decrypt } from "./credentials";
import { classifyCoinbaseError } from "./alerts";
import type {
  Balances,
  ErrorClass,
  ExchangeFailure,
  ExchangeResult,
  ExchangeSession,
  OpenSessionResult,
  OrderReport,
  OrderState,
  ProviderPolicy,
  QuoteCurrency,
  WithdrawalReport,
  WithdrawalState,
  WrittenWithdrawal,
} from "./exchangeProvider";

// The Coinbase adapter: a thin mapping from the ExchangeProvider interface onto
// coinbaseClient.ts, which it imports and does not replace. Coinbase-shaped
// detail lives here and nowhere else in the scheduler's path:
//   · the coinbase_credentials row and its decryption;
//   · account UUIDs: withdraw and getWithdrawal need the BTC account's UUID;
//   · the status table (classifyCoinbaseError: 401/403 auth, 429/5xx rate_limit);
//   · which refusal of a withdrawal is about the address (NOT_THE_ADDRESS);
//   · Coinbase's string balances and status words.
//
// Every operation is a top-level function called directly, never a method on an
// object: the outflow-taint walk follows top-level functions only (see
// exchangeProvider.ts).

interface CoinbaseSession extends ExchangeSession {
  creds: CoinbaseCredentials;
  /**
   * The BTC account's UUID, as this session's last getBalances found it; null
   * before any getBalances, or when there is no BTC account. withdraw and
   * getWithdrawal use it rather than looking it up themselves, so a scheduler
   * step makes exactly the listAccounts calls it made before the adapter existed.
   */
  btcAccountId: string | null;
  /** Bitcoin vaults, only to follow a withdrawal that a version before 2026-12-28 asked of one. */
  btcVaultIds: string[];
}

function asCoinbase(s: ExchangeSession): CoinbaseSession {
  return s as CoinbaseSession;
}

function fail(status: number, error: string, errorClass?: ErrorClass): ExchangeFailure {
  return { ok: false, errorClass: errorClass ?? classifyCoinbaseError(status, error), httpStatus: status, detail: error };
}

/** Absent or non-finite reads 0 (the scheduler's rule before the adapter existed). */
function balanceOf(acct: CoinbaseAccount | undefined): number {
  const parsed = acct ? Number(acct.available_balance.value) : 0;
  return Number.isFinite(parsed) ? parsed : 0;
}

export function openSession(db: Database.Database): OpenSessionResult {
  const row = db.prepare(
    `SELECT key_name, encrypted_private_key, nonce FROM coinbase_credentials WHERE id = 1`,
  ).get() as { key_name: string; encrypted_private_key: Buffer; nonce: Buffer } | undefined;
  if (!row) return { kind: "absent" };
  let privateKeyPem: string;
  try {
    privateKeyPem = decrypt({ ciphertext: row.encrypted_private_key, nonce: row.nonce });
  } catch {
    return { kind: "corrupted" };
  }
  const session: CoinbaseSession = {
    provider: "coinbase",
    creds: { keyName: row.key_name, privateKeyPem },
    btcAccountId: null,
    btcVaultIds: [],
  };
  return { kind: "ok", session };
}

export async function getBalances(s: ExchangeSession): Promise<ExchangeResult<{ balances: Balances }>> {
  const session = asCoinbase(s);
  const res = await listAccounts(session.creds);
  if (!res.ok) return fail(res.status, res.error);
  // A vault holds its bitcoin back for days and for an approval: never Auto-Buy's account.
  const accounts = res.data.accounts.filter((a) => a.type !== "ACCOUNT_TYPE_VAULT");
  const btcAcct = accounts.find((a) => a.currency === "BTC");
  session.btcAccountId = btcAcct ? btcAcct.uuid : null;
  session.btcVaultIds = res.data.accounts.filter((a) => a.currency === "BTC" && !accounts.includes(a)).map((a) => a.uuid);
  return {
    ok: true,
    balances: {
      usd: balanceOf(accounts.find((a) => a.currency === "USD")),
      usdc: balanceOf(accounts.find((a) => a.currency === "USDC")),
      btc: btcAcct ? balanceOf(btcAcct) : null,
    },
  };
}

/**
 * A market buy, idempotent per client order id, as Kraken's (Ethan, 2026-12-28):
 * an order already carrying the id is returned instead of placing another, and
 * after an unclear answer the id is looked up again. Not finding it then reports
 * delivery "unknown", and the scheduler holds the buy.
 *
 * A lookup that fails BEFORE placing is "unknown" too, though nothing was sent
 * just now: after a restart in the middle, an earlier try may have placed it.
 */
export async function buy(
  s: ExchangeSession,
  quoteUsd: number,
  currency: QuoteCurrency,
  clientOrderId: string | undefined,
  stillOn: () => boolean,
): Promise<ExchangeResult<{ orderId: string }>> {
  if (!clientOrderId) {
    return { ok: false, errorClass: "other", httpStatus: 0, detail: "coinbase_client_order_id_required", delivery: "not_sent" };
  }
  const before = await findBuy(s, clientOrderId);
  if (!before.ok) return { ...before, delivery: "unknown" };
  if (before.orderId) return { ok: true, orderId: before.orderId };
  if (!stillOn()) return { ok: false, errorClass: "other", httpStatus: 0, detail: "called_off", delivery: "not_sent", calledOff: true };

  const res = await placeMarketBuy(asCoinbase(s).creds, quoteUsd, currency, clientOrderId);
  if (res.ok) return { ok: true, orderId: res.order_id };
  if (!res.unclear) return fail(res.status, res.error);
  const after = await findBuy(s, clientOrderId);
  if (after.ok && after.orderId) return { ok: true, orderId: after.orderId };
  return { ...fail(res.status, res.error), delivery: "unknown" };
}

/** An hour before the slot, for clocks that differ. */
const LOOK_BACK_SEC = 3600;

/** The order carrying this id, or null. Places nothing. The id ends in the slot
 *  it is for (scheduler.ts clientOrderIdFor), and no order for it is older. */
export async function findBuy(s: ExchangeSession, clientOrderId: string): Promise<ExchangeResult<{ orderId: string | null }>> {
  const slot = parseInt(clientOrderId.slice(clientOrderId.lastIndexOf("-") + 1), 36);
  if (!Number.isFinite(slot)) {
    return { ok: false, errorClass: "other", httpStatus: 0, detail: `client_order_id_without_slot: ${clientOrderId}` };
  }
  const res = await findOrderByClientId(asCoinbase(s).creds, clientOrderId, slot - LOOK_BACK_SEC);
  return res.ok ? res : fail(res.status, res.error);
}

/** Is the order in the key's account? See coinbaseClient.hasOrder. */
export async function hasOrder(s: ExchangeSession, orderId: string): Promise<ExchangeResult<{ here: boolean }>> {
  const res = await clientHasOrder(asCoinbase(s).creds, orderId);
  return res.ok ? res : fail(res.status, res.error);
}

/** An order that ended early but bought something is a fill, as on Kraken: a market order
 *  buys what it can at once, and Coinbase cancels the rest. */
function orderStateOf(status: string, filledBtc: number): OrderState {
  if ((status === "CANCELLED" || status === "EXPIRED" || status === "FAILED") && filledBtc > 0) return "filled";
  switch (status) {
    case "FILLED": return "filled";
    case "CANCELLED": return "cancelled";
    case "EXPIRED": return "expired";
    case "FAILED": return "failed";
    default: return "pending"; // OPEN, PENDING, and any word Coinbase adds: poll again next tick
  }
}

export async function getOrder(s: ExchangeSession, orderId: string): Promise<ExchangeResult<{ order: OrderReport }>> {
  const res = await pollOrder(asCoinbase(s).creds, orderId);
  if (!res.ok) return fail(res.status, res.error);
  const o = res.order;
  // What left the account, as on Kraken: "total_value_after_fees" is "filled_value + total_fees
  // for buy orders" (…/rest-api/orders/get-order, read 2026-12-28). A fee that can't be read
  // is left out; it never makes a filled buy unreadable.
  const fee = Number(o.total_fees);
  const parsedMs = o.filled_at ? Date.parse(o.filled_at) : NaN;
  return {
    ok: true,
    order: {
      state: orderStateOf(o.status, Number(o.filled_size)),
      rawStatus: o.status,
      filledBtc: Number(o.filled_size),
      filledUsd: Number(o.filled_value) + (fee > 0 ? fee : 0),
      filledAt: Number.isFinite(parsedMs) ? Math.floor(parsedMs / 1000) : null,
    },
  };
}

/**
 * Coinbase's ids for a refusal that is about something else than the address
 * (https://docs.cdp.coinbase.com/coinbase-app/api-architecture/error-messages, read
 * 2026-12-28), all with a 400: "When sending money over 2fa limit", "Missing parameter",
 * "User's personal detail required to complete this request", "Identity verification is
 * required …", "Document verification is required …" (two), "User has not verified their
 * email".
 *
 * That page names no id for an address that isn't on the allow list, and none for too
 * little bitcoin; its example of a validation_error is "Please enter a valid email or
 * bitcoin address"; and ids "can be added and removed over time". So every other 400 may
 * be about the address, and stops Auto-Buy as such.
 */
const NOT_THE_ADDRESS: ReadonlySet<string> = new Set([
  "two_factor_required", "param_required", "personal_details_required", "identity_verification_required",
  "jumio_verification_required", "jumio_face_match_verification_required", "unverified_email",
]);

/** `{"errors": [{"id": …}]}`: "all error messages return only one error", but for validation_error. */
function refusalIdOf(body: string): string | null {
  try {
    const id = (JSON.parse(body) as { errors?: Array<{ id?: unknown }> } | null)?.errors?.[0]?.id;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

export async function withdraw(
  s: ExchangeSession,
  toAddress: string,
  btcAmount: number,
  idem: string,
): Promise<ExchangeResult<{ withdrawalId: string }>> {
  const session = asCoinbase(s);
  if (session.btcAccountId === null) {
    return { ok: false, errorClass: "other", httpStatus: 0, detail: "btc_account_unknown" };
  }
  const res = await placeWithdraw(session.creds, session.btcAccountId, toAddress, btcAmount, idem);
  // Unclear: the scheduler records it as such and never sends it again.
  if (!res.ok && res.unclear) return { ...fail(res.status, res.error), delivery: "unknown" };
  if (!res.ok) {
    const id = refusalIdOf(res.error);
    if (id !== null && NOT_THE_ADDRESS.has(id)) return { ...fail(res.status, res.error), refusal: id };
    return fail(res.status, res.error, res.status === 400 ? "withdraw_address_rejected" : undefined);
  }
  return { ok: true, withdrawalId: res.transaction_id };
}

/**
 * Asked again with the same `idem`, Coinbase answers with the withdrawal it already has,
 * or makes the one it never got. A refusal doesn't say that the first try didn't arrive,
 * so it is never read as "not sent": a passing one (key, limit, outage, no answer) is
 * asked again later, any other leaves it unknown.
 */
export async function finishWithdraw(
  s: ExchangeSession,
  w: WrittenWithdrawal,
  mayResend: boolean,
): Promise<ExchangeResult<{ withdrawalId: string }>> {
  if (!mayResend) return { ok: false, errorClass: "other", httpStatus: 0, detail: "address_no_longer_used", delivery: "unknown" };
  if (asCoinbase(s).btcAccountId === null) {
    return { ok: false, errorClass: "other", httpStatus: 0, detail: "btc_account_unknown", delivery: "not_sent" };
  }
  const res = await withdraw(s, w.toAddress, w.btcAmount, w.idem);
  if (res.ok) return res;
  const passing = res.delivery === "unknown" || res.errorClass === "auth" || res.errorClass === "rate_limit";
  return { ...res, delivery: passing ? "not_sent" : "unknown" };
}

/**
 * Coinbase's words: canceled, completed, expired, failed, pending, and two for vaults
 * (https://docs.cdp.coinbase.com/coinbase-app/track-apis/transactions, read 2026-12-28);
 * "Coinbase may delay or cancel the send when necessary". A word it adds reads
 * "pending", which leaves the sweep as it is.
 */
function withdrawalStateOf(status: string): WithdrawalState {
  switch (status) {
    case "canceled": return "cancelled";
    case "completed": case "failed": case "cancelled": case "expired": return status;
    default: return "pending";
  }
}

export async function getWithdrawal(
  s: ExchangeSession,
  withdrawalId: string,
): Promise<ExchangeResult<{ withdrawal: WithdrawalReport }>> {
  const session = asCoinbase(s);
  if (session.btcAccountId === null) {
    return { ok: false, errorClass: "other", httpStatus: 0, detail: "btc_account_unknown" };
  }
  let res = await pollWithdraw(session.creds, session.btcAccountId, withdrawalId);
  for (const vault of session.btcVaultIds) {
    if (res.ok || res.status !== 404) break;
    res = await pollWithdraw(session.creds, vault, withdrawalId);
  }
  if (!res.ok) return { ...fail(res.status, res.error), notFound: res.status === 404 };
  return {
    ok: true,
    withdrawal: { state: withdrawalStateOf(res.withdraw.status), txHash: res.withdraw.network_tx_hash ?? null },
  };
}

// ── kraken-autobuy P4a: the members Kraken needed.

/** The scheduler's own sweep minimum, unchanged (SWEEP_MIN_BTC). Coinbase publishes none the node reads. */
export async function withdrawalMinimumBtc(_s: ExchangeSession): Promise<ExchangeResult<{ minimumBtc: number }>> {
  return { ok: true, minimumBtc: 0.0001 };
}

/** R36: the floor used for a product whose minimum could not be read. */
export const COINBASE_BUY_MINIMUM_FALLBACK_USD = 1;

/**
 * The buy minimum (powerlaw-dca R36), read live from Coinbase's public product
 * data: `quote_min_size` for BTC-USD and BTC-USDC, the larger of the two, since
 * the currency is chosen after this is read. A product whose minimum cannot be
 * read counts as COINBASE_BUY_MINIMUM_FALLBACK_USD. So this always answers, and
 * R50 (an unreadable minimum stops a partial) never applies to Coinbase.
 * Public and unsigned: no credentials leave the node.
 */
export async function buyMinimumUsd(_s: ExchangeSession, _priceUsd: number): Promise<ExchangeResult<{ minimumUsd: number }>> {
  const reads = await Promise.all((["USD", "USDC"] as const).map((c) => getPublicProductMinimum(c)));
  const minimums = reads.map((r) => (r.ok ? r.quoteMinSize : COINBASE_BUY_MINIMUM_FALLBACK_USD));
  return { ok: true, minimumUsd: Math.max(...minimums) };
}

/**
 * Coinbase's fee room (powerlaw-dca R35, R49): 1.20%, treated as ON TOP of the
 * order. ⚠ PROVISIONAL (R52): it stays 1.20%, on top, until R35's real-account
 * check reads what a quote_size market buy actually debits; that check may set
 * it to 0 (fee inside the quote) or to the account's real rate. Provisional
 * because the docs do not settle it:
 *
 * · Advanced Trade (the API this adapter uses) does not say whether a
 *   quote_size market buy's fee comes out of quote_size. Its order record carries
 *   a per-order flag instead, `size_inclusive_of_fees` ("Whether the order size
 *   includes fees"), and `total_value_after_fees` = "filled_value + total_fees for
 *   buy orders",
 *   https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/orders/get-order
 *   (read 2026-12-04).
 * · Coinbase Prime, a different product, says a quote buy's fee "is deducted
 *   directly from the specified quote amount",
 *   https://docs.cdp.coinbase.com/prime/concepts/trading/trading-fees (read 2026-12-04).
 * · The figure: Coinbase's tier table (https://www.coinbase.com/advanced-fees)
 *   is behind a sign-in. 1.20% is the lowest tier's ($0–$1K) taker fee as
 *   relayed by a third party, https://bitbo.io/buy/kraken-coinbase-fees/
 *   (read 2026-12-04).
 * Treating it as on top is the safe direction: at worst about 1% of a short
 * balance stays unspent. Treating it as 0 when it is on top would send an order
 * the exchange refuses, a failed buy counted toward the pause.
 */
const COINBASE_BUY_FEE_ROOM = 0.012;

/** A passing fault isn't told at once (ruling S5); USDC buys are supported; an unknown buy is held and looked up. */
export function policy(_s: ExchangeSession): ProviderPolicy {
  return { alertOnSilentPaths: false, usdcBuys: true, reconcileBuys: true, snapshotBalances: false, buyFeeRoom: COINBASE_BUY_FEE_ROOM, waitsForBtc: true };
}
