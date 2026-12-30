// SubscriptionPanel — the member's Membership panel on Settings.
//
// Source of truth:
//   - specs/2026-05-11-subscription-stage-5a-jwt-fix-and-member-ui.md §6
//   - specs/2026-05-12-subscription-panel-state-signal-system.md
//   - member-first-run-ui slice 4, the simplified Membership panel: the ruled
//     design (decisions/2026-11-13-member-first-run-ui-four-designs-ruled-…
//     §2–§4) and Ethan's "recs", relayed 2026-11-18 (R1–R9). Its words and
//     its three tiers are membership/membershipDescriptor.ts's.
//
// One panel per state of the discriminated SubscriptionStatus, each laid out
// in the same three tiers: always visible (the mark, the plain sentences, the
// big amount, the cadence, one button, the "Renew automatically" switch); one
// tap away as closed rows; and, only when they apply, the trust notice, the
// waiting notice and the errors.
//
// Polls /api/subscription/status every 15s (§6.4). On 401/503 the panel
// renders a degraded state (loading skeleton or "couldn't load") without
// blocking the rest of the UI. A 401 that lasts AUTH_ERROR_LIMIT reads in a
// row is "couldn't load" too.

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import QRCode from "qrcode";
import { formatDistanceStrict } from "date-fns";
import {
  api,
  type ExchangeRate,
  type OfflineMembership,
  type SubscriptionStatus,
  type SubscriptionStatusApplicable,
  type SubscriptionStatusNotApplicable,
} from "../api/client";
import { Pill, type PillKind } from "./Pill";
import PayFromNodeModal from "./PayFromNodeModal";
import PaymentTrustNotice from "./PaymentTrustNotice";
import { depositAddressDisplay, payBlocked } from "./paymentTrust";
import { AutoRenewAbout, AutoRenewSwitch, SWITCH_LINE_RULER, useAutoRenew, type AutoRenew } from "./AutoPaySection";
import BuyBitcoin from "../onramp/BuyBitcoin";
import { copyText } from "./copyText";
import { bip21Uri } from "./bip21";
import { rateNote } from "../api/rate";
import { pendingPaymentCopy, pendingPaymentView, type PendingView } from "./pendingPayment";
import { usePendingPayment } from "./usePendingPayment";
import { Amount, usableUsd } from "./amount/Amount";
import { NoRateNote } from "./amount/NoRateNote";
import { formatSats } from "./amount/amountDescriptor";
import { inlineAmount } from "./amount/inlineAmount";
import { MEMBERSHIP_COPY as COPY } from "./membership/membershipDescriptor";
import { coinbaseLine, renewsByItself } from "./membership/coinbaseLine";
import { Sentence } from "./membership/Sentence";
import { holdRate } from "./membership/heldRate";
import { Held } from "./membership/Held";
import { Icon, Tick, type IconName } from "./icons";

// The panel's BTC/USD rate, read by every amount through context, so the panel
// shows one price format and the rate's lines once: undefined while it loads
// (sats, no sentence), null when the read failed with no good rate to keep
// (the sentence), or a rate (membership/heldRate.ts, R8).
const RateContext = createContext<ExchangeRate | null | undefined>(undefined);

/** An amount in a sentence: "$X (N sats)", or "N sats" with no rate; one
 *  unbreakable unit on a phone (G3 ruling R2, .sub-amount). */
function useInline(): (sats: number) => string {
  const rate = useContext(RateContext);
  return (sats) => inlineAmount(sats, usableUsd(rate));
}

/** The rate's lines, once per panel, by the big amount: "Price as of …" when
 *  the rate is stale, and the page's one no-price sentence (NoRateNote: never
 *  while the rate loads). */
function RateLines() {
  const rate = useContext(RateContext);
  const dated = rate && rate.state === "stale" ? rateNote(rate) : null;
  return (
    <>
      {dated && <p className="sub-fineprint sub-rate-note">{dated}</p>}
      <NoRateNote rate={rate} />
    </>
  );
}

// drive-mode R45, ruling 1: the payment this node sent that the treasury
// hasn't credited yet, or null (pendingPaymentView decides).
const PendingContext = createContext<PendingView | null>(null);

/** "Payment sent, waiting for confirmation": only when it applies, directly
 *  above the button. The button stays, quiet and in other words: it is also the
 *  way to send again when a payment got stuck, and the pay modal's repeat step
 *  guards a second send. */
function PendingNotice() {
  const view = useContext(PendingContext);
  if (!view) return null;
  const copy = pendingPaymentCopy(view, Date.now());
  return (
    <div className="sub-alert sub-alert-dashed" role="status" data-pending-payment>
      <span className="sub-alert-icon" aria-hidden><Icon name="info" /></span>
      <div className="sub-alert-body">
        <strong>{copy.headline}</strong>
        <div>{copy.body}</div>
      </div>
    </div>
  );
}

/** Handlers shared by every applicable state. */
interface ActionHandlers {
  /** R1: opens the pay modal straight at "Pay from this node". */
  onRenew: () => void;
  /** R4: "Check again" reads the status again (was "Refresh token"). */
  onCheckAgain: () => void;
}

const POLL_INTERVAL_MS = 15_000;
/** 401s in a row, at one read per poll, before the panel stops looking like it
 *  is still loading: about a minute. Counted, not timed, so a laptop waking
 *  from sleep doesn't turn one 401 into an error. */
