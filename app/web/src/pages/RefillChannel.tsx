import React, { useState, useEffect, useRef } from "react";
import { useSearchParams, useNavigate } from "react-router-dom";
import { api, fmtSats, swapExecuteBody, transfersApi, type SwapOptions } from "../api/client";
import { OptionCards } from "../components/OptionCards";
import { rateNote } from "../api/rate";
import { NotSats, useSatsBox } from "../components/amount/satsBox";
import type { ExchangeRate, SwapLimits } from "../api/client";
import BuyBitcoin from "../onramp/BuyBitcoin";
import type { SwapRequest, SwapQuoteResponse, MemberLiquidityStatusResponse, SwapReceipt } from "../api/client";
import ErrorState from "../components/ErrorState";
import { formatCountdown, quoteDeadlineMs } from "../components/quoteCountdown";
import TechnicalDetails, { TechRow } from "../components/TechnicalDetails";
import { capacityTone, capacityWord, capacityRoomWord, CAPACITY_BAR_COLOR, CAPACITY_TEXT_COLOR } from "../components/capacityTone";
import { askingLoop, isOver, mayStartAnother, notFinished, statusBadge, memberSwapBadge, swapTime, unchangedMs } from "../components/swapStatus";
import { loopInReceivedSats } from "../components/quoteSides";
import { runningSwap, startOutcome } from "../components/startOutcome";
import { loopFailureSentence } from "../components/loopFailureCopy";
import ActionConfirmModal, {
  useActionConfirm,
} from "../components/actionConfirm/ActionConfirmModal";
import { summarizeLoopIn, authorizedMaxSats } from "../components/actionConfirm/confirmAction";
import { classifyConfirmError, memberSwapErrorText } from "../components/actionConfirm/confirmErrors";
import {
  INITIAL_FRESHNESS,
  ageLabel,
  freshnessStatus,
  recordFailure,
  recordSuccess,
  type FreshnessState,
} from "../components/freshness";

// ─── State machine ──────────────────────────────────────────────────────────
type Stage = "loading" | "form" | "quoting" | "quoted" | "initiating" | "tracking";

const AMOUNT_PRESETS = [250_000, 500_000, 1_000_000, 2_000_000];

// ─── Helpers (isTerminal mirrored from WithdrawBitcoin — acceptable
//     duplication; statusBadge is shared, components/swapStatus.ts) ──────────

function isTerminal(status: string): boolean {
  return status === "completed" || status === "failed" || status === "expired";
}

// Plain-language status per the 2026-07-09 vocabulary record (U1/U2; Knot 2
// updated: this operation is "Top Up"). Protocol-register originals live in
// statusTechnical — demoted into the Technical details expander, not deleted.
// Neither returns a raw status: anything they don't name reads as its badge
// label from the shared map (humanized if unknown).
// Exported for the 'initiating' mapping test (swapStatus.initiating.test.ts).
export function statusText(status: string, amount: number, failureReason: string | null, asking = false): string {
  if (asking) return loopFailureSentence(failureReason, "loop_in", true);
  switch (status) {
    case "quote_created":
      return "Quote received. The top-up hasn't started yet.";
    case "initiating":
      return "Starting…";
    case "initiated":
      return "Starting your top up...";
    case "executing":
      return "Moving funds into your connection...";
    case "confirming":
      return "Almost there — settling...";
    case "completed":
      return `Top up complete. ${amount.toLocaleString()} sats added to your connection, less the swap fee.`;
    case "failed":
      // drive-mode P2 item 7: the member-facing sentence, never loopd's raw
      // code (which stays in Technical details).
      // R33 finding 9: a temporary failure is not final, so it says so.
      if (failureReason === "outcome_unknown") return loopFailureSentence(failureReason, "loop_in");
      return `${notFinished(status, failureReason) ? "Top up not finished." : "Top up failed."} ${loopFailureSentence(failureReason, "loop_in")}`;
    case "expired":
      return loopFailureSentence(failureReason ?? "Quote expired", "loop_in");
    default:
      return statusBadge(status).label;
  }
}

// The Protocol status row: the protocol status beside its description.
export function statusTechnical(status: string): string {
  switch (status) {
    case "initiating": return "initiating — Checking fees and route before the swap starts";
    case "initiated": return "initiated — Publishing on-chain HTLC";
    case "executing": return "executing — Waiting for Lightning payment from Loop server";
    case "confirming": return "confirming — Settling swap";
    default: return statusBadge(status).label;
  }
}

/**
 * A completed swap's fee receipt (drive-mode P2 item 14; D2.6): the summary,
 * dollars first with the sats underneath, and the breakdown behind a dropdown.
 * The parts are the server's (GET /api/swaps/:id receipt) and sum to its
 * total. Page-local on purpose, as WithdrawBitcoin's copy is: a shared
 * component is member-first-run-ui's to build (spec §1.3).
 */
