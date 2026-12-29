import type Database from "better-sqlite3";

// The exchange provider interface (kraken-autobuy Slice 1 spec §2, §3 P1).
// The scheduler reaches an exchange only through these operations: the five
// Coinbase operations (balances, buy, order poll, withdraw, withdraw poll) plus
// error classification, which every failure carries.
//
// Provider-specific detail stays in each adapter: account ids, product ids,
// request encodings, status vocabularies, the HTTP-status table, and which
// response means "the withdrawal address was refused".
//
// NAMING CONSTRAINT: no member may be called placeMarketBuy or placeWithdraw.
// The outflow-taint walk (utils/action-confirmation.coverage.test.ts) seeds on
// those names and flags any non-call use of them as a primitive passed around
// as a value.

export type QuoteCurrency = "USD" | "USDC";

/**
 * How a failed exchange call is classified. The adapter classifies at the
 * source, where it still has the whole response.
 *   auth                       credentials rejected
 *   rate_limit                 throttled or the exchange unavailable (transient)
 *   withdraw_address_rejected  the exchange refused the withdrawal's destination
 *   other                      anything else, including network failure (httpStatus 0)
 */
export type ErrorClass = "auth" | "rate_limit" | "withdraw_address_rejected" | "other";

export interface ExchangeFailure {
  ok: false;
  errorClass: ErrorClass;
  /** The HTTP status the exchange answered with; 0 when no response arrived. */
  httpStatus: number;
  /** The exchange's error text, as the adapter received it. */
  detail: string;
  /**
   * For an outflow (buy, withdraw), what the adapter knows about whether it
   * happened. Absent means "the exchange answered and refused": the outcome is
   * known.
   *   not_sent  nothing reached the exchange's outflow call (a pre-step failed)
   *   unknown   the outflow call may have taken effect, and a lookup did not find it
   */
  delivery?: "not_sent" | "unknown";
  /** Set when a buy wasn't sent because it was no longer wanted (`stillOn`). With delivery not_sent. */
  calledOff?: boolean;
  /** Set when the exchange refused a buy for being below its minimum (Kraken; P4c skips it, STOP 2). */
  belowMinimum?: boolean;
  /** Set when the exchange lists no BTC withdrawal method for the account (Kraken): the sweep pauses Auto-Buy. */
  noWithdrawMethods?: boolean;
  /** The exchange's own id for a refusal it documents, where the scheduler records it (Coinbase, withdraw). */
  refusal?: string;
  /** Set when the account doesn't know the withdrawal asked for (getWithdrawal). */
  notFound?: boolean;
  /** Kraken, withdraw: refused as more than can be withdrawn now, and its list shows that none was made. */
  fundsShort?: boolean;
}

export type ExchangeResult<T> = ({ ok: true } & T) | ExchangeFailure;

/** Spendable balances. An absent or unreadable quote balance reads 0; btc is null when the exchange has no BTC account. */
export interface Balances {
  usd: number;
  usdc: number;
  btc: number | null;
}

export type OrderState = "pending" | "filled" | "cancelled" | "expired" | "failed";

export interface OrderReport {
  state: OrderState;
  /** The exchange's own status word, for alert context only; never branched on. */
  rawStatus: string;
  /** NaN when the exchange's figure does not parse; the scheduler decides what that means. */
  filledBtc: number;
  /** What the buy cost, the exchange's fee included. */
  filledUsd: number;
  /** Unix seconds, or null when the exchange gave no parseable fill time. */
  filledAt: number | null;
}

export type WithdrawalState = "pending" | "completed" | "failed" | "cancelled" | "expired";

export interface WithdrawalReport {
  state: WithdrawalState;
  txHash: string | null;
  /** The account's list was read to its end and doesn't have it. It reads "pending": it may be too new. */
  notFound?: boolean;
}

/** A withdrawal as it was written down before it was sent. */
export interface WrittenWithdrawal {
  toAddress: string;
  btcAmount: number;
  /** A lowercase UUIDv4, the same on every try. */
  idem: string;
  /** Unix seconds: when it was written down, just before it was sent. */
  sentAt: number;
}

/** An adapter's per-use handle: its credentials and anything it learned during the session. Opaque to the scheduler. */
export interface ExchangeSession {
  readonly provider: "coinbase" | "kraken";
}