const AUTH_ERROR_LIMIT = 5;
const PENDING_STUCK_THRESHOLD_MS = 90_000; // §6.1 escalation
const RETRY_INDICATOR_TICK_MS = 1_000;

type ViewState =
  | { kind: "loading" }
  | { kind: "ok"; status: SubscriptionStatus }
  | { kind: "auth_error"; statusCode: number; detail?: string }
  | { kind: "infrastructure_error"; detail?: string; waiting?: boolean }
  /** `answered`: BitCorn said it is still checking for payments. `offline`: it said nothing. */
  | { kind: "transport_unreachable"; detail?: string; answered: boolean; offline: OfflineMembership | null }
  | { kind: "network_error"; detail?: string };

/** Derive a stable string key from a view state — the signal that
 *  identifies which polled-error state the panel is currently in.
 *  Returns null for healthy/transient views that don't render the
 *  state-duration indicator. */
function deriveStateKey(view: ViewState): string | null {
  if (view.kind === "infrastructure_error") return "infrastructure_error";
  if (view.kind === "transport_unreachable") return "transport_unreachable";
  if (view.kind === "network_error") return "network_error";
  if (
    view.kind === "ok" &&
    !view.status.applicable &&
    view.status.reason === "missing"
  ) {
    return "missing";
  }
  return null;
}

/** Track when a non-null stateKey was first entered. Preserves the
 *  timestamp across polls that keep stateKey the same; resets on state
 *  change; clears when stateKey is null. State-entry timestamps persist
 *  across polls, so the indicator reflects real time-in-state (the Stage 5a
 *  units-flip fix). */
function useStateEnteredAt(stateKey: string | null): number | null {
  const [enteredAt, setEnteredAt] = useState<number | null>(null);
  const lastKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (stateKey === null) {
      lastKeyRef.current = null;
      setEnteredAt(null);
    } else if (stateKey !== lastKeyRef.current) {
      lastKeyRef.current = stateKey;
      setEnteredAt(Date.now());
    }
    // else: same state, preserve enteredAt across this poll
  }, [stateKey]);
  return enteredAt;
}

export default function SubscriptionPanel({ onLoaded }: { onLoaded?: () => void } = {}) {
  const [view, setView] = useState<ViewState>({ kind: "loading" });
  const [pendingSinceMs, setPendingSinceMs] = useState<number | null>(null);
  const [payModalOpen, setPayModalOpen] = useState(false);
  const stateEnteredAt = useStateEnteredAt(deriveStateKey(view));
  // Local pubkey used by the missing state's support-context block. Fetched
  // once on mount; LND identity doesn't change post-boot.
  const [localPubkey, setLocalPubkey] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    api.getNode()
      .then((node) => { if (!cancelled) setLocalPubkey(node.pubkey ?? null); })
      .catch(() => { /* leave null; render falls back gracefully */ });
    return () => { cancelled = true; };
  }, []);

  const authErrorsInARow = useRef(0);
  const fetchStatus = useCallback(async () => {
    try {
      const status = await api.getSubscriptionStatus();
      authErrorsInARow.current = 0;
      setView({ kind: "ok", status });

      // Track stuck-in-not_yet_allocated for the 90s escalation copy.
      if (!status.applicable && status.reason === "not_yet_allocated") {
        setPendingSinceMs((prev) => prev ?? Date.now());
      } else {
        setPendingSinceMs(null);
      }
    } catch (err: any) {
      const statusCode: number | undefined = err?.status;
      const detail: string | undefined = err?.detail ?? err?.message;
      const code: string | undefined = err?.code;
      authErrorsInARow.current = statusCode === 401 ? authErrorsInARow.current + 1 : 0;
      if (statusCode === 401 && authErrorsInARow.current < AUTH_ERROR_LIMIT) {
        setView({ kind: "auth_error", statusCode, detail });
      } else if (statusCode === 503 && code === "treasury_unreachable") {
        // Spec §10 #4 — upstream-service recovery: automatic when the
        // connection restores; Refresh now has no lockout.
        setView({
          kind: "transport_unreachable",
          detail,
          answered: err?.body?.answered === true,
          offline: err?.body?.offline ?? null,
        });
      } else if (statusCode === 503) {
        // no_local_token / no_treasury_key — local-side prerequisites. Or a new
        // node that BitCorn has no place for this hour (`waiting`).
        setView({ kind: "infrastructure_error", detail, waiting: code === "sign_ups_full" });
      } else {
        setView({ kind: "network_error", detail });
      }
    }
  }, []);

  useEffect(() => {
    void fetchStatus();
    const id = setInterval(() => void fetchStatus(), POLL_INTERVAL_MS);
    return () => clearInterval(id);
  }, [fetchStatus]);

  // The rate, polled with the status. R8: a failed read keeps the last good
  // rate until it is genuinely stale (holdRate), rather than dropping it.
  const [rate, setRate] = useState<ExchangeRate | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    const load = () =>
      api
        .getExchangeRate()
        .then((r) => { if (!cancelled) setRate(r); })
        .catch(() => { if (!cancelled) setRate((prev) => holdRate(prev, Date.now())); });
    void load();
    const id = setInterval(() => void load(), POLL_INTERVAL_MS);
    return () => { cancelled = true; clearInterval(id); };
  }, []);

  // R2 / R8: the auto-pay settings, read ONCE for the panel and passed to the
  // switch, the "About automatic renewal" row and the not-applicable price.
  const auto = useAutoRenew();

  // R45 ruling 1: the waiting state, read with the status, only while the
  // status is applicable.
  const applicableStatus = view.kind === "ok" && view.status.applicable ? view.status : null;
  const pending = usePendingPayment(applicableStatus != null, POLL_INTERVAL_MS);
  const pendingView = applicableStatus ? pendingPaymentView(pending, applicableStatus) : null;

  // Settings' ?focus=membership waits for this (membership-gating B1): the
  // loading skeleton's header is replaced when the status lands, so focus
  // moved to it earlier would be lost.
  const loaded = view.kind !== "loading" && view.kind !== "auth_error";
  useEffect(() => {
    if (loaded) onLoaded?.();
  }, [loaded, onLoaded]);

  // Dispatch.
  if (view.kind === "loading" || view.kind === "auth_error") {
    // 401 path: the token will be re-issued by the refresh scheduler; the
    // skeleton shows so the UI doesn't flash an error before recovery. Past
    // AUTH_ERROR_LIMIT the view is network_error, below.
    return <LoadingPanel />;
  }
  if (view.kind === "infrastructure_error" || view.kind === "network_error") {
    return (
      <HoldSpace>
        <ErrorPanel
          message={view.kind === "network_error" ? COPY.networkError : view.waiting ? COPY.signUpsFull : COPY.infraError}
          detail={view.detail}
          onRetry={fetchStatus}
          stateEnteredAt={stateEnteredAt}
        />
      </HoldSpace>
    );
  }
  if (view.kind === "transport_unreachable") {
    return (
      <HoldSpace>
        <TransportUnreachablePanel
          detail={view.detail}
          answered={view.answered}
          offline={view.offline}
          onRetry={fetchStatus}
          stateEnteredAt={stateEnteredAt}
        />
      </HoldSpace>
    );
  }

  const { status } = view;
  if (status.applicable) {
    const handlers: ActionHandlers = {
      onRenew: () => setPayModalOpen(true),
      onCheckAgain: () => void fetchStatus(),
    };
    return (
      <RateContext.Provider value={rate}>
        <PaymentTrustNotice status={status} />
        <PendingContext.Provider value={pendingView}>
          <ApplicablePanel status={status} auto={auto} handlers={handlers} />
        </PendingContext.Provider>
        {payModalOpen && (
          <PayFromNodeModal status={status} startAt="this-node" onClose={() => setPayModalOpen(false)} />
        )}
      </RateContext.Provider>
    );
  }
  return (
    <RateContext.Provider value={rate}>
      <NotApplicablePanel
        status={status}
        pendingSinceMs={pendingSinceMs}
        stateEnteredAt={stateEnteredAt}
        localPubkey={localPubkey}
        monthly={auto.cfg?.current_price ?? null}
        onRetry={fetchStatus}
      />
    </RateContext.Provider>
  );
}

