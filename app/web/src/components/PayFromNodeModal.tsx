// "I have BTC" payment-path modal (decision 2026-06-11 §2).
//
// Two paths from a chooser:
//   • Pay from this node (primary) — preview amount/destination/fee, one
//     "Confirm send" → POST /api/subscription/pay-from-node, txid on
//     success. Matches the WithdrawBitcoin quote→confirm precedent: one
//     explicit confirm for an ordinary send. The server may refuse a send
//     it cannot make as shown (decisions/2026-11-05-pay-from-node-…, D1–D3),
//     and each refusal the member can resolve is a further step: an earlier
//     payment not yet credited (repeat_ack), a price above the one last
//     acknowledged (price_ack), or details that changed (back to confirm).
//   • I have BTC elsewhere (secondary) — BIP-21 anchor handoff.
//
// The POST ECHOES the price and address this modal rendered — `target`,
// from the prop until a refusal says they changed, then from a fresh quote
// — and the server compares them with its own and sends only its own. It also
// echoes the network fee and its rate: the payment goes out at that rate, or, when
// the fee has moved too far since, comes back here with the new one. Without a fee
// there is nothing to confirm (Ethan, 2026-12-29).
//
// Amounts follow the amount rule through slice 1's formatter (member-first-
// run-ui slice 5, ruling (6)): dollars over sats in the preview, "$X (N sats)"
// in a sentence, past amounts in sats only. The modal fetches the BTC/USD rate
// itself; when there is none it shows sats and says why (rate.ts).
//
// Rendered through a portal to document.body (G3 ruling R1, 2026-11-06): at
// the Settings mount the modal sat inside SubscriptionPanel's card, which made
// the card the overlay's containing block, so the overlay dimmed only the
// content column and the dialog sat low, its buttons cut off at 1440×900.
// Out of every card, the fixed overlay is the viewport at every mount site
// (the same mechanism and fix as ActionConfirmModal, ruling ll).
//
// State lives in the pure reducer (payModalMachine.ts); this component
// renders each step and drives the side effects (rate and fee quote fetch,
// the POST, clipboard). The panel's existing 15s status poll performs the
// prepay→current (or lapsed→current) transition — the send is an
// ordinary on-chain payment as far as the detector is concerned, so no
// bespoke pending-poll here.

