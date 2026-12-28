import { createPrivateKey } from "crypto";
import { SignJWT } from "jose";
import { productIdFor } from "./currency";

const API_HOST = "api.coinbase.com";
const BASE_URL = `https://${API_HOST}`;

export interface CoinbaseCredentials {
  keyName: string;    // e.g. "organizations/abc/apiKeys/xyz"
  privateKeyPem: string; // SEC1 or PKCS#8 PEM, BEGIN [EC] PRIVATE KEY
}

export interface CoinbaseAccount {
  uuid: string;
  name: string;
  currency: string;
  available_balance: { value: string; currency: string };
}

export interface PlaceOrderResult {
  order_id: string;
}

export interface PolledOrder {
  order_id: string;
  status: "OPEN" | "FILLED" | "CANCELLED" | "EXPIRED" | "FAILED" | "PENDING";
  filled_size: string;      // BTC amount
  filled_value: string;     // USD value
  filled_at?: string;
}

export interface PlaceWithdrawResult {
  transaction_id: string;
}

export interface PolledWithdraw {
  transaction_id: string;
  status: "pending" | "completed" | "failed" | "cancelled";
  network_tx_hash?: string;
}

// ───────────────────────────────────────────────────────────────────────
// JWT signing
// ───────────────────────────────────────────────────────────────────────

async function signJwt(creds: CoinbaseCredentials, method: string, path: string): Promise<string> {
  // Node's createPrivateKey handles both SEC1 ("BEGIN EC PRIVATE KEY") and
  // PKCS#8 ("BEGIN PRIVATE KEY") PEMs directly — no SEC1→PKCS#8 conversion
  // needed (that workaround only existed in the Worker because Web Crypto
  // only accepts PKCS#8).
  const keyObj = createPrivateKey({ key: creds.privateKeyPem, format: "pem" });
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    sub: creds.keyName,
    iss: "cdp",
    nbf: now,
    exp: now + 120,
    uri: `${method} ${API_HOST}${path}`,
  })
    .setProtectedHeader({ alg: "ES256", kid: creds.keyName, typ: "JWT" })
    .sign(keyObj);
}

// ───────────────────────────────────────────────────────────────────────
// HTTP helper
// ───────────────────────────────────────────────────────────────────────

// Fetch timeout in ms. 30s is comfortably longer than Coinbase's typical
// response (tens of ms) but well under the JWT's 120s validity window, so a
// timed-out request won't live to arrive at Coinbase after its JWT expired.
// Guards against hung connections pinning scheduler ticks indefinitely.
const REQUEST_TIMEOUT_MS = 30_000;

async function coinbaseRequest<T>(
  creds: CoinbaseCredentials,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  query = "", // not signed
): Promise<{ ok: true; status: number; data: T } | { ok: false; status: number; error: string }> {
  const jwt = await signJwt(creds, method, path);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${jwt}`,
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${BASE_URL}${path}${query}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, status: res.status, error: text.slice(0, 500) };
    }
    if (text === "") {
      return { ok: true, status: res.status, data: undefined as unknown as T };
    }
    try {
      return { ok: true, status: res.status, data: JSON.parse(text) as T };
    } catch {
      return { ok: false, status: res.status, error: `non_json_response: ${text.slice(0, 200)}` };
    }
  } catch (err) {
    const isAbort = err instanceof Error && (err.name === "AbortError" || err.message.includes("abort"));
    return {
      ok: false,
      status: 0,
      error: isAbort ? `timeout_after_${REQUEST_TIMEOUT_MS}ms` : err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timeoutHandle);
  }
}

// ───────────────────────────────────────────────────────────────────────
// Operations used by the scheduler
// ───────────────────────────────────────────────────────────────────────

/**
 * Verify credentials work. Returns the full account list on success.
 * Called from POST /api/autobuy/credentials/verify and from the scheduler
 * before each buy to fetch USD + BTC account UUIDs and balances.
 */
export async function listAccounts(creds: CoinbaseCredentials) {
  return coinbaseRequest<{ accounts: CoinbaseAccount[] }>(creds, "GET", "/api/v3/brokerage/accounts");
}

/**
 * A product's smallest quote-currency order (powerlaw-dca R36), from Coinbase's
 * PUBLIC product data: GET /api/v3/brokerage/market/products/{product_id},
 * unauthenticated, field `quote_min_size`
 * (https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/public/get-public-product,
 * read 2026-12-04). No credentials are sent. A failure of any kind, including a
 * missing or unparseable field, is `ok: false`; the caller decides the fallback.
 */
export async function getPublicProductMinimum(
  currency: "USD" | "USDC",
): Promise<{ ok: true; quoteMinSize: number } | { ok: false; status: number; error: string }> {
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${BASE_URL}/api/v3/brokerage/market/products/${productIdFor(currency)}`, {
      method: "GET",
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) return { ok: false, status: res.status, error: text.slice(0, 500) };
    let raw: unknown;
    try {
      raw = (JSON.parse(text) as { quote_min_size?: unknown }).quote_min_size;
    } catch {
      return { ok: false, status: res.status, error: `non_json_response: ${text.slice(0, 200)}` };
    }
    const quoteMinSize = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
    if (!Number.isFinite(quoteMinSize) || quoteMinSize < 0) {
      return { ok: false, status: res.status, error: `unparseable_quote_min_size: ${String(raw).slice(0, 50)}` };
    }
    return { ok: true, quoteMinSize };
  } catch (err) {
    const isAbort = err instanceof Error && (err.name === "AbortError" || err.message.includes("abort"));
    return {
      ok: false,
      status: 0,
      error: isAbort ? `timeout_after_${REQUEST_TIMEOUT_MS}ms` : err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timeoutHandle);
  }
}