// ─── Shared pieces ──────────────────────────────────────────────

/** The heading and its status mark. */
function PanelHeader({ mark, markHold }: { mark?: { kind: PillKind; label: string }; markHold?: boolean }) {
  return (
    <header className="sub-panel-header">
      <div className="sub-panel-title">
        {/* tabIndex -1: focusable by script only, for /settings?focus=membership. */}
        <h2 tabIndex={-1}>{COPY.heading}</h2>
      </div>
      {mark && <Pill kind={mark.kind} label={mark.label} />}
      {/* settings-layout-shift: the skeleton's stand-in for the mark, which is taller than the heading. */}
      {markHold && <span className="sub-pill sub-skeleton-bar" style={{ width: "7em" }}>{"\u00a0"}</span>}
    </header>
  );
}

/** One closed row, one tap away (slice 3's row pattern). */
function Row({ title, id, children }: { title: string; id: string; children: React.ReactNode }) {
  return (
    <details className="membership-row" data-row={id}>
      <summary>{title}</summary>
      <div className="membership-row-body">{children}</div>
    </details>
  );
}

function Rows({ children }: { children: React.ReactNode }) {
  return <div className="membership-rows">{children}</div>;
}

function QrImage({ value, size = 176 }: { value: string; size?: number }) {
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    QRCode.toDataURL(value, {
      width: size,
      margin: 1,
      color: { dark: "#18181b", light: "#fdfaf2" },
    })
      .then((url) => { if (!cancelled) setDataUrl(url); })
      .catch(() => { /* ignore — degrades to no QR */ });
    return () => { cancelled = true; };
  }, [value, size]);
  return (
    <div className="sub-qr">
      {dataUrl
        ? <img src={dataUrl} alt="Membership deposit address QR code" width={size} height={size} />
        : <div className="sub-qr-placeholder" style={{ width: size, height: size }} />}
    </div>
  );
}

function formatDate(ms: number | null | undefined): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleDateString(undefined, {
    year: "numeric", month: "short", day: "numeric",
  });
}

function daysUntil(ms: number): number {
  return Math.ceil((ms - Date.now()) / 86_400_000);
}

// The negation of daysUntil, so every "N days ago" is one computation (a gate
// 1 screenshot showed 89 against 88 when two were used).
function daysAgo(ms: number): number {
  return -daysUntil(ms);
}