import { Fragment, useEffect, useReducer, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { formatDistanceToNow } from "date-fns";
import {
  api,
  type ExchangeRate,
  type SubscriptionStatusApplicable,
  type PayFromNodeBody,
  type PayFromNodeQuote,
} from "../api/client";
import { rateNote, RATE_NONE_SENTENCE } from "../api/rate";
import { bip21Uri } from "./bip21";
import { classifyConfirmError } from "./actionConfirm/confirmErrors";
import { copyText } from "./copyText";
import {
  INITIAL_PAY_MODAL_STATE,
  acksOf,
  reducePayModal,
  type PayModalAcks,
} from "./payModalMachine";
import { Amount, usableUsd } from "./amount/Amount";
import { formatSats } from "./amount/amountDescriptor";
import { inlineAmount } from "./amount/inlineAmount";
import { payErrorMessage, payMayBeOut, quoteErrorMessage } from "./subscriptionPayMessages";
import { depositAddressDisplay, trustCopy, trustStateOfRefusal, type TrustState } from "./paymentTrust";
import { OTHER_WAYS_PATH } from "./membership/membershipDescriptor";
import { useDialogKeyboard } from "./useDialogKeyboard";
import { Icon } from "./icons";

// This modal's wording for a missing confirmation (G3 ruling R8).
const CONFIRMATION_REQUIRED_MESSAGE = "Not confirmed. Nothing was sent. Close this window and try again.";

// member-first-run-ui slice 5, ruling (6): the window's name, and the one
// line on when a payment lands, which replaced the "~15–30 seconds" sentences.
const DIALOG_LABEL = "Pay membership";
const CONFIRMS_LINE = "It usually confirms within an hour, and your membership updates soon after.";

/** An address cut into groups of `size` (slice 5, ruling (5)). */
export function addressGroups(address: string, size = 4): string[] {
  const out: string[] = [];
  for (let i = 0; i < address.length; i += size) out.push(address.slice(i, i + size));
  return out;
}

/** The FULL address, its groups separated by spaces; each group is nowrap, so
 *  a line breaks only between groups, never inside one (G3 ruling R2). */
function AddressGroups({ address }: { address: string }) {
  if (!address) return <>—</>;
  const groups = addressGroups(address);
  return (
    <>
      {groups.map((g, i) => (
        <Fragment key={i}>
          {i > 0 ? " " : null}
          <span className="sub-pay-address-group">{g}</span>
        </Fragment>
      ))}
    </>
  );
}

function truncMiddle(s: string, head = 12, tail = 8): string {
  if (!s) return "—";
  if (s.length <= head + tail + 1) return s;
  return `${s.slice(0, head)}…${s.slice(-tail)}`;
}

export default function PayFromNodeModal({
  status,
  onClose,
  startAt,
}: {
  // Only price_sats + deposit_address are read, so the prop is narrowed
  // to that Pick. The panel's full-status call site still satisfies it.
  // treasury-price-trust C15: the proxy's labels ride along, so the modal can
  // refuse to render the address (or its BIP-21 URI) from a status that is not
  // verified and pinned, whichever surface opened it.
  status: Pick<
    SubscriptionStatusApplicable,
    "price_sats" | "deposit_address" | "treasury_signature" | "treasury_signature_reason" | "treasury_pay_refusal"
  >;
  onClose: () => void;
  /** member-first-run-ui slice 4, R1: "this-node" opens straight at "Pay from
   *  this node" (the Membership panel's "Renew from your node"); Back still
   *  reaches the chooser. Omitted, the modal opens at the chooser. */
  startAt?: "this-node";
}) {
  const [state, dispatch] = useReducer(reducePayModal, startAt === "this-node" ? { step: "confirm" } : INITIAL_PAY_MODAL_STATE);
  const [quote, setQuote] = useState<PayFromNodeQuote | null>(null);
  /** Why there is no fee to show, in a sentence; null while there is no error. */
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [quoteTry, setQuoteTry] = useState(0);
  // treasury-price-trust (spec §4 R8): a quote refused because the status is
  // not verified, or names a target this node won't pay. The state shows and
  // no confirm is offered.
  const [quoteRefusal, setQuoteRefusal] = useState<TrustState | null>(null);
  const [copied, setCopied] = useState(false);
  // What is rendered, and therefore what is echoed.
  const [target, setTarget] = useState({
    price_sats: status.price_sats,
    deposit_address: status.deposit_address,
  });
  // The BTC/USD rate, fetched here. A failed fetch is the rate-none state.
  const [rate, setRate] = useState<ExchangeRate | null>(null);
  const [rateFailed, setRateFailed] = useState(false);

  // While the payment is being sent the window stays: closed, it couldn't say how that ended.
  const cardRef = useRef<HTMLDivElement>(null);
  useDialogKeyboard(cardRef, { step: state.step, locked: state.step === "sending", onClose });

  useEffect(() => {
    let cancelled = false;
    api
      .getExchangeRate()
      .then((r) => { if (!cancelled) setRate(r); })
      .catch(() => { if (!cancelled) setRateFailed(true); });
    return () => { cancelled = true; };
  }, []);

  const usdRate = usableUsd(rate);
  // Amounts through slice 1's formatter (member-first-run-ui slice 5, ruling
  // (6)): in a sentence or a button, "$X (N sats)" (inlineAmount); in the
  // preview's rows, <Amount>, dollars over sats. A sentence's amount renders as
  // one unbreakable unit, so it never wraps inside itself on a phone (G3
  // ruling R2; .sub-amount in styles.css).
  const amount = (sats: number) => (
    <span className="sub-amount">{inlineAmount(sats, usdRate)}</span>
  );
  // A past amount (a payment already sent, a price already agreed) in sats
  // only: today's rate would misstate what it was (G3 ruling R7).
  const satsOnly = (sats: number) => (
    <span className="sub-amount">{formatSats(sats)}</span>
  );
  const note = rateFailed ? RATE_NONE_SENTENCE : rateNote(rate);
  // The rate's note on every step that shows an amount (G3 ruling R7). A step
  // whose amounts are all past, in sats only, takes only the no-rate sentence:
  // "Price as of …" beside no dollar figure would date nothing.
  const rateLine = (showsDollars: boolean) => {
    const line = showsDollars || note === RATE_NONE_SENTENCE ? note : null;
    return line ? <p className="sub-fineprint" style={{ marginTop: 10 }}>{line}</p> : null;
  };

  // Fetch the fee when the preview (confirm step) opens, or opens again. It is part
  // of what is confirmed, so there is no Confirm without it.
  useEffect(() => {
    if (state.step !== "confirm") return;
    let cancelled = false;
    setQuote(null);
    setQuoteError(null);
    setQuoteRefusal(null);
    api
      .getPayFromNodeQuote()
      .then((q) => { if (!cancelled) setQuote(q); })
      .catch((e: any) => {
        if (cancelled) return;
        const refusal = trustStateOfRefusal(e?.code, e?.body);
        if (refusal) setQuoteRefusal(refusal);
        else setQuoteError(quoteErrorMessage(e?.code));
      });
    return () => { cancelled = true; };
  }, [state.step, quoteTry]);

  // One send, carrying the echo and the acknowledgements given so far in this
  // session. Each refusal the member can resolve becomes a step.
  async function send(acks: PayModalAcks) {
    if (!quote) return; // Confirm needs one, and it stays through the steps in between.
    const body: PayFromNodeBody = {
      amount_sats: target.price_sats,
      deposit_address: target.deposit_address,
      fee_rate: quote.fee_rate,
      estimated_fee_sats: quote.estimated_fee_sats,
      ...(acks.repeat ? { repeat_acknowledged: true as const } : {}),
      ...(acks.price ? { price_acknowledged: true as const } : {}),
    };
    try {
      const { txid } = await api.payFromNode(body);
      dispatch({ t: "success", txid });
    } catch (e: any) {
      // A confirmation refusal (400 required / 409 mismatch) renders through
      // the shared classifier, so a 409 reads as the bug it is, never as
      // "try again" (actionConfirm/confirmErrors.ts).
      //
      // Two overrides in this modal only (G3 ruling R8; confirmErrors.ts's
      // shared copy is unchanged): "required" tells the member to close and
      // retry, since this modal has no fields to fill in, and "mismatch"
      // offers no Try again, because repeating it fails the same way.
      const confirmView = classifyConfirmError(e);
      if (confirmView) {
        const message =
          confirmView.kind === "required"
            ? CONFIRMATION_REQUIRED_MESSAGE
            : `${confirmView.title}. ${confirmView.detail}`;
        const code = confirmView.kind === "mismatch" ? "confirmation_mismatch" : "confirmation_required";
        dispatch({ t: "error", message, code });
        return;
      }
      const b = e?.body ?? {};
      if (e?.code === "repeat_unacknowledged" && b.marker) {
        dispatch({ t: "refused_repeat", marker: b.marker });
      } else if (e?.code === "price_above_acknowledged" && typeof b.price_sats === "number") {
        dispatch({
          t: "refused_price",
          previousPrice: typeof b.acknowledged_price_sats === "number" ? b.acknowledged_price_sats : null,
          newPrice: b.price_sats,
        });
      } else if (e?.code === "fee_changed") {
        setQuote(null);
        setQuoteTry((n) => n + 1);
        dispatch({ t: "fee_changed" }); // → confirm, with the new fee
      } else if (e?.code === "pay_target_changed") {
        try {
          const q = await api.getPayFromNodeQuote();
          setTarget({ price_sats: q.amount_sats, deposit_address: q.deposit_address });
          dispatch({ t: "target_changed" });
        } catch {
          dispatch({ t: "error", message: payErrorMessage("pay_target_changed"), code: "pay_target_changed" });
        }
      } else {
        const mayBeOut = payMayBeOut(e);
        dispatch({
          t: "error",
          message: payErrorMessage(e?.code, e?.detail, mayBeOut ? { ...b, may_have_been_sent: true } : e?.body),
          code: mayBeOut ? "may_have_been_sent" : e?.code,
          // LND's own words, one tap away. The S1–S6 states say it all themselves.
          detail: trustStateOfRefusal(e?.code, e?.body) ? undefined : e?.detail ?? e?.message,
        });
      }
    }
  }

  function handleConfirm() {
    const acks = acksOf(state);
    dispatch({ t: "confirm" }); // → sending (also disables the button)
    void send(acks);
  }

  function handleAckRepeat() {
    const acks = { ...acksOf(state), repeat: true };
    dispatch({ t: "ack_repeat" }); // → sending, repeat acknowledged
    void send(acks);
  }

  function handleAckPrice() {
    const acks = { ...acksOf(state), price: true };
    dispatch({ t: "ack_price" }); // → sending, price acknowledged
    void send(acks);
  }

  function handleCopyTxid(txid: string) {
    void copyText(txid).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    });
  }

  // treasury-price-trust C15: a status not verified and pinned shows its
  // S-state and a Close button — no chooser, no address, no BIP-21 URI.
  const display = depositAddressDisplay({ ...status, applicable: true });
  if (!display.show) {
    const s = display.state;
    const copy = s
      ? trustCopy(s, s.state === "S4_price_above_cap" ? inlineAmount(s.price_sats, usdRate) : undefined)
      : null;
    return createPortal(
      <div className="dialog-overlay" role="dialog" aria-modal="true" aria-label={DIALOG_LABEL}>
        <div className="dialog-card sub-pay-modal" ref={cardRef} tabIndex={-1}>
          {copy && (
            <div className="sub-alert sub-alert-amber" role="alert" data-trust-state={s!.state}>
              <span className="sub-alert-icon" aria-hidden><Icon name="warn" /></span>
              <div className="sub-alert-body">
                <strong>{copy.headline}</strong>
                {copy.body ? <> {copy.body}</> : null}
              </div>
            </div>
          )}
          <div className="dialog-actions" style={{ marginTop: 16 }}>
            <button className="btn btn-outline" onClick={onClose}>Close</button>
          </div>
        </div>
      </div>,
      document.body,
    );
  }

  return createPortal(
    <div className="dialog-overlay" role="dialog" aria-modal="true" aria-label={DIALOG_LABEL}>
      <div className="dialog-card sub-pay-modal" ref={cardRef} tabIndex={-1}>
        {/* ── Chooser ── */}
        {state.step === "chooser" && (
          <>
            <div className="dialog-title">Where is your BTC?</div>
            <div className="dialog-body">
              Pay {amount(target.price_sats)} to your membership address.
            </div>
            {rateLine(true)}
            {/* The note has no bottom margin; space it from the buttons (r2 capture, m06). */}
            <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: note ? 16 : 0 }}>
              <button
                className="btn btn-primary"
                style={{ width: "100%" }}
                onClick={() => dispatch({ t: "choose", path: "this-node" })}
              >
                Pay from this node
              </button>
              <button
                className="btn btn-outline"
                style={{ width: "100%" }}
                onClick={() => dispatch({ t: "choose", path: "elsewhere" })}
              >
                I have BTC elsewhere
              </button>
            </div>
            <div className="dialog-actions" style={{ marginTop: 18 }}>
              <button className="btn btn-outline" onClick={onClose}>Cancel</button>
            </div>
          </>
        )}

        {/* ── Pay from this node: preview + confirm ── */}
        {(state.step === "confirm" || state.step === "sending") && (
          <>
            <div className="dialog-title">Pay from this node</div>
            {state.step === "confirm" && state.detailsChanged && (
              // An amber warning, not a red danger notice: nothing failed, the
              // member only has to check again (G3 ruling R10).
              <div className="sub-alert sub-alert-amber" style={{ marginBottom: 14 }}>
                <span className="sub-alert-icon" aria-hidden><Icon name="warn" /></span>
                <div className="sub-alert-body">
                  <strong>The payment details changed.</strong> The amount or the address
                  changed after you opened this window. Check the new details below, then
                  confirm again.
                </div>
              </div>
            )}
            {state.step === "confirm" && state.feeChanged && (
              <div className="sub-alert sub-alert-amber" style={{ marginBottom: 14 }}>
                <span className="sub-alert-icon" aria-hidden><Icon name="warn" /></span>
                <div className="sub-alert-body">
                  <strong>The network fee changed.</strong> It moved too far from the one
                  you saw, so nothing was sent. Check the new fee below, then confirm again.
                </div>
              </div>
            )}
            {quoteError && (
              <div className="sub-alert sub-alert-amber" role="alert" style={{ marginBottom: 14 }}>
                <span className="sub-alert-icon" aria-hidden><Icon name="warn" /></span>
                <div className="sub-alert-body">{quoteError}</div>
              </div>
            )}
            {quoteRefusal && (() => {
              const copy = trustCopy(
                quoteRefusal,
                quoteRefusal.state === "S4_price_above_cap"
                  ? inlineAmount(quoteRefusal.price_sats, usdRate)
                  : undefined,
              );
              return (
                <div className="sub-alert sub-alert-amber" role="alert" data-trust-state={quoteRefusal.state} style={{ marginBottom: 14 }}>
                  <span className="sub-alert-icon" aria-hidden><Icon name="warn" /></span>
                  <div className="sub-alert-body">
                    <strong>{copy.headline}</strong>
                    {copy.body ? <> {copy.body}</> : null}
                  </div>
                </div>
              );
            })()}
            <div className="dialog-body" style={{ marginBottom: 14 }}>
              Sends an on-chain payment from your node's wallet to your membership address.
            </div>
            <dl className="sub-pay-preview">
              <div>
                <dt>Amount</dt>
                <dd><Amount sats={target.price_sats} rate={rate} /></dd>
              </div>
              {/* Slice 5, ruling (5): the FULL address under its label, in
                  groups of 4 that wrap only between groups (G3's R2: never
                  mid-token). C15: no address while the quote refuses it. */}
              <div className="sub-pay-row-stacked">
                <dt>To your membership address</dt>
                <dd className="sub-pay-address ident">
                  {quoteRefusal ? "—" : <AddressGroups address={target.deposit_address} />}
                </dd>
              </div>
              <div>
                <dt>Estimated network fee</dt>
                <dd>
                  {quote
                    ? <Amount sats={quote.estimated_fee_sats} rate={rate} approx />
                    : quoteError
                      ? "estimate unavailable"
                      : "estimating…"}
                </dd>
              </div>
            </dl>
            {rateLine(true)}
            {!quoteError && (
              <p className="sub-fineprint" style={{ marginTop: 10 }}>
                Your node sends it at the network fee shown here. {CONFIRMS_LINE}
              </p>
            )}
            {startAt === "this-node" && state.step === "confirm" && (
              // Opened straight here (P4): the other way to pay is one click
              // away, not behind Back.
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ marginTop: 10 }}
                onClick={() => {
                  dispatch({ t: "back" });
                  dispatch({ t: "choose", path: "elsewhere" });
                }}
              >
                I have BTC elsewhere
              </button>
            )}
            <div className="dialog-actions" style={{ marginTop: 18 }}>
              <button
                className="btn btn-outline"
                onClick={() => dispatch({ t: "back" })}
                disabled={state.step === "sending"}
              >
                Back
              </button>
              {quoteError ? (
                <button className="btn btn-primary" onClick={() => setQuoteTry((n) => n + 1)}>
                  Try again
                </button>
              ) : (
                <button
                  className="btn btn-primary"
                  onClick={handleConfirm}
                  disabled={state.step === "sending" || quoteRefusal != null || !quote}
                >
                  {state.step === "sending" ? "Sending…" : "Confirm send"}
                </button>
              )}
            </div>
          </>
        )}

        {/* ── An earlier payment is not yet credited (D2). Copy approved at
             G3, 2026-11-06 (ruling R6). ── */}
        {state.step === "repeat_ack" && (
          <>
            <div className="dialog-title">You already sent a payment</div>
            <div className="dialog-body">
              Your node sent {satsOnly(state.marker.amount_sats)} to your membership address{" "}
              {formatDistanceToNow(new Date(state.marker.created_at * 1000), { addSuffix: true })}
              {state.marker.txid ? ` (transaction ${truncMiddle(state.marker.txid, 8, 8)})` : ""}.
              It hasn't been credited yet. Most payments are credited soon after their
              first confirmation.
            </div>
            <div className="dialog-body">
              If you send again now, you pay twice. The extra payment is not lost: it
              extends your paid-through date.
            </div>
            {rateLine(false)}
            <div className="dialog-actions" style={{ marginTop: 18 }}>
              <button className="btn btn-outline" onClick={handleAckRepeat}>
                Send another payment
              </button>
              <button className="btn btn-primary" onClick={onClose}>Not now</button>
            </div>
          </>
        )}

        {/* ── The price is above the one last acknowledged (D3). Copy approved
             at G3, 2026-11-06 (ruling R7). ── */}
        {state.step === "price_ack" && (
          <>
            <div className="dialog-title">The membership price went up</div>
            <div className="dialog-body">
              The price is now {amount(state.newPrice)}
              {state.previousPrice != null ? <>, up from {satsOnly(state.previousPrice)}</> : null}.
              Nothing is sent until you accept the new price.
            </div>
            {rateLine(true)}
            <div className="dialog-actions" style={{ marginTop: 18 }}>
              <button className="btn btn-outline" onClick={onClose}>Not now</button>
              <button className="btn btn-primary" onClick={handleAckPrice}>
                Accept {amount(state.newPrice)}
              </button>
            </div>
          </>
        )}

        {/* ── Success ── */}
        {state.step === "success" && (
          <>
            <div className="dialog-title">Payment sent</div>
            <div className="dialog-body">
              Your payment is broadcasting. {CONFIRMS_LINE}
            </div>
            <div className="sub-stat-label">TRANSACTION ID</div>
            <code className="sub-deposit-address" title={state.txid}>
              {truncMiddle(state.txid, 16, 12)}
            </code>
            <div className="dialog-actions" style={{ marginTop: 16 }}>
              <button className="btn btn-outline" onClick={() => handleCopyTxid(state.txid)}>
                {copied ? "✓ Copied" : "Copy txid"}
              </button>
              <button className="btn btn-primary" onClick={onClose}>Done</button>
            </div>
          </>
        )}

        {/* ── Error ── */}
        {state.step === "error" && (
          <>
            <div className="dialog-title">{state.code === "may_have_been_sent" ? "Payment not confirmed" : "Payment failed"}</div>
            <div className="sub-alert sub-alert-dim-red" style={{ marginBottom: 16 }}>
              <span className="sub-alert-icon" aria-hidden><Icon name="stop" /></span>
              <div className="sub-alert-body">
                {state.message}
                {state.detail && (
                  <details style={{ fontSize: "0.875rem", marginTop: 6 }}>
                    <summary style={{ cursor: "pointer", userSelect: "none" }}>Details</summary>
                    <div style={{ marginTop: 6, fontFamily: "var(--mono)", overflowWrap: "anywhere" }}>{state.detail}</div>
                  </details>
                )}
              </div>
            </div>
            <div className="dialog-actions">
              <button className="btn btn-outline" onClick={onClose}>Close</button>
              {/* A mismatch is a bug: repeating it fails the same way (R8). And a
                  payment that may be out isn't one to try again. */}
              {state.code !== "confirmation_mismatch" && state.code !== "may_have_been_sent" && (
                <button className="btn btn-primary" onClick={() => dispatch({ t: "back" })}>
                  Try again
                </button>
              )}
            </div>
          </>
        )}

        {/* ── I have BTC elsewhere: BIP-21 handoff ── */}
        {state.step === "bip21" && (
          <>
            <div className="dialog-title">I have BTC elsewhere</div>
            <div className="dialog-body">
              Open your Bitcoin wallet with your membership address and amount
              pre-filled.
            </div>
            {/* The bip21Uri() output as it is, the same text the panel's QR holds.
                No window.open: bitcoin: URIs are protocol handoffs, not pages;
                with no registered handler the click is a harmless no-op. */}
            <a
              className="btn btn-primary"
              style={{ width: "100%", textAlign: "center", display: "block" }}
              href={bip21Uri(target.deposit_address, target.price_sats)}
            >
              Open in wallet ({amount(target.price_sats)})
            </a>
            {rateLine(true)}
            <p className="sub-fineprint" style={{ marginTop: 10 }}>
              Nothing opened? Use the address and QR code in{" "}
              <Link className="sub-link" to={OTHER_WAYS_PATH} onClick={onClose}>Settings, under Membership</Link>.
            </p>
            <div className="dialog-actions" style={{ marginTop: 16 }}>
              <button className="btn btn-outline" onClick={() => dispatch({ t: "back" })}>Back</button>
              <button className="btn btn-primary" onClick={onClose}>Done</button>
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
