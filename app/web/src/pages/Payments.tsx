import { useEffect, useState, useCallback, useRef, type CSSProperties } from "react";
import { Link } from "react-router-dom";
import {
  api,
  type NetworkPayment,
  type InvoiceResult,
  type DecodedInvoice,
  type PaymentResult,
  type Contact,
  type MemberStats,
  findContact,
  resolveContactName,
  fmtSats,
} from "../api/client";
import ErrorState from "../components/ErrorState";
import TechnicalDetails, { TechRow } from "../components/TechnicalDetails";
import ActionConfirmModal, {
  useActionConfirm,
} from "../components/actionConfirm/ActionConfirmModal";
import { summarizePayInvoice } from "../components/actionConfirm/confirmAction";
import { rateNote } from "../api/rate";
import type { ExchangeRate } from "../api/client";
import { classifyConfirmError } from "../components/actionConfirm/confirmErrors";
import { copyText } from "../components/copyText";
import { NotSats, useSatsBox } from "../components/amount/satsBox";
import Switch from "../components/Switch";
import { dayWord } from "../components/home/autoBuyView";

type Tab = "request" | "pay";

/** Entered by the owner, or renamed since it was imported; an imported name is the one the node
 *  announced that day. The API tells them apart the same way (utils/peer-name.ts). */
const isOwnersName = (c: Contact) => c.source === "manual" || c.updated_at > c.created_at;

/** How many payments the list shows at first, and how many more each time. */
const PAGE = 50;