function chunkAddress(addr: string, size = 4): string {
  const out: string[] = [];
  for (let i = 0; i < addr.length; i += size) out.push(addr.slice(i, i + size));
  return out.join(" ");
}

/** Returns the time since `sinceMs` as "N seconds" / "1 minute" / "N minutes",
 *  re-rendering every second (signal system §10). */
function useLiveDuration(sinceMs: number): string {
  const [, tick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => tick((n) => n + 1), RETRY_INDICATOR_TICK_MS);
    return () => clearInterval(id);
  }, []);
  const ageSec = Math.floor((Date.now() - sinceMs) / 1000);
  if (ageSec < 60) return `${ageSec} second${ageSec === 1 ? "" : "s"}`;
  const ageMin = Math.floor(ageSec / 60);
  return `${ageMin} minute${ageMin === 1 ? "" : "s"}`;
}

function AlertBox({
  variant,
  icon,
  children,
}: {
  variant: "amber" | "orange" | "red" | "dim-red" | "dashed";
  icon: IconName;
  children: React.ReactNode;
}) {
  return (
    <div className={`sub-alert sub-alert-${variant}`}>
      <span className="sub-alert-icon" aria-hidden><Icon name={icon} /></span>
      <div className="sub-alert-body">{children}</div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
//   Applicable: true (current / prepay / the lapsed family)
// ═══════════════════════════════════════════════════════════════

/** The "still open / stays open / remains open" sentences are true only while
 *  the treasury's Tier 3 can't close a channel. A missing field (an older
 *  treasury) counts as "dry_run". When "live", they are omitted and nothing
 *  replaces them (L2 / T3). */
function connectionStaysOpen(status: SubscriptionStatusApplicable): boolean {
  return status.close_enforcement !== "live";
}

type Shape = "overdue" | "paidUp" | "due" | "prepay";

function shapeOf(status: SubscriptionStatusApplicable, nowMs: number): Shape | null {
  switch (status.current_tier) {
    // R6: worker_lapsed has the overdue layout, with its own mark.
    case "worker_lapsed":
    case "routing_lapsed":
    // L2: close_due matches routing_lapsed because Tier 3 issues no close
    // (tier3Scheduler.ts is dry-run only). Stage 6 restores close copy only
    // once a close is real.
    case "close_due":
      return "overdue";
    case "prepay":
      return "prepay";
    case "current":
      // drive-mode P2 item 11: from P (paid_through) until hosted services
      // pause the tier is still "current", so "paid up" would be false.
      return nowMs >= status.paid_through ? "due" : "paidUp";
    default:
      return null;
  }
}

function markOf(status: SubscriptionStatusApplicable, shape: Shape): { kind: PillKind; label: string } {
  if (status.current_tier === "worker_lapsed") return { kind: "amber", label: COPY.mark.servicesPaused };
  if (shape === "overdue") return { kind: "orange", label: COPY.mark.overdue };
  if (shape === "prepay") return { kind: "blue", label: COPY.mark.notActive };
  // R34 item 6: due soon is not good news, so its mark is quiet, not green.
  if (shape === "due") return { kind: "quiet", label: COPY.mark.due };
  return { kind: "emerald", label: COPY.mark.paidUp };
}

function ApplicablePanel({
  status,
  auto,
  handlers,
}: {
  status: SubscriptionStatusApplicable;
  auto: AutoRenew;
  handlers: ActionHandlers;
}) {
  const rate = useContext(RateContext);
  const inline = useInline();
  const shape = shapeOf(status, Date.now());
  if (!shape) return null;
  // G3 (ruled 2026-11-11): while payments are blocked, nothing asks for a
  // payment the node won't make; the button is disabled.
  const blocked = payBlocked(status);
  const waiting = useContext(PendingContext) != null;
  const stay = connectionStaysOpen(status);
  const price = inline(status.price_sats);
  const period = status.period_days;
  const buyLine = coinbaseLine({
    shape, waiting,
    addressShown: depositAddressDisplay(status).show,
    renewsByItself: !blocked && renewsByItself(auto.cfg, status.price_sats),
  });

  // settings-layout-shift: paid up's, due's and not active's lead and cadence
  // each hold the height of the longest of the three (due's lead, the "was
  // paid through … ago" cadence) at this width, as the skeleton does, so the
  // panel is one height whichever of them lands.
  const leadRuler = longestLead(formatDate(status.grace.worker_until));
  const lead =
    shape === "overdue" ? (
      <>
        <p className="membership-lead">{COPY.overdueLead}</p>
        {stay && <p className="membership-lead">{COPY.stillOpen}</p>}
      </>
    ) : shape === "paidUp" ? (
      <p className="membership-lead sub-held"><Held ruler={leadRuler}>{COPY.paidUpLead}</Held></p>
    ) : shape === "due" ? (
      <p className="membership-lead sub-held">
        <Held ruler={leadRuler}>
          {COPY.dueLead(formatDate(status.grace.worker_until))}
          {!blocked && ` ${COPY.dueAsk}`}
        </Held>
      </p>
    ) : (
      <p className="membership-lead sub-held">
        <Held ruler={leadRuler}>
          {COPY.prepayLead}
          {!blocked && <> <Sentence text={COPY.prepayAsk(price)} amounts={[price]} /></>}
        </Held>
      </p>
    );

  const amountLabel = shape === "prepay" ? COPY.activateFor : shape === "paidUp" ? COPY.renewsFor : COPY.renewFor;
  const cadence =
    shape === "prepay" ? COPY.cadencePrepay(period)
    : shape === "paidUp" ? COPY.cadenceAhead(period, formatDate(status.paid_through), daysUntil(status.paid_through))
    : COPY.cadencePast(period, formatDate(status.paid_through), daysAgo(status.paid_through));

  return (
    <section className="sub-panel membership-panel" data-shape={shape}>
      <PanelHeader mark={markOf(status, shape)} />
      {lead}

      <div className="membership-amount">
        <div className="membership-amount-label">{amountLabel}</div>
        <Amount sats={status.price_sats} rate={rate} size="hero" />
        {/* settings-layout-shift: while the rate loads the amount is sats
            alone; this holds the line the sats move to under the dollars,
            with a faint bar, so it reads as loading, not as a gap. */}
        {rate === undefined && <span className="membership-amount-hold" aria-hidden><SkeletonBar width="6em" /></span>}
        <RateLines />
      </div>
      <p className="membership-cadence sub-held" data-cadence>
        <Held ruler={longestCadence(period, formatDate(status.paid_through))}>{cadence}</Held>
      </p>

      <PendingNotice />
      <div className="membership-action">
        {/* Ruled 2026-11-20 ("recs", 1): the dark primary button (Withdraw's
            "Review withdrawal") wherever renewing is due; paid up keeps the
            outline, since renewing early is optional, and so does a payment
            on its way: nothing more is due. */}
        <button
          className={`${shape === "paidUp" || waiting ? "sub-btn" : "btn btn-primary"} membership-button`}
          onClick={handlers.onRenew}
          disabled={blocked}
        >
          {waiting ? COPY.repeatButton : shape === "prepay" ? COPY.payButton : COPY.renewButton}
        </button>
        {!blocked && (
          <p className="membership-button-line">
            {waiting ? COPY.repeatLine : <Sentence text={COPY.uses(price)} amounts={[price]} />}
          </p>
        )}
      </div>

      <AutoRenewSwitch auto={auto} payBlocked={blocked} pauseAhead={shape === "paidUp" || shape === "due"} rate={rate} />

      <Rows>
        <Row title={COPY.row.otherWays} id="other-ways">
          <DepositBlock
            status={status}
            helper={shape === "prepay" ? COPY.sendExactlyActivate(status.price_sats) : COPY.sendExactly(status.price_sats, period)}
            fineprint={buyLine ? COPY.fineprintAddress : shape === "prepay" ? COPY.fineprintPrepay : shape === "overdue" ? COPY.fineprintLapsed : COPY.fineprintCurrent}
          />
          <div className="membership-row-actions">
            <button className="sub-btn" onClick={handlers.onCheckAgain}>{COPY.checkAgain}</button>
          </div>
          {/* Buying stands apart from the address above: it goes somewhere else, and doesn't pay. */}
          {buyLine && <p className="sub-deposit-helper">{buyLine}</p>}
          <div className="membership-row-actions">
            <BuyBitcoin buttonClassName="sub-btn" label={COPY.onramp} loadingLabel={COPY.onrampOpening} />
          </div>
        </Row>

        {shape === "overdue" && (
          <Row title={COPY.row.paused} id="paused">
            {/* R45 Q5 (ruling 5): the services by the names a member sees. */}
            <p>
              {COPY.services}
              {!blocked && <> <Sentence text={COPY.restoreAsk(price)} amounts={[price]} /></>}
            </p>
            <p>{COPY.stillUse}</p>
          </Row>
        )}
        {shape === "prepay" && (
          <Row title={COPY.row.included} id="included">
            <ul className="sub-prepay-bullets">
              {!blocked && <li><span className="sub-bullet-tick"><Tick /></span> {COPY.availableNow}</li>}
              <li><span className="sub-bullet-plus">+</span> {COPY.activatesOnFirst}</li>
            </ul>
          </Row>
        )}

        {shape !== "prepay" && (
          <Row title={COPY.row.next} id="next">
            {shape === "overdue" ? (
              <>
                {/* R45 Q4 (ruling 4): the treasury credits at the first
                    confirmation (api detector.ts, pinned by detector.test.ts). */}
                <p>{COPY.ifRenew(period)}</p>
                {stay && (
                  <>
                    <p>{COPY.ifNotRenew}</p>
                    <p>{COPY.rightNow}</p>
                  </>
                )}
              </>
            ) : (
              <>
                <p>{COPY.renewCounts(period)}</p>
                <p>{COPY.pausesOn(formatDate(status.grace.worker_until))}</p>
              </>
            )}
          </Row>
        )}

        <Row title={COPY.row.about} id="about">
          <AutoRenewAbout auto={auto} pausesOn={status.grace.worker_until} payBlocked={blocked} rate={rate} />
        </Row>

        <Row title={COPY.row.history} id="history">
          <p>{status.last_payment_at ? COPY.lastPayment(formatDate(status.last_payment_at)) : COPY.noPayment}</p>
          <Link className="sub-link" to="/subscription/payments">
            {COPY.seeAll} <span aria-hidden>→</span>
          </Link>
        </Row>
      </Rows>
    </section>
  );
}

function DepositBlock({
  status,
  helper,
  fineprint,
}: {
  status: SubscriptionStatusApplicable;
  helper: string;
  fineprint: string;
}) {
  // treasury-price-trust C15: no address, QR, URI or copy unless the status is
  // verified and the address is the pinned one. One S-state per panel screen
  // (accepted by Ethan 2026-11-11): the full S-state is the notice above the
  // panel; here, only a pointer to it.
  if (!depositAddressDisplay(status).show) {
    return payBlocked(status) ? <p className="sub-deposit-helper">{COPY.addressHidden}</p> : null;
  }
  return <AddressBlock address={status.deposit_address} sats={status.price_sats} helper={helper} fineprint={fineprint} />;
}

/** The address, its QR and its copy button. The caller has decided that it may show. */
function AddressBlock({ address, sats, helper, fineprint }: { address: string; sats: number; helper: string; fineprint: string }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = useCallback(() => {
    void copyText(address).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    });
  }, [address]);
  return (
    <div className="sub-deposit">
      {/* The QR / BIP-21 amount is the sats, exactly. */}
      <QrImage value={bip21Uri(address, sats)} />
      <div className="sub-deposit-right">
        <div className="sub-stat-label">{COPY.addressLabel}</div>
        <code className="sub-deposit-address">{chunkAddress(address)}</code>
        <button className="sub-btn sub-deposit-copy" onClick={handleCopy}>
          {copied ? COPY.copied : COPY.copyAddress}
        </button>
        <p className="sub-deposit-helper">{helper}</p>
        <p className="sub-fineprint">{fineprint}</p>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
//   Applicable: false (5 reasons)
// ═══════════════════════════════════════════════════════════════

function NotApplicablePanel({
  status,
  pendingSinceMs,
  stateEnteredAt,
  localPubkey,
  monthly,
  onRetry,
}: {
  status: SubscriptionStatusNotApplicable;
  pendingSinceMs: number | null;
  stateEnteredAt: number | null;
  localPubkey: string | null;
  monthly: number | null;
  onRetry: () => void;
}) {
  switch (status.reason) {
    case "external_peer":     return <ExternalPeerRender />;
    case "unclassified":      return <UnclassifiedRender monthly={monthly} />;
    case "not_yet_allocated": return <PendingInitialSyncRender pendingSinceMs={pendingSinceMs} channelAgeSec={status.channel_age_seconds ?? 0} monthly={monthly} onRetry={onRetry} />;
    case "missing":           return <UnexpectedMissingRowRender stateEnteredAt={stateEnteredAt} localPubkey={localPubkey} onRetry={onRetry} />;
    case "no_channel":        return <NoChannelRender />;
  }
}

function ExternalPeerRender() {
  // Signal system §1 + §3: compact, body copy only, no mark, no actions.
  return (
    <section className="sub-panel sub-panel-quiet">
      <PanelHeader />
      <p className="sub-body-copy">{COPY.externalPeer}</p>
    </section>
  );
}

/** The price for a state with no price in its status (drive-mode P2 item 10,
 *  R27(8)): auto-pay's current_price, never a literal; a closed row. */
function PriceRow({ monthly }: { monthly: number | null }) {
  const inline = useInline();
  const price = monthly != null ? inline(monthly) : null;
  return (
    <Rows>
      <Row title={COPY.row.price} id="price">
        <p>{price ? <Sentence text={COPY.priceIs(price)} amounts={[price]} /> : COPY.priceUnknown}</p>
        <RateLines />
      </Row>
    </Rows>
  );
}

function UnclassifiedRender({ monthly }: { monthly: number | null }) {
  return (
    <section className="sub-panel">
      <PanelHeader mark={{ kind: "muted-amber", label: COPY.mark.unclassified }} />
      <AlertBox variant="dashed" icon="info">{COPY.unclassified}</AlertBox>
      {/* No actions: the "Contact operator" button (a dead mailto placeholder)
          was removed by Ethan's ruling, 2026-11-11; the alert says to contact
          BitCorn. */}
      <PriceRow monthly={monthly} />
    </section>
  );
}

function PendingInitialSyncRender({
  pendingSinceMs,
  channelAgeSec,
  monthly,
  onRetry,
}: {
  pendingSinceMs: number | null;
  channelAgeSec: number;
  monthly: number | null;
  onRetry: () => void;
}) {
  const stuck =
    pendingSinceMs !== null &&
    Date.now() - pendingSinceMs > PENDING_STUCK_THRESHOLD_MS;
  return (
    <section className="sub-panel">
      <PanelHeader mark={{ kind: "gray-pulsing", label: COPY.mark.settingUp }} />
      {/* Centered-figure alert per signal system §3. */}
      <div className="sub-centered-figure">
        <div className="sub-pulsing-dots" aria-hidden>
          <span /><span /><span />
        </div>
        <h3 className="sub-centered-headline">{COPY.settingUpHeadline}</h3>
        <p className="sub-centered-body">{COPY.settingUpBody}</p>
        {stuck && (
          <p className="sub-stuck-escalation">
            {COPY.stuck}{" "}
            <button className="sub-link sub-link-button" onClick={onRetry}>
              {COPY.refreshNow} <span aria-hidden>→</span>
            </button>
          </p>
        )}
        <p className="sub-pending-channel-age">{COPY.connectionAge(channelAgeSec)}</p>
      </div>
      <PriceRow monthly={monthly} />
    </section>
  );
}

function UnexpectedMissingRowRender({
  stateEnteredAt,
  localPubkey,
  onRetry,
}: {
  stateEnteredAt: number | null;
  localPubkey: string | null;
  onRetry: () => void;
}) {
  const duration = useLiveDuration(stateEnteredAt ?? Date.now());
  const [locked, setLocked] = useState(false);
  const handleRetry = () => {
    if (locked) return;
    setLocked(true);
    onRetry();
    setTimeout(() => setLocked(false), 2500);
  };
  // The pubkey is the support-context identifier this state's job revolves
  // around (signal system §5): always visible (R6).
  const memberPubkey = localPubkey ?? "—";
  const copyPubkey = useCallback(() => {
    if (!memberPubkey || memberPubkey === "—") return;
    void copyText(memberPubkey);
  }, [memberPubkey]);
  return (
    <section className="sub-panel">
      <PanelHeader mark={{ kind: "dim-red", label: COPY.mark.unavailable }} />
      <AlertBox variant="dim-red" icon="stop">{COPY.missing}</AlertBox>
      <div className="sub-member-id">
        <div className="sub-stat-label">{COPY.memberIdLabel}</div>
        <code className="sub-pubkey">{memberPubkey}</code>
        <button className="sub-btn" onClick={copyPubkey}>{COPY.copyPubkey}</button>
        <p className="sub-fineprint">{COPY.shareWithSupport}</p>
      </div>
      <div className="membership-action">
        <button className="sub-btn" onClick={handleRetry} disabled={locked}>
          {locked ? COPY.trying : <>{COPY.tryNow} <span aria-hidden>→</span></>}
        </button>
      </div>
      <Rows>
        <Row title={COPY.row.details} id="details">
          <p className="sub-retry-indicator">{COPY.checkingEvery(duration)}</p>
          <p>{COPY.missingFooter}</p>
        </Row>
      </Rows>
    </section>
  );
}

function NoChannelRender() {
  return (
    <section className="sub-panel sub-panel-quiet">
      <PanelHeader />
      <p className="sub-body-copy">{COPY.noChannel}</p>
      {/* R45 Q6, as ruled by Ethan 2026-11-11 ("recs" 3). */}
      <div className="membership-action">
        <Link className="sub-btn" to="/dashboard?focus=connection">{COPY.connect} <span aria-hidden>→</span></Link>
      </div>
    </section>
  );
}

// ─── Loading + error variants ───────────────────────────────────

/** A bar one line of its parent's text tall. */
function SkeletonBar({ width }: { width: string }) {
  return <span className="sub-skeleton-bar" style={{ width }}>{"\u00a0"}</span>;
}

/** settings-layout-shift: a bar per line, wherever `text` would wrap at this
 *  width: the text itself, its letters transparent. It is drawn by CSS
 *  (::before, from data-text), so it is not in the page's text. */
function SkeletonText({ text }: { text: string }) {
  return <span className="sub-skeleton-text" aria-hidden data-text={text} />;
}

/** The longest lead and cadence among paid up, due and not active: the
 *  skeleton draws them, and the loaded panel holds their height (Held). */
function longestLead(pauseDate: string): string {
  return `${COPY.dueLead(pauseDate)} ${COPY.dueAsk}`;
}
function longestCadence(period: number, date: string): string {
  return COPY.cadencePast(period, date, 99);
}
/** The skeleton's stand-in for "$X (N sats)" in the button's line. */
const SAMPLE_PRICE = "$00.00 (00,000 sats)";

/** settings-layout-shift: the skeleton holds the space the loaded panel takes,
 *  so nothing below it moves when the status lands (a click aimed at "Go to
 *  Stablecoin" landed on "Renew from your node"). ApplicablePanel's tiers, in
 *  its own classes, with bars for words: mark, lead, amount, cadence, button, switch
 *  and its line, four closed rows. Nothing in it is clickable. The lines that
 *  wrap on a narrow screen are drawn from the loaded panel's own sentences
 *  (SkeletonText), so they wrap where it does. It is shaped for paid up, due
 *  and not active; overdue's second lead and fifth row can't be known before
 *  the status lands, so they aren't held. */
function LoadingPanel() {
  return (
    <section className="sub-panel sub-panel-skeleton" aria-busy="true">
      <PanelHeader markHold />
      <p className="membership-lead"><SkeletonText text={longestLead(formatDate(Date.now()))} /></p>
      <div className="membership-amount">
        <div className="membership-amount-label"><SkeletonBar width="25%" /></div>
        <span className="amount amount-hero">
          <span className="amount-figure"><SkeletonBar width="5em" /></span>
          <span className="amount-sub"><SkeletonBar width="6em" /></span>
        </span>
      </div>
      <p className="membership-cadence"><SkeletonText text={longestCadence(30, formatDate(Date.now()))} /></p>
      <div className="membership-action">
        <span className="btn membership-button sub-skeleton-bar" style={{ width: "11em" }}>{"\u00a0"}</span>
        <p className="membership-button-line"><SkeletonText text={COPY.uses(SAMPLE_PRICE)} /></p>
      </div>
      <div className="membership-switch">
        <div className="membership-switch-row"><span className="membership-switch-label"><SkeletonBar width="10em" /></span></div>
        <p className="membership-switch-line"><SkeletonText text={SWITCH_LINE_RULER} /></p>
      </div>
      <div className="membership-rows">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="membership-row">
            <div className="membership-row-skeleton"><SkeletonBar width="40%" /></div>
          </div>
        ))}
      </div>
    </section>
  );
}