/**
 * Static per-provider behaviour the scheduler branches on, so that it never
 * branches on a provider's NAME (spec §2; ruling D-P4-1).
 *   alertOnSilentPaths  tell a passing fault at once also where nothing is bought or sent (S5).
 *                       Coinbase: no; there a withdrawal unchecked for a day is told
 *   usdcBuys            the provider can buy BTC with USDC (Kraken: no, E9)
 *   reconcileBuys       buys carry a client order id and are reconciled by it
 *   snapshotBalances    balances are persisted each tick for the page (P5, ruling S3: Kraken only)
 *   buyFeeRoom          the fraction a buy sets aside for the exchange's fee
 *                       (powerlaw-dca R35, R49): the fee when it is charged on top
 *                       of the order, 0 when it comes out of the quote amount.
 *                       Each adapter records its figure and source.
 *   waitsForBtc         a withdrawal of more bitcoin than the account has available
 *                       isn't sent, and its buys wait for the next withdrawal day
 *                       (Kraken: no; it is asked, and says so itself: fundsShort)
 */
export interface ProviderPolicy {
  alertOnSilentPaths: boolean;
  usdcBuys: boolean;
  reconcileBuys: boolean;
  snapshotBalances: boolean;
  buyFeeRoom: number;
  waitsForBtc: boolean;
}

export type OpenSessionResult =
  | { kind: "ok"; session: ExchangeSession }
  | { kind: "absent" }
  | { kind: "corrupted" };

export interface ExchangeProvider {
  /** Load and decrypt this provider's stored credentials. No network call. */
  openSession(db: Database.Database): OpenSessionResult;
  getBalances(s: ExchangeSession): Promise<ExchangeResult<{ balances: Balances }>>;
  /**
   * `clientOrderId` identifies the buy for reconciliation after an unknown
   * outcome (Kraken's cl_ord_id, Coinbase's client_order_id). `stillOn` is asked directly
   * before the order leaves, after everything the exchange was asked first: false, and
   * nothing is sent (calledOff). An order that is already there is returned all the same.
   */
  buy(
    s: ExchangeSession,
    quoteUsd: number,
    currency: QuoteCurrency,
    clientOrderId: string | undefined,
    stillOn: () => boolean,
  ): Promise<ExchangeResult<{ orderId: string }>>;
  getOrder(s: ExchangeSession, orderId: string): Promise<ExchangeResult<{ order: OrderReport }>>;
  /**
   * Look a buy up by its client order id, placing nothing (kraken-unknown-outcome
   * F-B): `orderId` is the exchange's id when an order carries it, null when
   * none does. Only a provider whose policy has reconcileBuys is asked.
   */
  findBuy(s: ExchangeSession, clientOrderId: string): Promise<ExchangeResult<{ orderId: string | null }>>;
  /** Does this session's account hold the order? Places nothing. */
  hasOrder(s: ExchangeSession, orderId: string): Promise<ExchangeResult<{ here: boolean }>>;
  /**
   * `parked`: the exchange accepted the withdrawal but holds it for approval (Kraken's
   * approval_request_id). `idem` protects against a repeat where the exchange offers
   * that (Coinbase); Kraken ignores it.
   */
  withdraw(s: ExchangeSession, toAddress: string, btcAmount: number, idem: string): Promise<ExchangeResult<{ withdrawalId: string; parked?: boolean }>>;
  /**
   * A withdrawal that was written down, and whose answer was never recorded (the app
   * stopped in between). Never makes a second one: Coinbase is sent the same `idem`
   * again, only while `mayResend`; Kraken's list is read. A failure's `delivery`:
   *   unknown   it can't be told whether it was sent; don't ask again
   *   not_sent  nothing could be learnt now; ask again later
   */
  finishWithdraw(s: ExchangeSession, w: WrittenWithdrawal, mayResend: boolean): Promise<ExchangeResult<{ withdrawalId: string }>>;
  getWithdrawal(s: ExchangeSession, withdrawalId: string): Promise<ExchangeResult<{ withdrawal: WithdrawalReport }>>;
  /** The smallest sweep the exchange will send, in BTC (STOP 1). */
  withdrawalMinimumBtc(s: ExchangeSession): Promise<ExchangeResult<{ minimumBtc: number }>>;
  /** The smallest buy the exchange will take, in USD, at `priceUsd` per BTC (STOP 2). */
  buyMinimumUsd(s: ExchangeSession, priceUsd: number): Promise<ExchangeResult<{ minimumUsd: number }>>;
  policy(s: ExchangeSession): ProviderPolicy;
}