/**
 * A failed outflow call. `unclear`: Coinbase may have carried it out all the
 * same. True when no answer arrived (status 0), on 408 and 5xx, and on a 2xx
 * that is empty, isn't JSON, or lacks the id it should carry. A refusal says so.
 */
export type OutflowFailure = { ok: false; status: number; error: string; unclear: boolean };

function outflowFailure(status: number, error: string): OutflowFailure {
  const unclear = status === 0 || status === 408 || status >= 500 || (status >= 200 && status < 300);
  return { ok: false, status, error, unclear };
}

/** Orders per page, and how many pages a lookup reads before it gives up. */
const ORDER_PAGE = 250;
const MAX_ORDER_PAGES = 40;

/**
 * The order carrying this client order id, or null when none does, among those
 * created since `sinceSec`. Coinbase's list has no filter for the id, so every
 * page is read:
 * https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/orders/list-orders
 * (read 2026-12-28). "None" needs Coinbase's own `has_next: false`; a page that
 * can't be read, or that Coinbase holds back (`proof_token_required`), is a
 * failure and never "none". The query string is not part of the signed path.
 */
export async function findOrderByClientId(
  creds: CoinbaseCredentials,
  clientOrderId: string,
  sinceSec: number,
): Promise<{ ok: true; orderId: string | null } | { ok: false; status: number; error: string }> {
  const query = new URLSearchParams({
    start_date: new Date(sinceSec * 1000).toISOString(),
    limit: String(ORDER_PAGE),
  });
  for (const currency of ["USD", "USDC"] as const) query.append("product_ids", productIdFor(currency));
  for (let page = 0; page < MAX_ORDER_PAGES; page++) {
    const res = await coinbaseRequest<{
      orders?: Array<{ order_id?: string; client_order_id?: string }>;
      has_next?: boolean;
      cursor?: string;
      proof_token_required?: boolean;
    }>(creds, "GET", "/api/v3/brokerage/orders/historical/batch", undefined, `?${query}`);
    if (!res.ok) return res;
    const { orders, has_next, cursor, proof_token_required } = res.data ?? {};
    if (!Array.isArray(orders) || proof_token_required === true) {
      return { ok: false, status: res.status, error: "order_list_unreadable" };
    }
    const hit = orders.find((o) => o.client_order_id === clientOrderId);
    if (hit?.order_id) return { ok: true, orderId: hit.order_id };
    if (has_next === false) return { ok: true, orderId: null };
    if (has_next !== true || !cursor) return { ok: false, status: res.status, error: "order_list_unreadable" };
    query.set("cursor", cursor);
  }
  return { ok: false, status: 200, error: "order_list_too_long" };
}