/** settings-layout-shift: an error panel is shorter than the loaded panel; it
 *  takes the skeleton's height, so a failed read, or the poll that recovers
 *  from one, moves nothing below. The skeleton sits invisible in the same grid
 *  cell, after the panel, so ?focus=membership's querySelector("h2") finds the
 *  panel's heading, not the hidden one. */
function HoldSpace({ children }: { children: React.ReactNode }) {
  return (
    <div className="sub-panel-hold">
      {children}
      <div className="sub-panel-hold-ghost" aria-hidden>
        <LoadingPanel />
      </div>
    </div>
  );
}

function ErrorPanel({
  message,
  detail,
  onRetry,
  stateEnteredAt,
}: {
  message: string;
  detail?: string;
  onRetry: () => void;
  stateEnteredAt: number | null;
}) {
  const duration = useLiveDuration(stateEnteredAt ?? Date.now());
  return (
    <section className="sub-panel">
      <PanelHeader mark={{ kind: "dim-red", label: COPY.mark.couldntLoad }} />
      <AlertBox variant="dim-red" icon="stop">{message}</AlertBox>
      <div className="membership-action">
        <button className="sub-btn" onClick={onRetry}>{COPY.refreshNow} <span aria-hidden>→</span></button>
      </div>
      <Rows>
        <Row title={COPY.row.details} id="details">
          {detail ? <p className="sub-error-detail">({detail})</p> : null}
          <p className="sub-retry-indicator">{COPY.inStateFor(duration)}</p>
        </Row>
      </Rows>
    </section>
  );
}