export default function Payments({ title }: { title: string }) {
  const [tab, setTab] = useState<Tab>("request");
  const [payments, setPayments] = useState<NetworkPayment[]>([]);
  const [contacts, setContacts] = useState<Contact[]>([]);
  // For the payment about to be made: the names the owner gave. A node chooses its
  // other names itself, so they must not say who gets the money.
  const [ownContacts, setOwnContacts] = useState<Contact[]>([]);
  const [rate, setRate] = useState<number | null>(null);
  // The rate's state, for its note (drive-mode P1 item 3).
  const [rateInfo, setRateInfo] = useState<ExchangeRate | null>(null);
  const applyRate = (r: ExchangeRate) => { setRateInfo(r); setRate(r.usd); };
  const [loading, setLoading] = useState(true);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [selectedPayment, setSelectedPayment] = useState<NetworkPayment | null>(null);

  // Reads can overlap now that the page also reads by itself: an older answer never replaces a newer one.
  const asked = useRef(0);
  const answered = useRef(0);
  const wanted = useRef(PAGE);
  const [more, setMore] = useState<"none" | "there" | "reading" | "failed">("none");
  const loadPayments = useCallback(async () => {
    const read = ++asked.current;
    try {
      const count = wanted.current;
      // One more than is shown tells whether there are more.
      const data = await api.getNetworkPayments({ limit: count + 1 });
      if (read < answered.current) return;
      answered.current = read;
      setPayments(data.slice(0, count));
      setMore(data.length > count ? "there" : "none");
      setHistoryError(null);
    } catch (e: any) {
      if (read < answered.current) return;
      // U24 H1: a failed history fetch must never render as "No payments
      // yet." — record the failure so the panel can show an error state
      // instead of a fake-empty. (Last-good rows, if any, stay on screen.)
      setHistoryError(e?.detail ?? e?.message ?? "fetch failed");
      setMore((m) => (m === "reading" ? "failed" : m));
    }
  }, []);
  const showMore = () => {
    // From what is on the page, so a press after a failed one doesn't ask for twice as many.
    wanted.current = payments.length + PAGE;
    setMore("reading");
    void loadPayments();
  };

  useEffect(() => {
    Promise.all([
      api.getContacts("named").then(setContacts).catch(() => {}),
      api.getContacts().then((all) => setOwnContacts(all.filter(isOwnersName))).catch(() => {}),
      api.getExchangeRate().then(applyRate).catch(() => {}),
      loadPayments(),
    ]).finally(() => setLoading(false));

    const rateInterval = setInterval(() => {
      api.getExchangeRate().then(applyRate).catch(() => {});
    }, 60_000);
    return () => clearInterval(rateInterval);
  }, [loadPayments]);

  // A buyer pays while the seller looks at this page. After a failed read nobody knows, so it asks again too.
  const waiting = historyError !== null || payments.some((p) => p.direction === "receive" && p.status === "pending");
  useEffect(() => {
    if (!waiting) return;
    const read = () => { if (document.visibilityState !== "hidden") void loadPayments(); };
    const id = setInterval(read, 15_000);
    document.addEventListener("visibilitychange", read);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", read);
    };
  }, [waiting, loadPayments]);

  return (
    <div>
      <div style={{ marginBottom: 24 }}>
        <h1 style={{ marginBottom: 4 }}>{title}</h1>
        <p className="text-dim" style={{ fontSize: "0.875rem" }}>
          Request and send Lightning payments
        </p>
        {rateNote(rateInfo) && (
          <p className="text-dim" style={{ fontSize: "0.875rem", marginTop: 4 }}>{rateNote(rateInfo)}</p>
        )}
      </div>

      {selectedPayment ? (
        <div className="panel" style={{ marginBottom: 24 }}>
          <div className="panel-body">
            <PaymentDetail
              payment={payments.find((p) => p.id === selectedPayment.id) ?? selectedPayment}
              contacts={contacts}
              rate={rate}
              onClose={() => setSelectedPayment(null)}
              onDeleted={() => { setSelectedPayment(null); loadPayments(); }}
            />
          </div>
        </div>
      ) : (
        <>
          <div style={{ marginBottom: 16 }}>
            <Switch
              label="What to do"
              options={[{ value: "request", label: "Request Payment" }, { value: "pay", label: "Send a Payment" }]}
              value={tab}
              onChange={setTab}
            />
          </div>

          <div className="panel" style={{ marginBottom: 24 }}>
            <div className="panel-body">
              {tab === "request" ? (
                <RequestPaymentForm rate={rate} payments={payments} onCreated={loadPayments} />
              ) : (
                <PayInvoiceForm rate={rate} contacts={ownContacts} onPaid={loadPayments} />
              )}
            </div>
          </div>
        </>
      )}

      <div className="panel">
        <div className="panel-header">
          <span className="panel-title">Payment History</span>
        </div>
        <div className="panel-body" style={{ padding: 0 }}>
          {loading ? (
            <div className="loading-shimmer" style={{ height: 120 }} />
          ) : historyError !== null && payments.length === 0 ? (
            <div style={{ padding: "16px 20px" }}>
              <ErrorState
                bare
                message="Couldn't load your payment history. Your payments and funds are unaffected — this is a display problem."
                detail={historyError}
                onRetry={() => void loadPayments()}
              />
            </div>
          ) : payments.length === 0 ? (
            <div className="empty-state" style={{ padding: "40px 20px" }}>
              No payments yet. Create an invoice or pay one to get started.
            </div>
          ) : (
            // R34 item 4: a card on a phone (styles.css PHONE TABLES; the card Top Up's
            // history becomes when a row won't fit on one line). Seven columns
            // and a free-text memo have no widest row, so there is no one-line
            // threshold to measure; on a phone it is always the card.
            <div className="payments-history-wrap" style={{ overflowX: "auto" }}>
              <table className="data-table phone-card">
                <thead>
                  <tr>
                    <th>Direction</th>
                    <th>Status</th>
                    <th>Amount</th>
                    <th>Fee</th>
                    <th>With</th>
                    <th>Memo</th>
                    <th>Date</th>
                  </tr>
                </thead>
                <tbody>
                  {payments.map((p) => (
                    <PaymentRow
                      key={p.id}
                      payment={p}
                      contacts={contacts}
                      selected={selectedPayment?.id === p.id}
                      onSelect={() => setSelectedPayment(p)}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {more !== "none" && (
            <div className="panel-body" style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
              <button type="button" className="btn btn-outline" onClick={showMore} disabled={more === "reading"}>
                Show more
              </button>
              {more === "failed" && <span role="alert" style={{ fontSize: "0.875rem" }}>Your node didn't answer. Try again.</span>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Request Payment Form ────────────────────────────────────────────────────

/**
 * Nobody can pay this node: only when it was read just now, and has no channel of any kind and none to
 * BitCorn being opened. The stats answer 200 with no channel in them also while the node was never read,
 * while its Lightning app is silent, and on BitCorn's own node. Anything not known is not "no".
 */
async function hasNoConnection(s: MemberStats): Promise<boolean> {
  if (s.treasury_channel !== null || !s.hub_pubkey || s.node_role === "treasury") return false;
  if (!s.lnd_live_read_ok || s.node_health?.read.staleness !== "fresh") return false;
  try {
    const [channels, pending] = await Promise.all([api.getChannels(), api.getPendingChannels()]);
    return channels.length === 0 && !pending.some((p) => p.status === "opening");
  } catch {
    return false;
  }
}

function RequestPaymentForm({
  rate,
  payments,
  onCreated,
}: {
  rate: number | null;
  payments: NetworkPayment[];
  onCreated: () => void;
}) {
  const [amount, setAmount] = useState("");
  const [memo, setMemo] = useState("");
  const [creating, setCreating] = useState(false);
  const [invoice, setInvoice] = useState<InvoiceResult | null>(null);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);

  // Receive capacity from treasury channel. roomToReceive is the server's one
  // figure, remote − the channel reserve (drive-mode P1 item 2). The gauge
  // reads it too (drive-mode P3, R40(7)).
  const [roomToReceive, setRoomToReceive] = useState<number | null>(null);
  const [channelCapacity, setChannelCapacity] = useState<number | null>(null);

  // Read on mount and again on each reset, so a new request after a paid one
  // sees the room that payment used up.
  const [noConnection, setNoConnection] = useState(false);
  const loadRoom = useCallback(() => {
    api.getMemberStats()
      .then((s) => {
        void hasNoConnection(s).then(setNoConnection);
        if (s.treasury_channel) {
          setRoomToReceive(s.treasury_channel.room_to_receive_sats);
          setChannelCapacity(s.treasury_channel.capacity_sats);
        }
      })
      .catch(() => setNoConnection(false));
  }, []);

  useEffect(() => {
    loadRoom();
  }, [loadRoom]);

  // The button comes back by itself once there is a connection, or nobody knows any more.
  useEffect(() => {
    if (!noConnection) return;
    const id = setInterval(loadRoom, 15_000);
    return () => clearInterval(id);
  }, [noConnection, loadRoom]);

  const sats = Number(amount) || 0;
  const box = useSatsBox(sats > 0);
  const usdPreview =
    rate && sats > 0
      ? `$${((sats / 100_000_000) * rate).toFixed(2)}`
      : null;

  // Drive-mode P3 (R40(7)): this is the RECEIVE form, so its gauge shows
  // room to receive over capacity, and receiving uses it up. (The Pay tab's
  // gauge keeps room to send, R34 item 5.)
  const currentReceivePct =
    roomToReceive != null && channelCapacity != null && channelCapacity > 0
      ? Math.round((roomToReceive / channelCapacity) * 100)
      : null;
  const projectedReceivePct =
    roomToReceive != null && channelCapacity != null && channelCapacity > 0 && sats > 0
      ? Math.max(0, Math.round(((roomToReceive - sats) / channelCapacity) * 100))
      : null;

  // One cap: room to receive. The 85% soft cap is removed (R18(5)).
  const hardCap = roomToReceive;
  const isOverHard = hardCap != null && sats > hardCap;

  const handleCreate = async () => {
    if (sats <= 0) return;
    setCreating(true);
    setError("");
    try {
      const result = await api.createNetworkInvoice({
        amount_sats: sats,
        memo: memo.trim() || undefined,
      });
      setInvoice(result);
      onCreated();
    } catch (err: any) {
      setError(err.message || "Failed to create invoice");
    } finally {
      setCreating(false);
    }
  };

  const handleCopy = () => {
    if (!invoice) return;
    void copyText(invoice.payment_request).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  const handleReset = () => {
    setInvoice(null);
    setAmount("");
    setMemo("");
    setCopied(false);
    loadRoom();
  };

  if (invoice) {
    const made = payments.find((p) => p.payment_hash === invoice.payment_hash);
    return (
      <div className="invoice-display">
        <div style={{ textAlign: "center" }}>
          <div style={{ margin: "16px 0 8px", fontSize: "1.25rem", fontWeight: 600 }}>
            {fmtSats(sats)}
            {invoice.amount_usd != null && (
              <span className="text-dim" style={{ fontSize: "0.875rem", marginLeft: 8 }}>
                (${invoice.amount_usd.toFixed(2)} USD)
              </span>
            )}
          </div>
          {memo && (
            <div className="text-dim" style={{ fontSize: "0.875rem", marginBottom: 12 }}>
              {memo}
            </div>
          )}
        </div>
        <Paid payment={made} />
        <div className="bolt11-text">{invoice.payment_request}</div>
        <WorksUntil at={made ? made.expires_at : invoice.expires_at} />
        <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
          <button className="btn btn-primary" onClick={handleCopy} style={{ flex: 1 }}>
            {copied ? "Copied!" : "Copy payment request"}
          </button>
          <button className="btn btn-outline" onClick={handleReset}>
            New payment request
          </button>
        </div>
      </div>
    );
  }

  return (
    <div>
      {/* Room-to-receive bar (R40(7)) */}
      {currentReceivePct != null && (
        <div style={{
          background: "var(--bg-1)", border: "1px solid var(--border)", borderRadius: 8,
          padding: "10px 14px", marginBottom: 10,
        }}>
          <div style={{ fontSize: "0.875rem", fontFamily: "var(--mono)", color: "var(--text-3)", marginBottom: 4 }}>
            Room to receive
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <div style={{ flex: 1, height: 8, background: "var(--bg)", borderRadius: 4, overflow: "hidden", border: "1px solid var(--border)" }}>
              <div style={{ width: `${Math.min(currentReceivePct, 100)}%`, height: "100%", background: "var(--green)" }} />
            </div>
            <span style={{ fontFamily: "var(--mono)", fontSize: "0.875rem", color: "var(--text-2)" }}>
              {currentReceivePct}% of your connection
            </span>
          </div>
        </div>
      )}

      {/* Receive capacity card (green-tinted) */}
      {roomToReceive != null && (
        <div style={{
          border: "1px solid var(--border)",
          background: "var(--bg-1)",
          borderRadius: 8, padding: 10, marginBottom: 12,
          display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12,
        }}>
          <div>
            <div style={{ fontSize: "0.875rem", fontFamily: "var(--mono)", color: "var(--text-3)" }}>
              Receive capacity
            </div>
            <div style={{ fontFamily: "var(--mono)", fontSize: "1.125rem", fontWeight: 600, color: "var(--green)", lineHeight: 1.2 }}>
              {roomToReceive.toLocaleString()}
              <span style={{ fontSize: "0.875rem", color: "var(--text-3)", fontWeight: 400, marginLeft: 4 }}>sats</span>
            </div>
          </div>
        </div>
      )}

      {/* Zero receive capacity — empty state */}
      {roomToReceive != null && roomToReceive === 0 && (
        <div className="alert critical" style={{ marginBottom: 12 }}>
          {/* Role-neutral by design (this page can't tell farmer from merchant;
             see 2026-07-09 role-mapping verification): both remedies named,
             neither role gets wrong advice. */}
          You can't receive right now — your channel is full on your side. Room to
          receive opens as you send, or you can withdraw funds to make room now.
        </div>
      )}

      <label className="form-label">Amount</label>
      <div style={{ position: "relative", marginBottom: 6 }}>
        <input
          aria-label="Amount"
          type="text"
          inputMode="numeric"
          className="form-input"
          placeholder="e.g. 10,000"
          value={sats > 0 ? sats.toLocaleString() : box.typed ?? amount}
          onChange={(e) => setAmount(box.read(e.target.value))}
          style={{ paddingRight: usdPreview ? 90 : 42 }}
        />
        <span style={{
          position: "absolute", right: 12, top: "50%", transform: "translateY(-50%)",
          fontSize: "0.875rem", color: "var(--text-3)", fontFamily: "var(--mono)", pointerEvents: "none",
          display: "flex", gap: 6, alignItems: "center",
        }}>
          {usdPreview && <span>{usdPreview}</span>}
          <span>sats</span>
        </span>
      </div>

      {box.typed !== null && <NotSats typed={box.typed} usdPerBtc={rate} />}

      {/* Capacity warning */}
      {isOverHard && (
        <div className="alert critical" style={{ marginBottom: 10, fontSize: "0.875rem" }}>
          Amount exceeds receive capacity ({hardCap?.toLocaleString()} sats). Payment cannot succeed.
        </div>
      )}

      {/* Projected channel state */}
      {projectedReceivePct != null && !isOverHard && (
        <div style={{
          background: "var(--bg-1)", borderLeft: "2px solid var(--green)",
          padding: 8, fontSize: "0.875rem", color: "var(--text-2)", marginBottom: 12,
        }}>
          After receive: <strong style={{ color: "var(--green)" }}>
            {currentReceivePct}% → {projectedReceivePct}% room to receive
          </strong>
        </div>
      )}

      <label className="form-label">Memo (optional)</label>
      <input
        aria-label="Memo"
        type="text"
        className="form-input"
        placeholder="What's this payment for?"
        value={memo}
        onChange={(e) => setMemo(e.target.value)}
        maxLength={200}
        style={{ marginBottom: 16 }}
      />

      {error ? (
        <div className="alert warning" style={{ marginBottom: 12 }}>
          {error}
        </div>
      ) : null}

      {/* Ethan, 2026-12-30. */}
      {noConnection && (
        <p id="no-connection" style={{ marginBottom: 12, fontSize: "0.875rem" }}>
          You can't get paid here yet. Your node has no connection to BitCorn. Set one up on{" "}
          <Link to="/dashboard?focus=connection" className="support-link">My Dashboard</Link> first.
        </p>
      )}

      <button
        className="btn btn-primary"
        onClick={handleCreate}
        disabled={sats <= 0 || creating || isOverHard || noConnection}
        aria-describedby={noConnection ? "no-connection" : undefined}
      >
        {creating ? "Creating..." : "Create Payment Request"}
      </button>
    </div>
  );
}

// ─── Pay Invoice Form ────────────────────────────────────────────────────────

function PayInvoiceForm({
  rate,
  contacts,
  onPaid,
}: {
  rate: number | null;
  contacts: Contact[];
  onPaid: () => void;
}) {
  const [bolt11, setBolt11] = useState("");
  // The decoded invoice carries the exact string it was decoded from, so what
  // the preview and the confirmation show is tied to what gets paid (A1).
  const [decoded, setDecoded] = useState<(DecodedInvoice & { request: string }) | null>(null);
  const [decoding, setDecoding] = useState(false);
  // Every edit bumps this; a decode answer for an older text is dropped.
  const decodeSeq = useRef(0);
  // The request the open confirmation shows — the only one handlePay may send.
  const shownRequest = useRef<string | null>(null);
  const [paying, setPaying] = useState(false);
  const [result, setResult] = useState<PaymentResult | null>(null);
  const [error, setError] = useState("");
  const debounceRef = useRef<ReturnType<typeof setTimeout>>();

  // Send capacity from treasury channel. roomToSend is the server's one figure,
  // local − the channel reserve (drive-mode P1 item 2) — the same number the
  // server's pay pre-check refuses above, and the gauge's (R34 item 5).
  const [roomToSend, setRoomToSend] = useState<number | null>(null);
  const [channelCapacity, setChannelCapacity] = useState<number | null>(null);

  // Read on mount, after each pay attempt and on each reset, so the next
  // payment is gated by the room the last one left.
  const loadRoom = useCallback(() => {
    api.getMemberStats()
      .then((s) => {
        if (s.treasury_channel) {
          setRoomToSend(s.treasury_channel.room_to_send_sats);
          setChannelCapacity(s.treasury_channel.capacity_sats);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    loadRoom();
  }, [loadRoom]);

  useEffect(() => {
    const trimmed = bolt11.trim();
    const seq = ++decodeSeq.current;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    // The old preview no longer describes the text box: clear it at once, so
    // Confirm & Pay is disabled until this text's own decode arrives.
    setDecoded(null);
    if (!trimmed || trimmed.length < 20) {
      setDecoding(false);
      setError("");
      return;
    }
    setDecoding(true);
    setError("");

    debounceRef.current = setTimeout(async () => {
      try {
        const d = await api.decodeInvoice(trimmed);
        if (seq !== decodeSeq.current) return;
        setDecoded({ ...d, request: trimmed });
      } catch (err: any) {
        if (seq !== decodeSeq.current) return;
        setDecoded(null);
        setError(err.message || "Invalid invoice");
      } finally {
        if (seq === decodeSeq.current) setDecoding(false);
      }
    }, 300);
  }, [bolt11]);

  // Confirmation step for the outflow. The x-bitcorn-confirm header is NOT
  // built here — apiFetch derives it from the serialized body. This is only the
  // human gate: show the amount and destination, require the amount typed.
  const confirm = useActionConfirm();

  const openPayConfirm = () => {
    if (!decoded) return;
    shownRequest.current = decoded.request;
    confirm.open(
      summarizePayInvoice({
        amountSats: decoded.tokens,
        // The whole key: the dialog shortens it itself.
        destination: findContact(decoded.destination, contacts)?.name ?? decoded.destination,
        memo: decoded.description || undefined,
        maxFeeSats: decoded.max_fee_sats,
      }),
    );
  };

  const handlePay = async () => {
    // Pay only the request the confirmation showed, and only while the text
    // box still holds it (A1). Thrown, so the modal shows it; nothing is sent.
    const shown = shownRequest.current;
    if (!shown || bolt11.trim() !== shown) {
      throw new Error("The payment request changed after it was shown. Nothing was sent.");
    }
    setPaying(true);
    setError("");
    setResult(null);
    try {
      const res = await api.payNetworkInvoice(shown);
      setResult(res);
      if (res.ok) onPaid();
      // An unknown outcome is a pending row in the history: show it there too.
      if (res.outcome === "unknown") onPaid();
    } catch (err: any) {
      // A confirmation failure is RETHROWN so the modal renders it — the
      // operator is looking at the modal, and a 409 in particular needs the
      // "this is a bug" framing rather than this page's generic error line.
      if (classifyConfirmError(err)) throw err;
      setError(err.message || "Payment failed");
      // A failed payment, or a lost answer, may still have written a row:
      // reload the history so it shows without a remount.
      onPaid();
    } finally {
      setPaying(false);
      loadRoom();
    }
  };

  const handleReset = () => {
    setBolt11("");
    setDecoded(null);
    setResult(null);
    setError("");
    loadRoom();
  };

  // Approved copy (Ethan, 2026-12-17, lightning-tx ruling 2): the node lost
  // contact mid-payment, so it is neither sent nor failed yet.
  if (result && result.outcome === "unknown") {
    return (
      <div className="payment-result">
        <div style={{ fontSize: "1.25rem", fontWeight: 600, marginBottom: 8 }}>
          Payment not confirmed yet
        </div>
        <div className="text-dim">
          Your node lost contact with this payment while it was on its way. It may still complete. Check Payment History before paying again.
        </div>
        <button className="btn btn-outline" onClick={handleReset} style={{ marginTop: 16 }}>
          New Payment
        </button>
      </div>
    );
  }

  // Success only: a failed payment answers 402, which apiFetch throws, so its
  // reason shows in the warning line below.
  if (result?.ok) {
    return (
      <div className="payment-result success">
        <div style={{ fontSize: "1.25rem", fontWeight: 600, marginBottom: 8 }}>
          Payment Sent!
        </div>
        <div>
          <strong>Amount:</strong> {fmtSats(result.amount_sats)}
          {result.amount_usd != null && (
            <span className="text-dim"> (${result.amount_usd.toFixed(2)})</span>
          )}
        </div>
        <div>
          <strong>Fee:</strong> {result.fee_sats === 0 && result.fee_msats ? UNDER_ONE_SAT : fmtSats(result.fee_sats)}
        </div>
        <div>
          <strong>To:</strong> <span className="ident">{resolveContactName(result.destination, contacts)}</span>
        </div>
        {result.memo && (
          <div>
            <strong>Memo:</strong> {result.memo}
          </div>
        )}
        <div style={{ marginTop: 8 }}>
          <TechnicalDetails>
            <TechRow label="Payment hash"><span className="ident">{result.payment_hash}</span></TechRow>
          </TechnicalDetails>
        </div>
        <button className="btn btn-outline" onClick={handleReset} style={{ marginTop: 16 }}>
          New Payment
        </button>
      </div>
    );
  }

  const usdPreview =
    rate && decoded && decoded.tokens
      ? `$${((decoded.tokens / 100_000_000) * rate).toFixed(2)}`
      : null;

  // Channel state percentages: room to send over capacity (R34 item 5).
  // Paying spends from your side, so room to send falls by the amount.
  const currentLocalPct =
    roomToSend != null && channelCapacity != null && channelCapacity > 0
      ? Math.round((roomToSend / channelCapacity) * 100)
      : null;
  const decodedAmount = decoded?.tokens ?? 0;
  const projectedLocalPct =
    roomToSend != null && channelCapacity != null && channelCapacity > 0 && decodedAmount > 0
      ? Math.max(0, Math.round(((roomToSend - decodedAmount) / channelCapacity) * 100))
      : null;

  // One cap: room to send. The 85% soft cap is removed (R18(5)).
  const hardCap = roomToSend;
  const isOverHard = hardCap != null && decodedAmount > hardCap;

  return (
    <div>
      {/* Channel state bar */}
      {currentLocalPct != null && (
        <div style={{
          background: "var(--bg-1)", border: "1px solid var(--border)", borderRadius: 8,
          padding: "10px 14px", marginBottom: 10,
        }}>
          <div style={{ fontSize: "0.875rem", fontFamily: "var(--mono)", color: "var(--text-3)", marginBottom: 4 }}>
            Current channel
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <div style={{ flex: 1, height: 8, background: "var(--bg)", borderRadius: 4, overflow: "hidden", border: "1px solid var(--border)" }}>
              <div style={{ width: `${Math.min(currentLocalPct, 100)}%`, height: "100%", background: "var(--amber)" }} />
            </div>
            <span data-testid="capacity-text" style={{ fontFamily: "var(--mono)", fontSize: "0.875rem", color: "var(--text-2)" }}>
              {currentLocalPct}% available to send
            </span>
          </div>
        </div>
      )}

      {/* Send capacity card (amber-tinted). PR3-7: the tint and border carry the
          amber; the number is --text (light --amber is 2.68:1 on --bg-1). */}
      {roomToSend != null && (
        <div style={{
          border: "1px solid var(--border)",
          background: "var(--bg-1)",
          borderRadius: 8, padding: 10, marginBottom: 12,
          display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12,
        }}>
          <div>
            <div style={{ fontSize: "0.875rem", fontFamily: "var(--mono)", color: "var(--text-3)" }}>
              Send capacity
            </div>
            <div data-testid="capacity-text" style={{ fontFamily: "var(--mono)", fontSize: "1.125rem", fontWeight: 600, color: "var(--text)", lineHeight: 1.2 }}>
              {roomToSend.toLocaleString()}
              <span style={{ fontSize: "0.875rem", color: "var(--text-3)", fontWeight: 400, marginLeft: 4 }}>sats</span>
            </div>
          </div>
        </div>
      )}

      {/* Zero send capacity — empty state */}
      {roomToSend != null && roomToSend === 0 && (
        <div className="alert critical" style={{ marginBottom: 12 }}>
          {/* Role-neutral by design — see the receive-side note above. */}
          You can't send right now — your sending balance is empty. Top up from your
          Bitcoin balance, or funds you receive become available to send.
        </div>
      )}

      <label className="form-label">Payment request</label>
      <div className="text-dim" style={{ fontSize: "0.875rem", marginBottom: 6 }}>
        Paste the payment request you were sent — it starts with lnbc.
      </div>
      <textarea
        aria-label="Payment request"
        className="form-input payment-request-input"
        rows={4}
        placeholder="lnbc..."
        value={bolt11}
        onChange={(e) => setBolt11(e.target.value)}
        style={{ fontFamily: "var(--font-id)", resize: "vertical", marginBottom: 12 }}
      />

      {decoding && <div className="text-dim" style={{ marginBottom: 12 }}>Reading payment request…</div>}

      {decoded && (
        <div className="payment-preview">
          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
            <span>Amount</span>
            <span style={{ fontWeight: 600 }}>
              {fmtSats(decoded.tokens)}
              {usdPreview && <span className="text-dim" style={{ marginLeft: 6 }}>{usdPreview}</span>}
            </span>
          </div>
          {/* The most this payment can cost, before it is sent (drive-mode P1
              item 4, D1.6): the server's limit, 10 sats + 1%, rounded up. */}
          {decoded.max_fee_sats != null && (
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
              <span>Most in fees</span>
              <span>
                {fmtSats(decoded.max_fee_sats)}
                {rate != null && (
                  <span className="text-dim" style={{ marginLeft: 6 }}>
                    ${((decoded.max_fee_sats / 100_000_000) * rate).toFixed(2)}
                  </span>
                )}
              </span>
            </div>
          )}
          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
            <span>To</span>
            <span className="td-mono ident" style={{ fontSize: "0.875rem" }}>
              {resolveContactName(decoded.destination, contacts)}
            </span>
          </div>
          {decoded.description && (
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
              <span>Memo</span>
              <span>{decoded.description}</span>
            </div>
          )}
          {decoded.expires_at && (
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <span>Expires</span>
              <span className="text-dim">{new Date(decoded.expires_at).toLocaleString()}</span>
            </div>
          )}
        </div>
      )}

      {/* Capacity warning (after decode) */}
      {decoded && isOverHard && (
        <div className="alert critical" style={{ marginBottom: 10, fontSize: "0.875rem" }}>
          This is more than you can send ({hardCap?.toLocaleString()} sats). Top up first.
        </div>
      )}

      {/* Projected channel state (after decode) */}
      {decoded && projectedLocalPct != null && !isOverHard && (
        <div style={{
          background: "var(--bg-1)", borderLeft: "2px solid var(--amber)",
          padding: 8, fontSize: "0.875rem", color: "var(--text-2)", marginBottom: 12,
        }}>
          After send: <strong data-testid="capacity-text" style={{ color: "var(--text)" }}>
            {currentLocalPct}% → {projectedLocalPct}% available to send
          </strong>
        </div>
      )}

      {error ? (
        <div className="alert warning" style={{ marginBottom: 12 }}>
          {error}
        </div>
      ) : null}

      <button
        className="btn btn-primary"
        onClick={openPayConfirm}
        disabled={!decoded || paying || isOverHard}
      >
        {paying ? "Paying..." : "Confirm & Pay"}
      </button>

      <ActionConfirmModal controller={confirm} onConfirm={handlePay} />
    </div>
  );
}

// ─── Fee text ────────────────────────────────────────────────────────────────

/** A fee that isn't nothing and isn't a whole sat. */
const UNDER_ONE_SAT = "Under 1 sat";

/** One string per fee state (drive-mode P1 item 5): a zero fee, a pending
 *  payment and a failed one read differently, where all three used to be "—". */
function feeText(p: NetworkPayment): string {
  switch (p.fee_state) {
    case "paid": return fmtSats(p.fee_sats);
    case "under_one": return UNDER_ONE_SAT;
    case "zero": return fmtSats(0);
    case "pending": return "Pending";
    case "failed": return "None (failed)";
    default: return "\u2014";
  }
}

// ─── What a row is ───────────────────────────────────────────────────────────

/** A request that nobody has paid. "Received" is for money that came (Ethan, 2026-12-30). */
const isUnpaidRequest = (p: NetworkPayment) => p.direction === "receive" && (p.status === "pending" || p.status === "expired");

const directionOf = (p: NetworkPayment): string => (p.direction === "send" ? "Sent" : isUnpaidRequest(p) ? "Requested" : "Received");

function statusOf(p: NetworkPayment): { label: string; cls: string } {
  switch (p.status) {
    case "pending": return { label: isUnpaidRequest(p) ? "Not paid yet" : "Pending", cls: "badge-amber" };
    case "succeeded": return { label: "Success", cls: "badge-green" };
    case "failed": return { label: "Failed", cls: "badge-red" };
    case "expired": return { label: "Expired", cls: "badge-muted" };
    default: return { label: p.status, cls: "badge-muted" };
  }
}

/** Ethan, 2026-12-31. The element stands there before the money comes, so that a screen reader says it. */
function Paid({ payment: p }: { payment: NetworkPayment | undefined }) {
  return (
    <div role="status" style={{ textAlign: "center", fontSize: "1.25rem", fontWeight: 600 }}>
      {p?.direction === "receive" && p.status === "succeeded" ? "Paid." : null}
    </div>
  );
}

/** Under a request's code. Nothing once it is paid, or over. Ethan, 2026-12-31. */
function WorksUntil({ at }: { at: number | null }) {
  const now = Date.now();
  if (!at || at <= now) return null;
  const time = new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  return <p style={{ marginTop: 8, fontSize: "0.875rem" }}>Works until {time} {dayWord(at, now)}.</p>;
}

// ─── Payment Detail ──────────────────────────────────────────────────────────

function PaymentDetail({
  payment: p,
  contacts,
  rate,
  onClose,
  onDeleted,
}: {
  payment: NetworkPayment;
  contacts: Contact[];
  rate: number | null;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const handleCopy = () => {
    if (!p.payment_request) return;
    void copyText(p.payment_request).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  const handleDelete = async () => {
    setDeleting(true);
    setDeleteError(null);
    try {
      await api.deletePayment(p.id);
      onDeleted();
    } catch (e: any) {
      setDeleteError(e.message ?? "Failed to delete");
    } finally {
      setDeleting(false);
    }
  };

  // Not a succeeded row (an audit record), and not a pending send: it may
  // still settle, and the server refuses it (lightning-tx A7).
  const canDelete = p.status !== "succeeded" && !(p.direction === "send" && p.status === "pending");

  const dirLabel = directionOf(p);
  const dirGlyph = p.direction === "send" ? "↑" : "↓";
  const sBadge = statusOf(p);

  return (
    <div className="invoice-display" style={{ position: "relative" }}>
      {/* X close button — top right */}
      <button
        onClick={onClose}
        style={{
          position: "absolute",
          top: 8,
          right: 8,
          background: "none",
          border: "none",
          color: "var(--text-3)",
          fontSize: "1.25rem",
          cursor: "pointer",
          padding: "4px 8px",
          lineHeight: 1,
        }}
        title="Close"
      >
        ✕
      </button>

      <div style={{ textAlign: "center", margin: "16px 0 8px", fontSize: "1.25rem", fontWeight: 600 }}>
        {fmtSats(p.amount_sats)}
        {p.amount_usd != null && (
          <span className="text-dim" style={{ fontSize: "0.875rem", marginLeft: 8 }}>
            (${p.amount_usd.toFixed(2)} USD)
          </span>
        )}
      </div>
      <Paid payment={p} />

      <div className="payment-preview" style={{ marginBottom: 12 }}>
        <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
          <span>Direction</span>
          <span><span aria-hidden="true" style={{ marginRight: 4 }}>{dirGlyph}</span>{dirLabel}</span>
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
          <span>Status</span>
          <span className={`badge ${sBadge.cls}`}>{sBadge.label}</span>
        </div>
        {p.direction === "send" && (
          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
            <span>Fee</span>
            <span>{feeText(p)}</span>
          </div>
        )}
        {p.counterparty_pubkey && (
          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
            <span>{p.direction === "send" ? "To" : "From"}</span>
            <span className="td-mono ident" style={{ fontSize: "0.875rem" }}>
              {resolveContactName(p.counterparty_pubkey, contacts)}
            </span>
          </div>
        )}
        {p.memo && (
          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
            <span>Memo</span>
            <span>{p.memo}</span>
          </div>
        )}
        <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
          <span>Date</span>
          <span className="text-dim">{new Date(p.created_at).toLocaleString()}</span>
        </div>
        {p.settled_at && (
          <div style={{ display: "flex", justifyContent: "space-between" }}>
            <span>Settled</span>
            <span className="text-dim">{new Date(p.settled_at).toLocaleString()}</span>
          </div>
        )}
      </div>

      <div style={{ marginBottom: 12 }}>
        <TechnicalDetails>
          <TechRow label="Payment hash"><span className="ident">{p.payment_hash}</span></TechRow>
        </TechnicalDetails>
      </div>

      {/* BOLT11 string + copy for received invoices */}
      {p.payment_request && p.direction === "receive" && (
        <>
          <div className="bolt11-text">{p.payment_request}</div>
          <WorksUntil at={p.expires_at} />
          <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
            <button className="btn btn-primary" onClick={handleCopy} style={{ flex: 1 }}>
              {copied ? "Copied!" : "Copy payment request"}
            </button>
            {canDelete && (
              <button className="btn btn-danger" onClick={handleDelete} disabled={deleting}>
                {deleting ? "Deleting..." : "Delete"}
              </button>
            )}
          </div>
        </>
      )}

      {/* Delete button for failed sent payments */}
      {p.direction === "send" && canDelete && (
        <button className="btn btn-danger" onClick={handleDelete} disabled={deleting} style={{ marginTop: 4 }}>
          {deleting ? "Deleting..." : "Delete"}
        </button>
      )}

      {deleteError && (
        <div style={{ color: "var(--red)", fontSize: "0.875rem", marginTop: 8 }}>{deleteError}</div>
      )}
    </div>
  );
}

// ─── Payment Row ─────────────────────────────────────────────────────────────

/** A value with no length limit: it may wrap, mid-word if it must. */
const FREE_TEXT: CSSProperties = { whiteSpace: "normal", overflowWrap: "anywhere", minWidth: 0 };

function PaymentRow({
  payment: p,
  contacts,
  selected,
  onSelect,
}: {
  payment: NetworkPayment;
  contacts: Contact[];
  selected: boolean;
  onSelect: () => void;
}) {
  // D3: direction is not an error or a success, so both badges are neutral
  // and an arrow carries the direction.
  const dirBadge = { label: directionOf(p), glyph: p.direction === "send" ? "↑" : "↓", cls: "badge-muted" };
  const sBadge = statusOf(p);

  return (
    <tr
      onClick={onSelect}
      className={selected ? "row-selected" : ""}
      style={{ cursor: "pointer" }}
    >
      <td className="td-primary">
        <span className={`badge ${dirBadge.cls}`}>
          <span aria-hidden="true" style={{ marginRight: 4 }}>{dirBadge.glyph}</span>
          {dirBadge.label}
        </span>
      </td>
      <td data-label="Status"><span className={`badge ${sBadge.cls}`}>{sBadge.label}</span></td>
      <td data-label="Amount" className="td-num">
        {fmtSats(p.amount_sats)}
        {p.amount_usd != null && (
          <div className="text-dim" style={{ fontSize: "0.875rem" }}>
            ${p.amount_usd.toFixed(2)}
          </div>
        )}
      </td>
      <td data-label="Fee" className="td-num">{feeText(p)}</td>
      {/* A card cell keeps its value on one line (styles.css PHONE TABLES);
          a name or memo has no length limit, so these two may wrap. */}
      <td data-label="With" className="td-mono ident" style={{ fontSize: "0.875rem" }}>
        <span style={FREE_TEXT}>
          {p.counterparty_pubkey
            ? resolveContactName(p.counterparty_pubkey, contacts)
            : "\u2014"}
        </span>
      </td>
      <td data-label="Memo"><span style={FREE_TEXT}>{p.memo || "\u2014"}</span></td>
      <td data-label="Date" className="text-dim" style={{ whiteSpace: "nowrap" }}>
        {new Date(p.created_at).toLocaleDateString()}
      </td>
    </tr>
  );
}