/**
 * Place a market BUY order for the given quote amount (quote_size), spending
 * the named currency. `currency` selects the product_id through productIdFor
 * (currency.ts) — "USD" → "BTC-USD", "USDC" → "BTC-USDC" — and is chosen
 * upstream by selectCurrency (currency.ts §2).
 * The quote size is the same USD-equivalent number regardless of currency
 * (USDC is treated 1:1 with USD, §4). Returns the Coinbase order_id on
 * success. `clientOrderId` is the caller's, the same on every retry of one buy:
 * by Coinbase's documentation an id that is not unique creates no order, and the
 * order that has it is returned instead.
 */
export async function placeMarketBuy(
  creds: CoinbaseCredentials,
  quoteSize: number,
  currency: "USD" | "USDC",
  clientOrderId: string,
): Promise<{ ok: true; order_id: string } | OutflowFailure> {
  const body = {
    client_order_id: clientOrderId,
    product_id: productIdFor(currency),
    side: "BUY",
    order_configuration: {
      market_market_ioc: { quote_size: quoteSize.toFixed(2) },
    },
  };
  const res = await coinbaseRequest<{
    success: boolean;
    order_id?: string;
    success_response?: { order_id: string };
    error_response?: { error: string; message?: string };
  }>(creds, "POST", "/api/v3/brokerage/orders", body);
  if (!res.ok) return outflowFailure(res.status, res.error);
  const orderId = res.data?.order_id || res.data?.success_response?.order_id;
  if (orderId) return { ok: true, order_id: orderId };
  const refusal = res.data?.error_response;
  const refused = refusal?.message || refusal?.error;
  if (!refused) return outflowFailure(res.status, "no_order_id_in_response");
  // Coinbase already has an order with this id: not a refusal, look it up.
  return { ok: false, status: res.status, error: refused, unclear: refusal?.error === "DUPLICATE_CLIENT_ORDER_ID" };
}

/**
 * Poll a previously-placed order. Returns normalized status + filled amounts.
 */
export async function pollOrder(
  creds: CoinbaseCredentials,
  orderId: string,
): Promise<{ ok: true; order: PolledOrder } | { ok: false; status: number; error: string }> {
  const res = await coinbaseRequest<{ order: PolledOrder }>(
    creds,
    "GET",
    `/api/v3/brokerage/orders/historical/${encodeURIComponent(orderId)}`,
  );
  if (!res.ok) return res;
  return { ok: true, order: res.data.order };
}

/**
 * Withdraw BTC from the Coinbase BTC account to an on-chain address. Uses
 * the /v2 transactions endpoint with type=send. The BTC account UUID comes
 * from listAccounts() output.
 */
export async function placeWithdraw(
  creds: CoinbaseCredentials,
  btcAccountId: string,
  toAddress: string,
  btcAmount: number,
): Promise<{ ok: true; transaction_id: string } | OutflowFailure> {
  const body = {
    type: "send",
    to: toAddress,
    amount: btcAmount.toFixed(8),
    currency: "BTC",
  };
  const res = await coinbaseRequest<{ data?: { id?: string } }>(
    creds,
    "POST",
    `/v2/accounts/${encodeURIComponent(btcAccountId)}/transactions`,
    body,
  );
  if (!res.ok) return outflowFailure(res.status, res.error);
  const id = res.data?.data?.id;
  return id ? { ok: true, transaction_id: id } : outflowFailure(res.status, "no_transaction_id_in_response");
}

/**
 * Poll a previously-placed withdraw transaction for confirmation status.
 */
export async function pollWithdraw(
  creds: CoinbaseCredentials,
  btcAccountId: string,
  transactionId: string,
): Promise<{ ok: true; withdraw: PolledWithdraw } | { ok: false; status: number; error: string }> {
  const res = await coinbaseRequest<{
    data: { id: string; status: string; network?: { hash?: string } };
  }>(
    creds,
    "GET",
    `/v2/accounts/${encodeURIComponent(btcAccountId)}/transactions/${encodeURIComponent(transactionId)}`,
  );
  if (!res.ok) return res;
  const normalized: PolledWithdraw = {
    transaction_id: res.data.data.id,
    status: res.data.data.status as PolledWithdraw["status"],
    network_tx_hash: res.data.data.network?.hash,
  };
  return { ok: true, withdraw: normalized };
}