// Spec §10 #4 — distinct from ErrorPanel (local-side prerequisites) and from
// the missing state (the treasury answers applicable:false, reason:missing).
// Refresh now has no lockout: retry timing is non-deterministic and resolves
// when the tunnel reconnects.
function TransportUnreachablePanel({
  detail,
  answered,
  offline,
  onRetry,
  stateEnteredAt,
}: {
  detail?: string;
  answered: boolean;
  offline: OfflineMembership | null;
  onRetry: () => void;
  stateEnteredAt: number | null;
}) {
  const duration = useLiveDuration(stateEnteredAt ?? Date.now());
  return (
    <section className="sub-panel">
      {answered ? (
        <>
          <PanelHeader mark={{ kind: "gray-pulsing", label: COPY.mark.checking }} />
          <AlertBox variant="dashed" icon="info">{COPY.checkingPayments}</AlertBox>
        </>
      ) : (
        <>
          <PanelHeader mark={{ kind: "dim-red", label: COPY.mark.unreachable }} />
          <AlertBox variant="dim-red" icon="stop">{COPY.unreachable}</AlertBox>
          {offline && <OfflineMembershipNote offline={offline} />}
        </>
      )}
      <div className="membership-action">
        <button className="sub-btn" onClick={onRetry}>{COPY.refreshNow} <span aria-hidden>→</span></button>
      </div>
      <Rows>
        <Row title={COPY.row.details} id="details">
          {detail ? <p className="sub-error-detail">({detail})</p> : null}
          <p className="sub-retry-indicator">{COPY.checkingEvery(duration)}</p>
        </Row>
      </Rows>
    </section>
  );
}