/** US cents as dollars: 300 → "$3.00". */
function centsText(cents: number): string {
  return `$${(cents / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function FeeReceipt({ receipt, usdCents }: { receipt: SwapReceipt; usdCents: number | null | undefined }) {
  // Drive-mode P3 (R40(5)): a past record's dollars are the ones STORED at
  // completion (actual_fee_usd_cents, written only with a fresh rate); without
  // them, sats — never today's price (the amount component spec §1.1).
  const dollars = usdCents != null ? centsText(usdCents) : null;
  const parts: Array<[string, number]> = [
    ["Swap service fee", receipt.swap_fee_sat],
    ["Bitcoin network fee", receipt.network_fee_sat],
    ["Lightning routing", receipt.routing_fee_sat],
  ];
  return (
    <div data-testid="fee-receipt" style={{ maxWidth: 320 }}>
      <div className="stat-label">Fee</div>
      <div className="stat-value" style={{ fontSize: "1.125rem" }} data-testid="fee-summary">
        {dollars ?? fmtSats(receipt.total_sat)}
      </div>
      {dollars && (
        <div style={{ fontSize: "0.6875rem", color: "var(--text-3)", marginTop: 4 }} data-testid="fee-summary-sats">
          {fmtSats(receipt.total_sat)}
        </div>
      )}
      <details style={{ fontSize: "0.75rem", color: "var(--text-3)", marginTop: 6 }}>
        <summary style={{ cursor: "pointer", userSelect: "none" }}>Fee breakdown</summary>
        <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
          {parts.map(([label, sats]) => (
            <div key={label} data-testid="fee-part" data-sats={sats} style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
              <span>{label}</span>
              <span style={{ fontFamily: "var(--mono)" }}>{fmtSats(sats)}</span>
            </div>
          ))}
        </div>
      </details>
    </div>
  );
}

export default function RefillChannel() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  // ─── Stage state ──────────────────────────────────────────────────────
  const [stage, setStage] = useState<Stage>("loading");
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);

  // ─── Channel state ────────────────────────────────────────────────────
  // Room to send, the server's one figure (drive-mode P1 item 2): local − the
  // channel reserve. The gauge reads it, as Payments' does, since "available
  // to send" names it (R35).
  const [roomToSend, setRoomToSend] = useState<number | null>(null);
  const [channelCapacity, setChannelCapacity] = useState<number | null>(null);
  // Room to receive, the server's one figure (drive-mode P1 item 2): remote −
  // the channel reserve. Not capacity − local, which counts the commitment fee,
  // anchors and reserve as room.
  const [channelRemote, setChannelRemote] = useState<number | null>(null);
  // Whether the hub channel is up (drive-mode P3, R41(1)), as Withdraw reads
  // it: while it is down the page says so and offers no amount. null until
  // stats arrive, and unknown fails open.
  const [hubActive, setHubActive] = useState<boolean | null>(null);
  // GET /api/swaps/options (drive-mode P3): null until read, or on failure.
  const [options, setOptions] = useState<SwapOptions | null>(null);
  // The effective Loop In limits, read from the server (drive-mode P1 item 6).
  const [limits, setLimits] = useState<SwapLimits | null>(null);
  const minR = limits?.loop_in?.min_sats ?? null;
  // V11: the bar's colour is the Liquidity Advisor's state, not a percentage.
  const [advisor, setAdvisor] = useState<MemberLiquidityStatusResponse | null>(null);

  // ─── On-chain balance ─────────────────────────────────────────────────
  const [onchainBalance, setOnchainBalance] = useState<number | null>(null);

  // ─── Form state ───────────────────────────────────────────────────────
  const advisorAmount = searchParams.get("amount");
  const [amount, setAmount] = useState(() => {
    const fromUrl = advisorAmount ? Number(advisorAmount) : 0;
    return fromUrl > 0 ? fromUrl : 0;
  });
  const box = useSatsBox(amount > 0);
  // R23(j): with no amount from the advisor link, the default is the smallest
  // preset the live minimum allows (the minimum itself when it is above every
  // preset), set once the limits arrive — not a fixed 250,000. An amount the
  // member or the link already set is kept, and so is what they are typing.
  useEffect(() => {
    if (minR == null || box.typed !== null) return;
    setAmount((a) => (a > 0 ? a : AMOUNT_PRESETS.find((p) => p >= minR) ?? minR));
    // Once, when the limits arrive.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [minR]);

  // ─── Quote state ──────────────────────────────────────────────────────
  const [quoteResp, setQuoteResp] = useState<SwapQuoteResponse | null>(null);
  const [quoteDeadline, setQuoteDeadline] = useState<number | null>(null);
  const [countdown, setCountdown] = useState("");

  // ─── Tracking state ───────────────────────────────────────────────────
  const [trackingId, setTrackingId] = useState<string | null>(null);
  const [trackingSwap, setTrackingSwap] = useState<SwapRequest | null>(null);
  // The completed swap's fee receipt, from GET /api/swaps/:id (drive-mode P2
  // item 14).
  const [trackingReceipt, setTrackingReceipt] = useState<SwapReceipt | null>(null);

  // ─── History state ────────────────────────────────────────────────────
  const [history, setHistory] = useState<SwapRequest[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState<string | null>(null);
  // BTC/USD for the fee $ estimate — same source + null→sats-only degrade as
  // the dashboard (Knot 3, vocabulary record 2026-07-09).
  const [usdRate, setUsdRate] = useState<number | null>(null);
  // The rate's state, for its note (drive-mode P1 item 3).
  const [rateInfo, setRateInfo] = useState<ExchangeRate | null>(null);
  // U24 H5: tracking-poll freshness — after 3 consecutive failed polls the
  // tracking panel says it can't confirm status instead of spinning silently.
  const [pollFresh, setPollFresh] = useState<FreshnessState>(INITIAL_FRESHNESS);
  const [expandedSwapId, setExpandedSwapId] = useState<string | null>(null);
  const [expandedDetail, setExpandedDetail] = useState<{ swap_request: SwapRequest; execution: any; events: any[]; receipt?: SwapReceipt | null } | null>(null);

  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const countdownRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // ─── Derived values ───────────────────────────────────────────────────
  const channelPct =
    roomToSend != null && channelCapacity != null && channelCapacity > 0
      ? Math.round((roomToSend / channelCapacity) * 100)
      : null;

  // Top Up's one rule, stated by the server (drive-mode P1 item 8): the most a
  // top-up can be now under it (wallet − reserve − HTLC fee − anchor reserve,
  // within the effective maximum and today's remaining amount), here also
  // within the room to receive.
  const availableNow = limits?.loop_in?.available_now_sats ?? null;
  const onchainFloor = limits?.loop_in?.onchain_floor_sats ?? null;
  const maxRefill =
    availableNow != null
      ? Math.max(Math.min(availableNow, channelRemote ?? availableNow), 0)
      : null;

  const role = advisor?.channelRole ?? advisor?.classification?.channelRole ?? "unknown";
  const tone = capacityTone(role, advisor?.classification);
  // R33 finding 7: the bar is "available to send" — a merchant's room, where
  // the short word reads right; for anyone else the warning names the room.
  const toneWord = role === "merchant" ? capacityWord(role, tone) : capacityRoomWord(role, tone);

  // A top-up adds to your side, so room to send grows by the amount (R35).
  const projectedPct =
    roomToSend != null && channelCapacity != null && channelCapacity > 0 && amount > 0
      ? Math.round(((roomToSend + amount) / channelCapacity) * 100)
      : null;
  // Drive-mode P3: the "more than your connection can take" warning tests the
  // amount against ROOM TO RECEIVE, the server's one figure — what a top-up
  // actually lands in. local + amount against capacity counted the reserves,
  // commitment fee and anchors as room.
  const overCapacity = channelRemote != null && amount > 0 && amount > channelRemote;

  // The Loop alert's action (drive-mode P2 item 6): re-read the advisor.
  function loadAdvisor() {
    api.getMemberLiquidityStatus().then(setAdvisor).catch(() => {});
  }

  // ─── Mount: fetch channel + balance + check in-flight swaps ───────────
  useEffect(() => {
    async function init() {
      try {
        // Fetch channel info + on-chain balance in parallel
        const [stats, balances, histResp, liquidity] = await Promise.all([
          api.getMemberStats().catch(() => null),
          api.getNodeBalances().catch(() => null),
          api.getSwapHistory(1, "top-ups", true).catch(() => ({ swaps: [] as SwapRequest[] })),
          api.getMemberLiquidityStatus().catch(() => null),
        ]);
        setAdvisor(liquidity);
        api.getSwapLimits().then(setLimits).catch(() => {});
        // Drive-mode P3: the two option cards (read-only on the server).
        transfersApi.getSwapOptions("loop_in").then(setOptions).catch(() => setOptions(null));

        if (stats?.treasury_channel) {
          setHubActive(stats.treasury_channel.is_active);
          setRoomToSend(stats.treasury_channel.room_to_send_sats);
          setChannelCapacity(stats.treasury_channel.capacity_sats);
          setChannelRemote(stats.treasury_channel.room_to_receive_sats);
        }
        if (balances) {
          setOnchainBalance(balances.onchain_sats);
        }

        // Check for in-flight loop_in swap
        const inflight = histResp.swaps.find(
          (s) => s.swap_type === "loop_in" && !isOver(s)
        );
        if (inflight) {
          setTrackingId(inflight.id);
          setTrackingSwap(inflight);
          setStage("tracking");
        } else {
          setStage("form");
        }
      } catch {
        setStage("form");
      }
    }
    init();
    loadHistory();
    api.getExchangeRate().then((r) => { setRateInfo(r); setUsdRate(r.usd); }).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const toUsd = (sats: number) =>
    usdRate ? `$${((sats / 100_000_000) * usdRate).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : null;

  function loadHistory() {
    setHistoryLoading(true);
    api
      .getSwapHistory(10, "top-ups")
      .then((r) => { setHistory(r.swaps); setHistoryError(null); })
      // U24 H4: keep last-good rows on failure — never clear to [] (which
      // rendered as "No top ups yet" while a swap could be in flight).
      .catch((e: any) => setHistoryError(e?.detail ?? e?.message ?? "fetch failed"))
      .finally(() => setHistoryLoading(false));
  }

  // ─── Countdown timer for quote expiry ─────────────────────────────────
  useEffect(() => {
    if (stage === "quoted" && quoteDeadline != null) {
      const tick = () => {
        const left = formatCountdown(quoteDeadline, Date.now());
        setCountdown(left);
        if (left === "Expired") {
          setError("Quote has expired. Please get a new quote.");
          if (countdownRef.current) clearInterval(countdownRef.current);
        }
      };
      tick();
      countdownRef.current = setInterval(tick, 1000);
      return () => {
        if (countdownRef.current) clearInterval(countdownRef.current);
      };
    }
  }, [stage, quoteDeadline]);

  // ─── Poll tracking status ─────────────────────────────────────────────
  useEffect(() => {
    if (stage === "tracking" && trackingId) {
      setPollFresh(INITIAL_FRESHNESS);
      const poll = () => {
        api
          .getSwap(trackingId)
          .then((detail) => {
            setPollFresh((s) => recordSuccess(s, Date.now()));
            setTrackingSwap(detail.swap_request);
            setTrackingReceipt(detail.receipt ?? null);
            if (isOver(detail.swap_request)) {
              if (pollRef.current) clearInterval(pollRef.current);
              loadHistory();
            }
          })
          .catch(() => setPollFresh(recordFailure));
      };
      poll();
      pollRef.current = setInterval(poll, 15_000);
      return () => {
        if (pollRef.current) clearInterval(pollRef.current);
      };
    }
  }, [stage, trackingId]); // eslint-disable-line react-hooks/exhaustive-deps

  // ─── Stuck swap detection (> 30 min) ──────────────────────────────────
  const isStuck =
    trackingSwap &&
    !isTerminal(trackingSwap.status) &&
    unchangedMs(trackingSwap) > 30 * 60_000;

  // ─── Expand history row ───────────────────────────────────────────────
  async function handleExpandSwap(swapId: string) {
    if (expandedSwapId === swapId) {
      setExpandedSwapId(null);
      setExpandedDetail(null);
      return;
    }
    setExpandedSwapId(swapId);
    setExpandedDetail(null);
    try {
      const detail = await api.getSwap(swapId);
      setExpandedDetail(detail);
    } catch {
      setExpandedDetail(null);
    }
  }

  /** Show a swap's progress; `note` says why this one, when it isn't the member's last press. */
  function follow(swap: SwapRequest, note: string | null) {
    setTrackingId(swap.id);
    setTrackingSwap(swap);
    setError(note);
    setStage("tracking");
  }

  // ─── Get Quote ────────────────────────────────────────────────────────
  async function handleGetQuote() {
    setError(null);
    setWarning(null);
    if (minR == null || amount < minR) {
      setError(minR == null ? "Top Up limits are unavailable — try again shortly" : `Minimum top up is ${minR.toLocaleString()} sats`);
      return;
    }
    // available_now_sats is the least of three limits, so the refusal names the
    // one this amount passes. The room to receive is overCapacity's line, which
    // disables the button.
    if (limits && availableNow != null && amount > availableNow) {
      const { max_sats, daily_remaining_sats } = limits.loop_in;
      setError(
        amount > max_sats ? `Maximum top up is ${max_sats.toLocaleString()} sats`
          : amount > daily_remaining_sats ? `The daily limit allows ${daily_remaining_sats.toLocaleString()} sats more right now. It frees up over the next 24 hours.`
          : "Amount exceeds available on-chain balance",
      );
      return;
    }
    setStage("quoting");
    try {
      const resp = await api.getSwapLoopInQuote({ amount_sat: amount });
      setQuoteResp(resp);
      setQuoteDeadline(quoteDeadlineMs(resp.swap_request, Date.now()));
      setStage("quoted");
    } catch (e: any) {
      const running = e?.code === "swap_running" ? await runningSwap("loop_in") : null;
      if (running) return follow(running, e.detail ?? null);
      // The policy check's refusals share one error, policy_violation, and name
      // the cause in the body's `code`. Only a missing route is the treasury's.
      const cause = e.code === "policy_violation" ? e.body?.code : e.code;
      if (cause === "loop_unavailable") {
        setWarning("Loop service is temporarily unavailable. Try again in a few minutes.");
      } else if (cause === "route_unavailable") {
        setWarning(`Treasury has no inbound capacity for ${amount.toLocaleString()} sats right now. Try a smaller amount or check back shortly.`);
      } else {
        setError(memberSwapErrorText(e, "Failed to get quote"));
      }
      setStage("form");
    }
  }

  // ─── Confirm refill ───────────────────────────────────────────────────
  const confirm = useActionConfirm();

  function openRefillConfirm() {
    if (!quoteResp) return;
    confirm.open(
      summarizeLoopIn({
        amountSats: quoteResp.quote.amount_sat,
        feeSats: quoteResp.quote.total_fee_sat,
        // Ruling tt: Loop In's maximum includes the server's miner-fee margin.
        authorizedMaxSats: authorizedMaxSats(quoteResp.ceilings, {
          mode: "loop_in",
          minerFeeMarginPct: quoteResp.miner_fee_margin_pct,
        }),
        rate: rateInfo,
      }),
    );
  }

  async function handleConfirm() {
    if (!quoteResp) return;
    setError(null);
    setStage("initiating");
    try {
      // The shared builder echoes the quote's ceilings unchanged (F4).
      const resp = await api.initiateSwapLoopIn(
        swapExecuteBody(quoteResp, { swap_request_id: quoteResp.swap_request.id }),
      );
      setTrackingId(resp.swap_request.id);
      setTrackingSwap(resp.swap_request);
      setStage("tracking");
    } catch (e: any) {
      if (classifyConfirmError(e)) { setStage("quoted"); throw e; }
      // An error doesn't say whether the swap started, so the node is asked.
      const outcome = await startOutcome(e, quoteResp.swap_request.id, "loop_in");
      if ("follow" in outcome) return follow(outcome.follow, outcome.note);
      setStage("quoted");
      setError(outcome.error);
    }
  }

  // ─── Reset to form ────────────────────────────────────────────────────
  function handleReset() {
    setStage("form");
    setQuoteResp(null);
    setTrackingId(null);
    setTrackingSwap(null);
    setError(null);
    setWarning(null);
    setCountdown("");
    if (pollRef.current) clearInterval(pollRef.current);
    if (countdownRef.current) clearInterval(countdownRef.current);
    loadHistory();
    // Refresh channel + balance
    api.getMemberStats().then((s) => {
      if (s.treasury_channel) {
        setHubActive(s.treasury_channel.is_active);
        setRoomToSend(s.treasury_channel.room_to_send_sats);
        setChannelCapacity(s.treasury_channel.capacity_sats);
        setChannelRemote(s.treasury_channel.room_to_receive_sats);
      }
    }).catch(() => {});
    api.getNodeBalances().then((b) => setOnchainBalance(b.onchain_sats)).catch(() => {});
  }

  // ─── Insufficient on-chain helper ─────────────────────────────────────
  // The same rule's floor: below it, not even the minimum top-up fits.
  const nothingFits = availableNow != null && minR != null && availableNow < minR;
  // available_now_sats is under the daily limit too. When the wallet covers the
  // floor, only the daily limit is short, and a deposit wouldn't help.
  const dailyLimitShort =
    nothingFits && limits != null && limits.loop_in.daily_remaining_sats < minR! &&
    onchainBalance != null && onchainFloor != null && onchainBalance >= onchainFloor;
  const insufficientOnchain = nothingFits && !dailyLimitShort;
  // R41(1): the hub channel is down, so the server can't land a top-up in it.
  const connectionDown = hubActive === false;

  // ─── Loading stage ────────────────────────────────────────────────────
  if (stage === "loading") {
    return (
      <div>
        <div style={{ marginBottom: 24 }}>
          <h1 style={{ marginBottom: 4 }}>Top Up</h1>
          <p className="text-dim" style={{ fontSize: "0.875rem" }}>
            Move funds from your Bitcoin balance into your connection so you can send
          </p>
        </div>
        <div className="panel">
          <div className="panel-body">
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {[1, 2, 3].map((i) => (
                <div key={i} className="loading-shimmer" style={{ height: 40, borderRadius: 6 }} />
              ))}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div>
      <div style={{ marginBottom: 24 }}>
        <h1 style={{ marginBottom: 4 }}>Top Up</h1>
        <p className="text-dim" style={{ fontSize: "0.875rem" }}>
          Move funds from your Bitcoin balance into your connection so you can send
        </p>
        {rateNote(rateInfo) && (
          <p className="text-dim" style={{ fontSize: "0.75rem", marginTop: 4 }}>{rateNote(rateInfo)}</p>
        )}
      </div>

      {/* drive-mode P2 item 6 (D2.3): Loop unavailable for Top Up — the API's
          loop_in sentence, verbatim (2026-09-02 D2(b)), one action. */}
      {advisor?.loopAlert?.loop_in && (
        <div className="alert warning">
          <span className="alert-icon" aria-hidden>⚠</span>
          <div className="alert-body">
            <div className="alert-msg">{advisor.loopAlert.loop_in.text}</div>
            <button className="btn btn-outline alert-action" onClick={loadAdvisor}>
              {advisor.loopAlert.loop_in.action.label}
            </button>
          </div>
        </div>
      )}

      {/* ─── Form + Quoting stage ─────────────────────────────────────── */}
      {(stage === "form" || stage === "quoting") && (
        <div className="panel fade-in">
          <div className="panel-header">
            <span className="panel-title">
              <span className="icon">↙</span>Top Up Amount
            </span>
          </div>
          <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>

            {/* Channel state bar */}
            {channelPct != null && (
              <div>
                <div style={{
                  display: "flex", justifyContent: "space-between", alignItems: "center",
                  marginBottom: 6, fontSize: "0.75rem", fontFamily: "var(--mono)",
                }}>
                  <span style={{ color: "var(--text-3)" }}>Connection Balance</span>
                  <span data-testid="capacity-text" style={{ color: CAPACITY_TEXT_COLOR[tone], fontWeight: 600 }}>
                    {toneWord && `${toneWord} · `}{channelPct}% available to send
                  </span>
                </div>
                <div style={{
                  height: 8, borderRadius: 4,
                  background: "var(--bg-3)",
                  overflow: "hidden",
                }}>
                  <div data-testid="capacity-bar" style={{
                    width: `${Math.min(channelPct, 100)}%`,
                    height: "100%",
                    borderRadius: 4,
                    background: CAPACITY_BAR_COLOR[tone],
                    transition: "width 0.3s ease",
                  }} />
                </div>
                {!connectionDown && advisorAmount && Number(advisorAmount) > 0 && (
                  <p style={{
                    fontSize: "0.75rem", color: "var(--text-3)", marginTop: 6,
                    fontStyle: "italic",
                  }}>
                    BitCorn recommends {Number(advisorAmount).toLocaleString()} sats — tap Max or adjust.
                  </p>
                )}
              </div>
            )}

            {/* On-chain balance card (amber-tinted) */}
            {onchainBalance != null && (
              <div style={{
                display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12,
                padding: "10px 14px", borderRadius: 8,
                background: "color-mix(in srgb, var(--amber) 8%, var(--bg-2))",
                border: "1px solid color-mix(in srgb, var(--amber) 30%, transparent)",
              }}>
                <div>
                  <div style={{
                    fontSize: "0.6875rem", fontFamily: "var(--mono)", textTransform: "uppercase",
                    letterSpacing: "0.06em", color: "var(--text-3)",
                  }}>
                    Bitcoin Balance
                  </div>
                  <div style={{
                    fontFamily: "var(--mono)", fontSize: "1.125rem", fontWeight: 600,
                    color: "var(--text)", lineHeight: 1.2,
                  }}>
                    {onchainBalance.toLocaleString()}
                    <span style={{ fontSize: "0.75rem", color: "var(--text-3)", fontWeight: 400, marginLeft: 4 }}>
                      sats
                    </span>
                  </div>
                </div>
                {!connectionDown && maxRefill != null && minR != null && maxRefill >= minR && (
                  <div style={{ textAlign: "right" }}>
                    <div style={{
                      fontSize: "0.6875rem", fontFamily: "var(--mono)", textTransform: "uppercase",
                      letterSpacing: "0.06em", color: "var(--text-3)",
                    }}>
                      Most you can add
                    </div>
                    <div style={{ fontFamily: "var(--mono)", fontSize: "0.8125rem", color: "var(--text-2)" }}>
                      {maxRefill.toLocaleString()} sats
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Insufficient on-chain warning */}
            {insufficientOnchain && (
              <div className="alert critical" style={{ marginBottom: 0 }}>
                <span className="alert-icon">!</span>
                <div className="alert-body">
                  <div className="alert-msg">
                    Not enough in your Bitcoin balance — you need at least {onchainFloor?.toLocaleString()} sats to cover this plus fees.
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 8 }}>
                    <button
                      className="btn btn-outline"
                      style={{ fontSize: "0.75rem", padding: "4px 10px" }}
                      onClick={() => navigate("/deposit")}
                    >
                      Deposit Bitcoin
                    </button>
                    <BuyBitcoin
                      buttonClassName="btn btn-outline"
                      buttonStyle={{ fontSize: "0.75rem", padding: "4px 10px" }}
                      label="Fund Node via Coinbase"
                    />
                  </div>
                </div>
              </div>
            )}

            {dailyLimitShort && (
              <div className="alert warning" style={{ marginBottom: 0 }}>
                <span className="alert-icon">!</span>
                <div className="alert-body">
                  <div className="alert-msg">
                    You've topped up as much as the daily limit allows. It frees up over the next 24 hours.
                  </div>
                </div>
              </div>
            )}

            {/* Drive-mode P3 (R11(6)): Top Up's two option cards. A card only
                pre-fills the amount below; the quote and its confirmation are
                unchanged. None while the connection is down (R41(1)), nor while
                only the daily limit is short: the server's cards then ask for a
                deposit. */}
            {!connectionDown && !dailyLimitShort && options && (
              <OptionCards
                options={options}
                usd={rateInfo?.state === "none" ? null : usdRate}
                onUse={(sats) => setAmount(sats)}
                onLeave={() => navigate("/dashboard")}
                onDeposit={() => navigate("/deposit")}
              />
            )}

            {/* R41(1), as Withdraw (commit 1): while the connection is down
                there is no amount to choose — no presets, Max, input or
                after-line — only P2's connection-down sentence. */}
            {connectionDown && (
              <div data-testid="topup-connection-down" style={{ fontSize: "0.75rem", color: "var(--text-2)", marginTop: 4 }}>
                Your connection to BitCorn is down, so payments can't go through it right now. It usually reconnects within a few minutes; if it's still down in an hour, restart the Lightning app.
              </div>
            )}

            {/* Amount presets */}
            {!connectionDown && (<>
            <div>
              <label className="form-label">Amount</label>
              <div style={{ display: "flex", gap: 6, marginBottom: 8, flexWrap: "wrap" }}>
                {/* R22(h): a preset below the live minimum is not offered. */}
                {AMOUNT_PRESETS.filter((p) => minR == null || p >= minR).map((preset) => (
                  <button
                    key={preset}
                    className={`btn ${amount === preset ? "btn-primary" : "btn-outline"}`}
                    style={{
                      fontSize: "0.75rem", padding: "4px 10px", flex: "1 1 auto",
                      opacity: maxRefill != null && preset > maxRefill ? 0.4 : 1,
                    }}
                    onClick={() => setAmount(preset)}
                    disabled={maxRefill != null && preset > maxRefill}
                  >
                    {preset >= 1_000_000
                      ? `${(preset / 1_000_000).toFixed(preset % 1_000_000 === 0 ? 0 : 1)}M`
                      : `${(preset / 1_000).toFixed(0)}k`}
                  </button>
                ))}
                {/* As "Most you can add": under the minimum there is no most. */}
                {maxRefill != null && minR != null && maxRefill >= minR && (
                  <button
                    className={`btn ${amount === maxRefill ? "btn-primary" : "btn-outline"}`}
                    style={{ fontSize: "0.75rem", padding: "4px 10px", flex: "1 1 auto", fontWeight: 600 }}
                    onClick={() => setAmount(maxRefill)}
                    title={`${maxRefill.toLocaleString()} sats`}
                  >
                    Max
                  </button>
                )}
              </div>
              <div style={{ position: "relative" }}>
                <input
                  aria-label="Amount"
                  type="text"
                  inputMode="numeric"
                  className="form-input"
                  value={amount > 0 ? amount.toLocaleString() : box.typed ?? ""}
                  onChange={(e) => {
                    const raw = box.read(e.target.value);
                    if (raw === "") { setAmount(0); return; }
                    setAmount(Number(raw));
                  }}
                  placeholder="250,000"
                  style={{ paddingRight: 42 }}
                />
                <span style={{
                  position: "absolute", right: 12, top: "50%", transform: "translateY(-50%)",
                  fontSize: "0.75rem", color: "var(--text-3)", fontFamily: "var(--mono)", pointerEvents: "none",
                }}>
                  sats
                </span>
              </div>
              {minR != null && (
                <p className="text-dim" style={{ fontSize: "0.6875rem", marginTop: 4 }}>
                  Minimum: {minR.toLocaleString()} sats
                </p>
              )}
              {box.typed !== null && (
                <NotSats typed={box.typed} usdPerBtc={rateInfo?.state === "none" ? null : usdRate} />
              )}
              {minR != null && amount > 0 && amount < minR && (
                <div style={{ fontSize: "0.75rem", color: "var(--red)", marginTop: 4 }}>
                  Minimum top up is {minR.toLocaleString()} sats
                </div>
              )}
            </div>

            {/* Projected state strip */}
            {projectedPct != null && channelPct != null && minR != null && amount >= minR && (
              <div style={{
                padding: "10px 14px",
                borderLeft: "3px solid var(--amber)",
                background: "var(--bg-3)",
                borderRadius: "0 6px 6px 0",
                fontSize: "0.8125rem",
                fontFamily: "var(--mono)",
                color: "var(--text-2)",
              }}>
                After top up: <span data-testid="capacity-text" style={{ color: CAPACITY_TEXT_COLOR[tone] }}>{channelPct}%</span>
                {" → "}
                <span data-testid="capacity-text" style={{ color: "var(--text)", fontWeight: 600 }}>
                  {Math.min(projectedPct, 100)}%
                </span> available to send
              </div>
            )}

            {overCapacity && (
              <div className="alert warning" style={{ marginBottom: 10, fontSize: "0.75rem" }}>
                {minR != null && channelRemote! < minR
                  ? `Your connection has room for ${channelRemote!.toLocaleString()} sats right now. The least you can top up is ${minR.toLocaleString()} sats.`
                  : "That's more than your connection can take right now. Try a smaller amount."}
              </div>
            )}
            </>)}

            {/* Route unavailable warning */}
            {warning && (
              <div className="alert warning" style={{ marginBottom: 0 }}>
                <span className="alert-icon">!</span>
                <div className="alert-body">
                  <div className="alert-msg">{warning}</div>
                </div>
              </div>
            )}

            {error && <div style={{ color: "var(--red)", fontSize: "0.8125rem" }}>{error}</div>}

            <button
              className="btn btn-primary"
              style={{ width: "100%" }}
              onClick={handleGetQuote}
              disabled={stage === "quoting" || connectionDown || nothingFits || overCapacity || minR == null || amount < minR}
            >
              {stage === "quoting" ? "Getting quote..." : "Get Quote"}
            </button>
          </div>
        </div>
      )}

      {/* ─── Quote Panel ──────────────────────────────────────────────── */}
      {(stage === "quoted" || stage === "initiating") && quoteResp && (
        <div className="panel fade-in">
          <div className="panel-header">
            <span className="panel-title">
              <span className="icon">≡</span>Top Up Quote
            </span>
            {countdown && (
              <span className={`badge ${countdown === "Expired" ? "badge-muted" : "badge-amber"}`}>
                {countdown === "Expired" ? "Expired" : `Expires in ${countdown}`}
              </span>
            )}
          </div>
          <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {(() => {
              const q = quoteResp.quote;
              const swapFee = q.swap_fee_sat ?? 0;
              const minerFee = q.miner_fee_sat ?? 0;
              const htlcFee = q.htlc_publish_fee_sat ?? 0;
              const totalFee = swapFee + minerFee + htlcFee;
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
                    <div className="stat-card" style={{ flex: 1, minWidth: 140 }}>
                      <div className="stat-label">Amount</div>
                      <div className="stat-value" style={{ fontSize: "1.125rem" }}>
                        {fmtSats(q.amount_sat)}
                      </div>
                    </div>
                    <div className="stat-card" style={{ flex: 1, minWidth: 140 }}>
                      <div className="stat-label">Estimated Fee</div>
                      <div className="stat-value" style={{ fontSize: "1.125rem" }}>
                        ~{fmtSats(totalFee)}
                      </div>
                      {toUsd(totalFee) && (
                        <div style={{ fontSize: "0.6875rem", color: "var(--text-3)", marginTop: 4 }}>
                          (~{toUsd(totalFee)})
                        </div>
                      )}
                    </div>
                    <div className="stat-card" style={{ flex: 1, minWidth: 140 }}>
                      <div className="stat-label">Added to Connection</div>
                      <div className="stat-value" style={{ fontSize: "1.125rem", color: "var(--green)" }}>
                        ~{fmtSats(loopInReceivedSats(q))}
                      </div>
                    </div>
                  </div>
                  {minerFee + htlcFee > 0 && (
                    <div style={{ fontSize: "0.75rem", color: "var(--text-3)" }}>
                      Your connection gets the amount less the swap fee. The Bitcoin network fee of {fmtSats(minerFee + htlcFee)} comes out of your Bitcoin balance on top of the amount.
                    </div>
                  )}
                  {/* Protocol fee breakdown — demoted per U2/Knot 3 */}
                  <TechnicalDetails>
                    {swapFee > 0 && <TechRow label="Swap service fee">{fmtSats(swapFee)}</TechRow>}
                    {minerFee > 0 && <TechRow label="Bitcoin network (miner) fee">{fmtSats(minerFee)}</TechRow>}
                    {htlcFee > 0 && <TechRow label="HTLC publish fee">{fmtSats(htlcFee)}</TechRow>}
                  </TechnicalDetails>
                </div>
              );
            })()}

            {/* Projected state */}
            {projectedPct != null && channelPct != null && (
              <div style={{
                padding: "10px 14px",
                borderLeft: "3px solid var(--amber)",
                background: "var(--bg-3)",
                borderRadius: "0 6px 6px 0",
                fontSize: "0.8125rem",
                fontFamily: "var(--mono)",
                color: "var(--text-2)",
              }}>
                After top up: <span data-testid="capacity-text" style={{ color: CAPACITY_TEXT_COLOR[tone] }}>{channelPct}%</span>
                {" → "}
                <span data-testid="capacity-text" style={{ color: "var(--text)", fontWeight: 600 }}>
                  {Math.min(projectedPct, 100)}%
                </span> available to send
              </div>
            )}

            {!quoteResp.policy_check.ok && (
              <div className="alert warning" style={{ marginBottom: 0 }}>
                <span className="alert-icon">!</span>
                <div className="alert-body">
                  <div className="alert-msg">{(quoteResp.policy_check as { reason: string }).reason}</div>
                </div>
              </div>
            )}

            {error && <div style={{ color: "var(--red)", fontSize: "0.8125rem" }}>{error}</div>}

            <div style={{ display: "flex", gap: 8 }}>
              <button
                className="btn btn-primary"
                style={{ flex: 1 }}
                onClick={openRefillConfirm}
                disabled={stage === "initiating" || countdown === "Expired" || !quoteResp.policy_check.ok}
              >
                {stage === "initiating" ? "Processing..." : "Confirm Top Up"}
              </button>
              <button className="btn btn-outline" onClick={handleReset} disabled={stage === "initiating"}>
                Cancel
              </button>
            </div>

            <ActionConfirmModal controller={confirm} onConfirm={handleConfirm} />
          </div>
        </div>
      )}

      {/* ─── Status Tracking Panel ────────────────────────────────────── */}
      {stage === "tracking" && trackingSwap && (
        <div className="panel fade-in">
          <div className="panel-header">
            <span className="panel-title">
              <span className="icon">◎</span>Top Up Status
            </span>
            <span className={`badge ${memberSwapBadge(trackingSwap.status, trackingSwap.failure_reason, askingLoop(trackingSwap)).cls}`}>
              {memberSwapBadge(trackingSwap.status, trackingSwap.failure_reason, askingLoop(trackingSwap)).label}
            </span>
          </div>
          <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {error && !isOver(trackingSwap) && <div style={{ color: "var(--text-2)", fontSize: "0.8125rem" }}>{error}</div>}
            <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
              <div className="stat-card" style={{ flex: 1, minWidth: 140 }}>
                <div className="stat-label">Amount</div>
                <div className="stat-value" style={{ fontSize: "1.125rem" }}>{fmtSats(trackingSwap.amount_sat)}</div>
              </div>
              {trackingReceipt ? (
                <div className="stat-card" style={{ flex: 1, minWidth: 140 }}>
                  <FeeReceipt receipt={trackingReceipt} usdCents={trackingSwap.actual_fee_usd_cents} />
                </div>
              ) : trackingSwap.actual_fee_sat != null && (
                <div className="stat-card" style={{ flex: 1, minWidth: 140 }}>
                  <div className="stat-label">Actual Fee</div>
                  <div className="stat-value" style={{ fontSize: "1.125rem" }}>{fmtSats(trackingSwap.actual_fee_sat)}</div>
                </div>
              )}
            </div>

            <div
              style={{
                padding: "10px 14px",
                background: "var(--bg-3)",
                border: "1px solid var(--border)",
                borderRadius: 8,
                fontSize: "0.875rem",
                color: trackingSwap.status === "failed" && isOver(trackingSwap) ? "var(--red)" : "var(--text-2)",
              }}
            >
              {statusText(trackingSwap.status, trackingSwap.amount_sat, trackingSwap.failure_reason, askingLoop(trackingSwap))}
              {!isOver(trackingSwap) && (
                <span
                  className="loading-shimmer"
                  style={{ display: "inline-block", width: 12, height: 12, borderRadius: "50%", marginLeft: 8, verticalAlign: "middle" }}
                />
              )}
            </div>

            {!isTerminal(trackingSwap.status) && (
              <TechnicalDetails>
                <TechRow label="Protocol status">
                  {statusTechnical(trackingSwap.status)}
                </TechRow>
              </TechnicalDetails>
            )}
            {trackingSwap.failure_reason && (
              <TechnicalDetails>
                <TechRow label="Failure code">{trackingSwap.failure_reason}</TechRow>
              </TechnicalDetails>
            )}

            {/* U24 H5: status polls failing — say so instead of spinning silently. */}
            {!isOver(trackingSwap) && freshnessStatus(pollFresh, true) === "stale" && (
              <div className="alert warning" style={{ marginBottom: 0 }}>
                <span className="alert-icon">⚠</span>
                <div className="alert-body">
                  <div className="alert-msg">
                    Can't confirm the status right now — last update{" "}
                    {pollFresh.lastSuccessAt != null ? ageLabel(pollFresh.lastSuccessAt, Date.now()) : "unavailable since this page loaded"}.
                    Retrying automatically; your funds are safe either way.
                  </div>
                </div>
              </div>
            )}

            {/* Stuck swap warning */}
            {isStuck && (
              <div className="alert warning" style={{ marginBottom: 0 }}>
                <span className="alert-icon">!</span>
                <div className="alert-body">
                  <div className="alert-msg">
                    Taking longer than expected. Your funds are safe — automatic refund if swap doesn't complete.
                  </div>
                </div>
              </div>
            )}

            {mayStartAnother(trackingSwap) && (
              <div style={{ fontSize: "0.8125rem", color: "var(--text-2)" }}>
                Nothing has changed for a day, so you can start another top-up. If this one still finishes, both amounts will move.
              </div>
            )}

            {(isOver(trackingSwap) || mayStartAnother(trackingSwap) || trackingSwap.status === "quote_created") && (
              <button className="btn btn-outline" onClick={handleReset} style={{ alignSelf: "flex-start" }}>
                {trackingSwap.status === "failed" ? "Start New Top Up" : "New Top Up"}
              </button>
            )}
          </div>
        </div>
      )}

      {/* ─── Recent Top Ups ───────────────────────────────────────────── */}
      <div className="panel fade-in" style={{ marginTop: 20 }}>
        <div className="panel-header">
          <span className="panel-title">
            <span className="icon">↙</span>Recent Top Ups
          </span>
          {!historyLoading && history.length > 0 && (
            <span className="badge badge-muted">{history.length}</span>
          )}
        </div>
        <div className="panel-body">
          {historyLoading ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {[1, 2, 3].map((i) => (
                <div key={i} className="loading-shimmer" style={{ height: 40, borderRadius: 6 }} />
              ))}
            </div>
          ) : historyError !== null && history.length === 0 ? (
            <ErrorState
              bare
              message="Couldn't load your top up history."
              detail={historyError}
              onRetry={loadHistory}
            />
          ) : history.length === 0 ? (
            <div className="empty-state">No top ups yet</div>
          ) : (
            <div className="table-scroll phone-fit-wrap">
              <table className="data-table phone-fit">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th style={{ textAlign: "right" }}>Amount</th>
                    <th>Status</th>
                    <th className="col-secondary" style={{ textAlign: "right" }}>Fee</th>
                  </tr>
                </thead>
                <tbody>
                  {history.map((s) => {
                    const badge = memberSwapBadge(s.status, s.failure_reason, askingLoop(s));
                    const isExpanded = expandedSwapId === s.id;
                    return (
                      <React.Fragment key={s.id}>
                        <tr
                          onClick={() => handleExpandSwap(s.id)}
                          style={{ cursor: "pointer", background: isExpanded ? "color-mix(in srgb, var(--amber) 6%, transparent)" : undefined }}
                        >
                          <td className="td-primary">{swapTime(s.created_at)}</td>
                          <td data-label="Amount" className="td-num td-mono">{s.amount_sat.toLocaleString()}</td>
                          <td data-label="Status"><span className={`badge ${badge.cls}`}>{badge.label}</span></td>
                          <td data-label="Fee" className="td-num td-mono col-secondary">
                            {s.actual_fee_sat != null
                              ? (s.actual_fee_usd_cents != null
                                  // Drive-mode P3 (R40(5)): the stored dollars, sats beneath.
                                  ? <><div>{centsText(s.actual_fee_usd_cents)}</div><div style={{ fontSize: "0.6875rem", color: "var(--text-3)" }}>{s.actual_fee_sat.toLocaleString()}</div></>
                                  : s.actual_fee_sat.toLocaleString())
                              : s.quoted_fee_sat != null
                                ? `~${s.quoted_fee_sat.toLocaleString()}`
                                : "—"}
                          </td>
                        </tr>
                        {isExpanded && (
                          <tr className="row-detail">
                            <td colSpan={4} style={{ padding: 0, border: "none" }}>
                              <div style={{
                                padding: "12px 16px", background: "var(--bg-2)",
                                borderTop: "1px solid var(--border)", borderBottom: "1px solid var(--border)",
                                fontSize: "0.75rem", display: "flex", flexDirection: "column", gap: 8,
                              }}>
                                {!expandedDetail ? (
                                  <div className="loading-shimmer" style={{ height: 60, borderRadius: 6 }} />
                                ) : (
                                  <>
                                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6px 24px" }}>
                                      <div>
                                        <span style={{ color: "var(--text-3)" }}>Amount:</span>{" "}
                                        <strong>{expandedDetail.swap_request.amount_sat.toLocaleString()} sats</strong>
                                      </div>
                                      <div>
                                        <span style={{ color: "var(--text-3)" }}>Status:</span>{" "}
                                        <span className={`badge ${memberSwapBadge(expandedDetail.swap_request.status, expandedDetail.swap_request.failure_reason, askingLoop(expandedDetail.swap_request)).cls}`}>
                                          {memberSwapBadge(expandedDetail.swap_request.status, expandedDetail.swap_request.failure_reason, askingLoop(expandedDetail.swap_request)).label}
                                        </span>
                                      </div>
                                      <div>
                                        <span style={{ color: "var(--text-3)" }}>Quoted Fee:</span>{" "}
                                        {expandedDetail.swap_request.quoted_fee_sat != null
                                          ? `${expandedDetail.swap_request.quoted_fee_sat.toLocaleString()} sats`
                                          : "—"}
                                      </div>
                                      {expandedDetail.receipt ? (
                                        <div style={{ gridColumn: "1 / -1" }}>
                                          <FeeReceipt receipt={expandedDetail.receipt} usdCents={expandedDetail.swap_request.actual_fee_usd_cents} />
                                        </div>
                                      ) : (
                                        <div>
                                          <span style={{ color: "var(--text-3)" }}>Actual Fee:</span>{" "}
                                          {expandedDetail.swap_request.actual_fee_sat != null
                                            ? `${expandedDetail.swap_request.actual_fee_sat.toLocaleString()} sats`
                                            : "—"}
                                        </div>
                                      )}
                                      <div>
                                        <span style={{ color: "var(--text-3)" }}>Created:</span>{" "}
                                        {swapTime(expandedDetail.swap_request.created_at)}
                                      </div>
                                      <div>
                                        <span style={{ color: "var(--text-3)" }}>Updated:</span>{" "}
                                        {swapTime(expandedDetail.swap_request.updated_at)}
                                      </div>
                                    </div>
                                    {expandedDetail.swap_request.failure_reason && (
                                      <>
                                        <div style={{ color: "var(--red)", fontSize: "0.75rem" }}>
                                          {loopFailureSentence(expandedDetail.swap_request.failure_reason, "loop_in", askingLoop(expandedDetail.swap_request))}
                                        </div>
                                        <TechnicalDetails>
                                          <TechRow label="Failure code">{expandedDetail.swap_request.failure_reason}</TechRow>
                                        </TechnicalDetails>
                                      </>
                                    )}
                                    {expandedDetail.execution?.provider_swap_id && (
                                      <div style={{ fontFamily: "var(--font-id)", fontSize: "0.65rem", color: "var(--text-3)", wordBreak: "break-all" }}>
                                        Swap hash: {expandedDetail.execution.provider_swap_id}
                                      </div>
                                    )}
                                    {expandedDetail.execution?.onchain_txid && (
                                      <div style={{ fontFamily: "var(--font-id)", fontSize: "0.65rem", color: "var(--text-3)", wordBreak: "break-all" }}>
                                        On-chain TX: {expandedDetail.execution.onchain_txid}
                                      </div>
                                    )}
                                    {!isOver(expandedDetail.swap_request) && (
                                      <button
                                        className="btn btn-outline"
                                        style={{ alignSelf: "flex-start", fontSize: "0.7rem", padding: "4px 12px" }}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setTrackingId(expandedDetail.swap_request.id);
                                          setTrackingSwap(expandedDetail.swap_request);
                                          setStage("tracking");
                                          setExpandedSwapId(null);
                                        }}
                                      >
                                        View Live Status →
                                      </button>
                                    )}
                                  </>
                                )}
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