/** What this node knows itself while BitCorn gives no answer. The address stays
 *  behind the member's own "I haven't paid since": a payment from a wallet elsewhere
 *  can't be seen from here, and nobody who has paid may be asked to pay again. */
function OfflineMembershipNote({ offline }: { offline: OfflineMembership }) {
  const [notPaid, setNotPaid] = useState(false);
  switch (offline.state) {
    case "paid_up":
      return <p className="membership-lead">{COPY.offlinePaidUp(formatDate(offline.checked_at), formatDate(offline.paid_through))}</p>;
    case "waiting": {
      const amount = offline.amount_sats == null ? COPY.offlineAPayment : formatSats(offline.amount_sats);
      const ago = formatDistanceStrict(offline.sent_at, Date.now(), { addSuffix: true, roundingMethod: "floor" });
      return <p className="membership-lead">{offline.sent ? COPY.offlineSent(amount, ago) : COPY.offlineMaySent(amount, ago)}</p>;
    }
    case "ask":
      return (
        <>
          <p className="membership-lead">{COPY.offlineDontRepeat}</p>
          <p className="membership-lead">{COPY.offlineAsk(formatDate(offline.checked_at))}</p>
        </>
      );
    case "renew":
      return (
        <>
          <p className="membership-lead">{COPY.offlineDontRepeat}</p>
          <p className="membership-lead">{COPY.offlineRenew(formatDate(offline.paid_through))}</p>
          {notPaid ? (
            <AddressBlock
              address={offline.deposit_address}
              sats={offline.price_sats}
              helper={COPY.sendExactly(offline.price_sats, offline.period_days)}
              fineprint={COPY.offlinePrice(formatDate(offline.checked_at))}
            />
          ) : (
            <div className="membership-action">
              <button className="sub-btn" onClick={() => setNotPaid(true)}>{COPY.offlineShow}</button>
            </div>
          )}
        </>
      );
  }
}
