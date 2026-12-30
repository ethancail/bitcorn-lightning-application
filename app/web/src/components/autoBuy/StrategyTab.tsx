// app/web/src/components/autoBuy/StrategyTab.tsx
import { useEffect, useRef, useState } from "react";
import { api, type AutoBuyCapWarning, type AutoBuyMissed, type AutoBuyModel, type AutoBuyStatus, type CurrencyPreference } from "../../api/client";
import HistoryTable from "./HistoryTable";
import CoinbaseCard from "./CoinbaseCard";
import KrakenCard from "./KrakenCard";
import ProviderChoice from "./ProviderChoice";
import { fmtLocalDate } from "../../autoBuy/alertView";
import { canEnableAutoBuy } from "../../autoBuy/enableGate";
import { samePlan, type PlanDraft } from "../../autoBuy/planDraft";
import { executeNowOutcome, lostAnswerOutcome, PRESS_NEVER_ARRIVED, type ExecuteNowOutcome } from "../../autoBuy/executeNow";
import ActionConfirmModal, { useActionConfirm } from "../actionConfirm/ActionConfirmModal";
import { summarizeCatchUp, fmtUsd } from "../actionConfirm/confirmAction";
import { classifyConfirmError, withConfirmView } from "../actionConfirm/confirmErrors";
import { currencyChoiceOffered, exchangeName, holdLabel, KRAKEN_CURRENCY_LINE, type ExchangeName } from "../../autoBuy/exchangeCopy";
import { fmtMultiplier, isMembershipUnconfirmed, membershipInactiveBody, missingKeyFor, nextBuyLine, pctOfFairValue } from "../../autoBuy/modelView";
import CapWarningNotice from "./CapWarningNotice";
import { Icon } from "../icons";

interface Props {
  status: AutoBuyStatus | null;
  onRefresh: () => Promise<unknown>;
  /** The served model (GET /api/autobuy/model), for the next-buy line; null until loaded. */
  model?: AutoBuyModel | null;
  /** What the Strategy form shows, typed changes included. */
  plan: PlanDraft;
  /** Execute Now's runs. The purchase table is keyed on it, so it opens again on
   *  its first page, unfiltered, where the new run is. */
  ranNow: number;
}

// One-line explanation per currency-preference option (spec §6 / §12.3).
const CURRENCY_PREF_HELP: Record<CurrencyPreference, string> = {
  usd_only: "Spends only your USD balance; ignores USDC even if it would cover the buy.",
  usdc_only: "Spends only your USDC balance; ignores USD even if it would cover the buy.",
  usd_preferred: "Spends whichever balance covers the buy, trying USD first.",
  usdc_preferred: "Spends whichever balance covers the buy, trying USDC first.",
};

const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);

/**
 * D-P6-4: the catch-up's unknown outcome, split so the confirm modal can show
 * the first sentence as its heading and the rest under it (F1, Ethan
 * 2026-11-30). The toast joins the two, so both say the same words.
 */
function outcomeUnknownCopy(exchange: ExchangeName): { title: string; detail: string } {
  return {
    title: `${exchange} didn't confirm whether this buy went through.`,
    detail: `Nothing will be bought twice: Auto-Buy checks on its next run. See Orders in ${exchange} for the result.`,
  };
}

/**
 * The catch-up refused because an earlier buy is still held (Ethan,
 * 2026-12-14), split like outcomeUnknownCopy so the modal and the toast say
 * the same words (screenshot gate, 2026-12-16).
 */
function heldBuyCopy(exchange: ExchangeName): { title: string; detail: string } {
  return {
    title: `Not placed: an earlier buy's outcome is still being checked on ${exchange}.`,
    detail: "Nothing was bought; try again once it's resolved.",
  };
}

/** The catch-up refused because Auto-Buy is running a tick just now, as Execute Now is. */
const TICK_RUNNING = {
  title: "Not placed: Auto-Buy is running right now.",
  detail: "Nothing was bought; try again in a moment.",
};

/** Why "Buy missed intervals" is disabled while a buy is held; Execute Now's reason. */
const HELD_BUY_REASON = "A buy's outcome is being checked first";

/**
 * What the member is told when the catch-up refuses.
 *
 * ⚠ EVERY BRANCH RETURNS COPY ETHAN ACCEPTED — except powerlaw-dca's three
 * (not_entitled, price_unavailable, and zero_multiplier's tier wording), which
 * are DRAFTS awaiting his review (R25). Refusals with no accepted string
 * take the accepted GENERIC FRAME carrying the code verbatim — deliberately,
 * because inventing prose here is the one thing the spec forbids outright, and
 * a code a member can quote in a report beats a sentence nobody signed off.
 *
 * The split between member-facing prose and the generic frame is Ethan's
 * ruling: prose for the member's own switches and for what they can act on,
 * the gate's own reason inside one frame for everything else.
 */
function catchUpRefusalMessage(
  body: {
    error?: string;
    reason?: string;
    cap?: { window: "7d" | "30d"; cap_usd: number; headroom_usd: number; unit_usd: number };
    /** powerlaw-dca R22: on `price_unavailable` only. */
    price?: { age_minutes: number | null; limit_minutes: number };
    actual?: { intervals: number; usd: number };
    funds?: {
      needed_usd: number;
      considered: Array<"USD" | "USDC">;
      usd_balance: number | null;
      usdc_balance: number | null;
    };
  } | null,
  ctx: { pausedReason: string | null; exchange: ExchangeName },
): string {
  const code = body?.error ?? "unknown";
  const tail = "Nothing was bought; the missed intervals are still listed.";

  // NS — the member's own switch, or a system pause. Both put a banner on this
  // very surface (PausedBanner, above), so "the notice above" is true.
  // ⚠ `address_not_whitelisted` was a second disjunct here and is GONE. It was
  // dead twice over, and the simpler argument is the decisive one: the route
  // only reaches that refusal AFTER `canSchedule` passes, which requires
  // `paused_reason` to be null — while this branch requires `pausedReason` to
  // be truthy. The two conditions are mutually exclusive, so the arm could
  // never be taken. (Independently, the state it describes — enabled with no
  // whitelist timestamp — is one the application cannot produce.)
  //
  // ⚠ THE API-SIDE GUARD IS NOT THIS, AND STAYS — `runCatchUp`'s own
  // `address_not_whitelisted` return in `app/api/src/autoBuy/scheduler.ts`
  // (find it with `grep -n 'code: "address_not_whitelisted"'`; line cites in
  // this arc have drifted three times under its own edits). A direct sqlite
  // write can still produce that state, and an unreachable guard on a money
  // path is defence in depth, not dead weight. Two different things; do not
  // remove one because the other went.
  if (code === "not_schedulable" && ctx.pausedReason) {
    return `Not placed: Auto-Buy is paused — see the notice above. ${tail}`;
  }

  // R-cap — the only rolling refusal D5 leaves. Every figure is a FIELD.
  // "7-day" / "30-day", not "week"/"month": the windows are rolling.
  if (code === "rolling_cap_no_headroom" && body?.cap) {
    const { window, cap_usd, headroom_usd, unit_usd } = body.cap;
    const label = window === "7d" ? "7-day" : "30-day";
    return `Not placed: this ${label} limit of ${fmtUsd(cap_usd)} has ${fmtUsd(headroom_usd)} left — less than one missed buy (${fmtUsd(unit_usd)}). ${tail}`;
  }

  // powerlaw-dca R22 — the entitlement gate refused (403). The gate's own
  // reason picks the sentence. No "see the notice above": the page's
  // entitlement notice comes from the status poll, which may not have caught
  // up with the gate yet. An unknown reason takes the frame.
  // ⚠ R25: DRAFT copy for Ethan's review.
  // Capture review item 6: the page notice's own body for the reason.
  if (code === "not_entitled") {
    const why = membershipInactiveBody(body?.reason);
    if (why) return `Not placed: membership ${isMembershipUnconfirmed(body?.reason) ? "not confirmed" : "inactive"}. ${why} ${tail}`;
  }

  // powerlaw-dca R22 — no spot price fresh enough to decide on (503). Every
  // figure is a FIELD; without `price` the frame carries the code.
  // ⚠ R25: DRAFT copy for Ethan's review.
  if (code === "price_unavailable" && body?.price) {
    const { age_minutes, limit_minutes } = body.price;
    return age_minutes === null
      ? `Not placed: no Bitcoin price has been fetched yet, and a buy needs one from the last ${limit_minutes} minutes. ${tail}`
      : `Not placed: the latest Bitcoin price is ${age_minutes} minutes old, and a buy needs one from the last ${limit_minutes} minutes. ${tail}`;
  }

  // R-zero — the tier, not a zone (powerlaw-dca). `reason` is for logs and is
  // not parsed. ⚠ R25: DRAFT copy for Ethan's review.
  if (code === "zero_multiplier") {
    return `Not placed: Bitcoin's price is now so far above fair value that its tier is 0×, so there is nothing to buy. ${tail}`;
  }

  // R-409 — the ROUTE's 409. The middleware's confirmation_mismatch is a
  // different refusal and takes the frame.
  if (code === "catch_up_amount_changed" && body?.actual) {
    return `The amount changed since this was shown (now ${fmtUsd(body.actual.usd)}). Nothing was bought — review and confirm again.`;
  }

  // R-bal — TWO forms, selected on how many currencies the preference weighed.
  //
  // ⚠ ONE STRING CANNOT SERVE BOTH CASES HONESTLY, and that is the ruling's
  // point rather than an implementation convenience. `selectCurrency` tests
  // INDEPENDENT coverage only — no split-fill — so under a `*_preferred`
  // preference a refusal means NEITHER balance alone covered the total, and
  // any combined figure ("you are $400 short" on 600 + 600 against 1000)
  // would be false.
  //
  // ⚠ `null` means NOT CONSIDERED, never zero: a missing Coinbase account
  // reads 0. So the one-currency form can never name the other balance — that
  // falls out of the field shape rather than needing a rule here.
  //
  // "below" and "neither … covers" are both exact: coverage is `>=`, so a
  // refusal means strictly less.
  if (code === "insufficient_funds" && body?.funds) {
    const f = body.funds;
    if (f.considered.length === 1) {
      const currency = f.considered[0];
      const balance = currency === "USD" ? f.usd_balance : f.usdc_balance;
      return `Not placed: your ${ctx.exchange} ${currency} balance is ${fmtUsd(balance ?? 0)}, below the ${fmtUsd(f.needed_usd)} needed. Fund the account and try again; nothing was bought and the missed intervals are still listed.`;
    }
    return `Not placed: neither balance covers the ${fmtUsd(f.needed_usd)} needed — USD ${fmtUsd(f.usd_balance ?? 0)}, USDC ${fmtUsd(f.usdc_balance ?? 0)}. A single buy is paid from one currency, not both. Fund either account and try again; nothing was bought and the missed intervals are still listed.`;
  }

  // R-unknown (P6, D-P6-4) — NOT "Not placed": the exchange may have taken the
  // order. The route raises no failed_buy row; a held row claims the intervals
  // (kraken-unknown-outcome F-A), and the next run finds the order under the same
  // id or places it, so it is never bought twice.
  if (code === "order_outcome_unknown") {
    const u = outcomeUnknownCopy(ctx.exchange);
    return `${u.title} ${u.detail}`;
  }

  // Ethan, 2026-12-14: refused while an earlier buy's outcome is still being
  // checked. Nothing was placed or claimed.
  if (code === "buy_outcome_unknown") {
    const h = heldBuyCopy(ctx.exchange);
    return `${h.title} ${h.detail}`;
  }
  if (code === "tick_in_flight") return `${TICK_RUNNING.title} ${TICK_RUNNING.detail}`;

  // GEN — including an `insufficient_funds` that arrives WITHOUT `funds`, which
  // an older API would send. The frame is accepted copy and stays the fallback
  // rather than the branch above guessing at figures it does not have.
  return `Not placed (${code}). ${tail}`;
}

/**
 * The Missed buys block (spec §4 A1–A3; §5 H / B-full / B-partial / B-degraded
 * / B-error / BTN / M-full / M-partial / OK).
 *
 * THREE BODIES, not two — the header is the same in all of them:
 *   · `missed` with amounts      → B-full (+ B-partial when the caps bind)
 *   · `missed` without amounts   → B-degraded (valuation unavailable)
 *   · `missedError`              → B-error (the summary could not be computed)
 *
 * Renders while `enabled = 0` too: the intervals were missed either way, and a
 * refusal then carries NS, which points at the pause banner above.
 *
 * ⚠ The block does NOT render when there is neither — no empty state, no
 * "0 missed". Three states, and only two of them draw anything.
 */
function MissedBuysBlock({
  missed, missedError, pausedReason, frequency, exchange, holdSeconds, held, onRefresh,
}: {
  /** A buy's outcome is still being checked (config.buy_outcome_unknown): the catch-up would be refused. */
  held: boolean;
  /** The active exchange and its hold, for the confirm body and the refusal copy (P6). */
  exchange: ExchangeName;
  holdSeconds: number | undefined;
  missed: AutoBuyMissed | null;
  /**
   * Why the summary could not be computed, or null.
   *
   * ⚠ `missed` is null WHENEVER this is set — the status route computes the
   * summary in a `try` whose `catch` sets this and leaves `missed` at its
   * initialised null. That is why the mount condition is a disjunction: a
   * body-only change here would have rendered nothing at all, because the
   * block used to mount on `missed` alone.
   */
  missedError: string | null;
  pausedReason: string | null;
  /**
   * The node's configured cadence, rendered verbatim into the lead.
   *
   * ⚠ READ, NOT ASSUMED. This said "weekly" unconditionally, which is false on
   * a node set to daily — exactly the class of defect this arc exists to fix,
   * one surface over. The value comes from `autobuy_config.frequency`, which
   * PATCH /api/autobuy/config validates against the four known values, so an
   * unexpected string cannot arrive through the API.
   */
  frequency: string;
  onRefresh: () => Promise<unknown>;
}) {
  const confirm = useActionConfirm();
  // "refusal": the two refusals whose modal view is tinted amber (ruling A);
  // the toast under it takes the same tone (screenshot gate, Ethan 2026-12-17).
  const [toast, setToast] = useState<{ kind: "success" | "error" | "refusal"; message: string } | null>(null);

  const n = missed?.intervals ?? 0;
  const dates = missed ? `${fmtLocalDate(missed.oldest_slot)} and ${fmtLocalDate(missed.newest_slot)}` : "";
  const lead = `${n} ${frequency} ${plural(n, "buy", "buys")} ${plural(n, "was", "were")} missed between ${dates}`;

  // DEGRADED: count and dates are known, no amount is. Claim nothing else —
  // the row carries no cause, so the block asserts none and points at the
  // page's price notice, which renders on this tab.
  const degraded = !!missed && (missed.estimated_usd === null || missed.fits_now === null);

  const fits = missed?.fits_now ?? null;
  const remainder = missed?.remainder ?? null;

  const doConfirm = async (): Promise<void> => {
    if (!fits) return;
    const res = await api.catchUpAutoBuy({
      expected_intervals: fits.intervals,
      expected_usd: fits.estimated_usd,
    });
    const left = res.remainder_intervals;
    const clause = left > 0
      ? ` ${left} missed ${plural(left, "buy", "buys")} ${plural(left, "remains", "remain")} and can be bought once the limit frees up.`
      : "";
    setToast({ kind: "success", message: `Order placed for ${fmtUsd(res.usd)}.${clause} Check history.` });
    await onRefresh();
  };

  return (
    <div className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-header">Missed buys</div>
      <div className="panel-body">
        {toast && (
          <div className={`alert ${toast.kind === "success" ? "healthy" : toast.kind === "refusal" ? "warning" : "critical"}`} style={{ marginBottom: 16 }}>
            <div className="alert-body">{toast.message}</div>
          </div>
        )}

        {missedError ? (
          // B-error. One sentence, and deliberately nothing more.
          //
          // ⚠ It asserts NO cause and — unlike B-degraded — points at NO
          // notice. The cause is a server-side throw with no member-facing
          // surface anywhere on this page, so a pointer would point at
          // nothing: exactly the defect found in B-degraded's "see the notice
          // above" before the valuation banner's tab gate was widened. The raw
          // error is not shown either; it is for the logs, not the farmer.
          //
          // No count, no dates, no button, no modal — `missed` is null in this
          // state by construction, so there is nothing else the code has.
          <p style={{ margin: 0 }}>Missed buys can't be shown right now.</p>
        ) : degraded ? (
          <p style={{ margin: 0 }}>{lead}. The amount can't be calculated right now — see the notice above.</p>
        ) : (
          <>
            <p style={{ margin: 0 }}>
              {/* Reached only when `missed` is non-null AND not degraded —
                  both narrowed above, but TypeScript cannot carry that through
                  the ternary, hence the explicit reads. */}
              {/* powerlaw-dca: the tier and the ratio behind it, never a
                  zone. ⚠ R25: DRAFT copy for Ethan's review. */}
              {lead}. Buying them now would place one order of about {fmtUsd(missed!.estimated_usd!)} ({n} × {fmtUsd(missed!.base_unit_usd)} × {fmtMultiplier(missed!.multiplier!)}{missed!.ratio != null ? `, Bitcoin at ${pctOfFairValue(missed!.ratio)} of fair value` : ""}) at today's price. The final amount is set when you confirm.
            </p>

            {remainder && fits && (
              <p style={{ marginTop: 10, marginBottom: 0 }}>
                {fits.intervals} of {n} missed buys {plural(fits.intervals, "fits", "fit")} within this {remainder.binding_window === "7d" ? "7-day" : "30-day"} limit: about {fmtUsd(fits.estimated_usd)}. {remainder.intervals} missed {plural(remainder.intervals, "buy", "buys")} (about {fmtUsd(remainder.estimated_usd)}) {plural(remainder.intervals, "remains", "remain")} and can be bought once the limit frees up.
              </p>
            )}

            <div style={{ marginTop: 14 }}>
              <button
                className="btn btn-primary"
                disabled={held}
                title={held ? HELD_BUY_REASON : ""}
                onClick={() => {
                  if (!fits || held) return;
                  confirm.open(summarizeCatchUp({
                    intervals: n,
                    fitsIntervals: fits.intervals,
                    fitsUsd: fits.estimated_usd,
                    remainderIntervals: remainder?.intervals ?? 0,
                    exchange,
                    holdLabel: holdLabel(holdSeconds),
                  }));
                }}
              >
                Buy missed intervals
              </button>
            </div>
          </>
        )}
      </div>

      {/* The modal owns the typed challenge; the button inside it stays
          disabled until the two-decimal target is typed character for
          character. classifyConfirmError distinguishes a 409 from a 400 so a
          gate refusal never renders as "something went wrong". */}
      <ActionConfirmModal
        controller={confirm}
        onConfirm={async () => {
          try {
            await doConfirm();
          } catch (err) {
            const cls = classifyConfirmError(err);
            const body = (err as { body?: Parameters<typeof catchUpRefusalMessage>[0] })?.body ?? null;
            setToast({
              kind: body?.error === "order_outcome_unknown" || body?.error === "buy_outcome_unknown" || body?.error === "tick_in_flight" ? "refusal" : "error",
              // A confirmation-gate failure with no route-level code is the
              // gate's own refusal — render its classified detail rather than
              // a frame carrying a code the member cannot act on.
              message: cls && cls.kind === "mismatch" && !body?.error
                ? cls.detail
                : catchUpRefusalMessage(body, { pausedReason, exchange }),
            });
            // F1: the modal sits over the toast, so it must say the same
            // thing, not "The action failed" over the bare code. "Try again"
            // stays: a retry reuses the same cl_ord_id, so it cannot buy twice.
            if (body?.error === "order_outcome_unknown" && err && typeof err === "object") {
              // Screenshot gate 2026-12-16, ruling A: the modal stops asking
              // "Buy N missed intervals?" over this, and the block is tinted.
              // The two headings: Ethan, 2026-12-16 ("3 recs").
              throw withConfirmView(err, { kind: "other", ...outcomeUnknownCopy(exchange), heading: "Buy not confirmed yet", tone: "refusal", retryable: true, isBug: false });
            }
            // Screenshot gate 2026-12-16: refused while an earlier buy is held.
            // No "Try again": an immediate retry is refused the same way.
            // Follow-up d: nothing was placed, so the Amount row and the
            // "One market buy…" line are hidden under this refusal.
            if ((body?.error === "buy_outcome_unknown" || body?.error === "tick_in_flight") && err && typeof err === "object") {
              const copy = body.error === "tick_in_flight" ? TICK_RUNNING : heldBuyCopy(exchange);
              throw withConfirmView(err, { kind: "other", ...copy, heading: "Missed intervals not bought", tone: "refusal", hideSummary: true, retryable: false, isBug: false });
            }
            throw err;
          }
        }}
      />
    </div>
  );
}

export default function StrategyTab({ status, onRefresh, model = null, plan, ranNow }: Props) {
  if (!status?.config) {
    return (
      <div className="panel"><div className="panel-body">
        <em className="text-dim">Config unavailable. Backend may not be initialized.</em>
      </div></div>
    );
  }
  const cfg = status.config;
  const nextBuy = nextBuyLine(model, status.entitlement, missingKeyFor(status));

  return (
    <div>
      {cfg.paused_reason && <PausedBanner reason={cfg.paused_reason} exchange={exchangeName(cfg.provider)} />}

      {/* Unclaimed passed-over intervals — OR the fact that we could not find
          out. The second disjunct is the whole point: `missed` is null when
          `missed_error` is set, so mounting on `missed` alone made the block
          vanish on a status-side failure, which is the same "surface says
          nothing while something is wrong" shape that opened this arc.
          Neither set → nothing renders, as A1 requires. */}
      {(status.missed || status.missed_error) && (
        <MissedBuysBlock
          missed={status.missed}
          missedError={status.missed_error}
          pausedReason={cfg.paused_reason}
          frequency={cfg.frequency}
          exchange={exchangeName(cfg.provider)}
          holdSeconds={cfg.hold_seconds}
          held={cfg.buy_outcome_unknown === true}
          onRefresh={onRefresh}
        />
      )}

      {/* powerlaw-dca: the next-buy line, worded from the served model
          (Ethan's ruling, copy follow-up item 4). DRAFT copy (R25). */}
      {nextBuy && (
        <p className="text-dim" data-testid="next-buy-line" style={{ margin: "0 0 12px" }}>{nextBuy}</p>
      )}
      {/* Strategy editor: base amount, schedule, currency (R13: no multipliers). */}
      <StrategyEditor config={cfg} plan={plan} onSaved={onRefresh} />

      <HistoryTable key={ranNow} sweepDayOfWeek={cfg.sweep_day_of_week} withdrawalsOpen={cfg.withdraw_address_whitelisted_at != null && !cfg.withdrawals_wait} />
      {/* kraken-autobuy P4e: the exchange choice, then that exchange's card. */}
      <ProviderChoice status={status} onRefresh={onRefresh} />
      {cfg.provider === "kraken"
        ? <KrakenCard status={status} onRefresh={onRefresh} />
        : <CoinbaseCard status={status} onRefresh={onRefresh} />}
    </div>
  );
}

function StrategyEditor({ config, plan, onSaved }: { config: NonNullable<AutoBuyStatus["config"]>; plan: PlanDraft; onSaved: () => Promise<unknown> }) {
  const { baseUnit, frequency, currencyPref } = plan.shown!; // there whenever `config` is
  const { saving, setSaving } = plan;
  const [toast, setToast] = useState<{ kind: "success" | "error"; message: string } | null>(null);
  // The save response's cap warning (R4/R21). `undefined` until a save, when
  // the status poll's warning shows instead.
  const [savedCapWarning, setSavedCapWarning] = useState<AutoBuyCapWarning | null | undefined>(undefined);
  const edit: PlanDraft["edit"] = (change) => {
    setToast((t) => (t?.kind === "success" ? null : t)); // "Saved." is not true of what is typed now
    plan.edit(change);
  };

  const handleSave = async () => {
    setSaving(true); setToast(null);
    try {
      const base = Number(baseUnit);
      if (!Number.isFinite(base) || base <= 0) { setToast({ kind: "error", message: "Base unit must be a positive number." }); setSaving(false); return; }
      // R13: no multipliers in the body — the tiers are fixed, and the API
      // refuses a body carrying them (400 multipliers_fixed).
      const res = await api.patchAutoBuyConfig({
        base_unit_usd: base,
        frequency,
        currency_preference: currencyPref,
      });
      setSavedCapWarning(res.cap_warning ?? null);
      setToast({ kind: "success", message: "Saved." });
      await onSaved();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Unknown error.";
      setToast({ kind: "error", message: msg });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-header">Strategy</div>
      <div className="panel-body">
        {toast && (
          <div className={`alert ${toast.kind === "success" ? "healthy" : "critical"}`} style={{ marginBottom: 16 }}>
            <div className="alert-body">{toast.message}</div>
          </div>
        )}

        <CapWarningNotice warning={savedCapWarning !== undefined ? savedCapWarning : config.cap_warning} />

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16, marginBottom: 16 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span className="text-dim" style={{ fontSize: "0.875rem" }}>Base unit (USD)</span>
            <input className="form-input" type="number" step="1" min="1" value={baseUnit} onChange={(e) => edit({ baseUnit: e.target.value })} />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span className="text-dim" style={{ fontSize: "0.875rem" }}>Frequency</span>
            <select className="form-input" value={frequency} onChange={(e) => edit({ frequency: e.target.value as typeof frequency })}>
              <option value="daily">Daily</option>
              <option value="weekly">Weekly</option>
              <option value="biweekly">Biweekly</option>
              <option value="monthly">Monthly</option>
            </select>
          </label>
        </div>

        {currencyChoiceOffered(config.provider) ? (
          <div style={{ marginBottom: 16 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span className="text-dim" style={{ fontSize: "0.875rem" }}>Currency Preference</span>
              <select
                className="form-input"
                value={currencyPref}
                onChange={(e) => edit({ currencyPref: e.target.value as CurrencyPreference })}
                title={CURRENCY_PREF_HELP[currencyPref]}
              >
                <option value="usd_only">USD only</option>
                <option value="usdc_only">USDC only</option>
                <option value="usd_preferred">Both, USD first</option>
                <option value="usdc_preferred">Both, USDC first</option>
              </select>
            </label>
            <div className="text-dim" style={{ fontSize: "0.875rem", marginTop: 4 }}>
              {CURRENCY_PREF_HELP[currencyPref]}
            </div>
          </div>
        ) : (
          <div data-testid="kraken-currency-line" className="text-dim" style={{ fontSize: "0.875rem", marginBottom: 16 }}>
            {KRAKEN_CURRENCY_LINE}
          </div>
        )}

        {/* R13 / Q4: the multipliers are the model's fixed tiers.
            ⚠ R25: DRAFT copy for Ethan's review. */}
        <div className="text-dim" style={{ fontSize: "0.875rem", marginBottom: 16 }}>
          Each buy is your base amount times the tier for today's price; the tiers are fixed and listed on the Valuation Chart tab.
        </div>

        <button className="btn btn-primary" onClick={handleSave} disabled={saving}>{saving ? "Saving…" : "Save Strategy"}</button>
      </div>
    </div>
  );
}

/**
 * `on`: the message speaks of Auto-Buy being on (or off), and goes when that changes.
 * `unsaved`: it goes once nothing is unsaved. The card stays while the member goes from
 * tab to tab, so a message must not outlive what it says.
 */
type ControlToast = ExecuteNowOutcome & { on?: boolean; unsaved?: boolean };

/**
 * On or paused, above the tabs. Pause is in reach on every tab; what starts buying
 * (Enable, Execute Now) only where the plan it buys by is in view.
 */
export function MasterControl({ status, onRefresh, onRan, plan, planInView }: {
  status: AutoBuyStatus; onRefresh: () => Promise<unknown>; onRan: () => void; plan: PlanDraft; planInView: boolean;
}) {
  const cfg = status.config;
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<ControlToast | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const enabled = cfg?.enabled === true;
  const latest = useRef({ plan, enabled });
  latest.current = { plan, enabled };
  useEffect(() => { setToast((t) => (t?.on !== undefined && t.on !== enabled ? null : t)); }, [enabled]);
  useEffect(() => { if (!plan.unsaved) setToast((t) => (t?.unsaved ? null : t)); }, [plan.unsaved]);

  if (!cfg) return null;
  const pausedReason = cfg.paused_reason;
  const canEnable = canEnableAutoBuy(status); // the active provider's credentials (kraken-autobuy P4e)

  const doEnable = async () => {
    setBusy(true); setToast(null);
    try {
      // Buying starts by what the node holds, so the screen must show exactly that. Read now:
      // the page's poll can be 30 s old, and another window may have saved since.
      const held = (await api.getAutoBuyStatus().catch((err) => {
        if (latest.current.plan.unsaved) return null;
        throw err;
      }))?.config;
      const { shown, unsaved } = latest.current.plan; // it can be typed in while the node is asked
      if (!held || !shown || !samePlan(shown, held)) {
        if (unsaved) setToast({ kind: "skipped", message: ENABLE_UNSAVED, on: false, unsaved: true });
        else await onRefresh(); // the node's plan comes on the screen, and the next press is for that one
        return;
      }
      await api.enableAutoBuy();
      setToast({ kind: "success", message: "Auto-Buy enabled.", on: true });
      await onRefresh();
    }
    catch (err) {
      setToast({ kind: "error", message: err instanceof Error ? err.message : "Enable failed.", on: false });
      void onRefresh(); // without an answer it may be on
    }
    finally { setBusy(false); }
  };
  const doPause = async () => {
    setBusy(true); setToast(null);
    try {
      try { await within(8000, api.pauseAutoBuy()); }
      catch (err) {
        if (nodeAnswered(err)) {
          setToast({ kind: "error", message: err instanceof Error ? err.message : "Pause failed.", on: true });
          return;
        }
        if (!(await readsPaused()) && latest.current.enabled) {
          setToast({ kind: "error", message: PAUSE_NO_ANSWER, on: true });
          void onRefresh(); // not awaited: Pause must work again at once
          return;
        }
      }
      setToast({ kind: "success", message: "Auto-Buy paused.", on: false });
      await onRefresh();
    }
    finally { setBusy(false); }
  };
  /** Does the screen show the plan the node just gave, by which it would buy? If not, the page says so or shows that plan. */
  const buysByThePlanShown = async (node: AutoBuyStatus | null): Promise<boolean> => {
    const held = node?.config;
    const { shown, unsaved } = latest.current.plan;
    if (held && shown && samePlan(shown, held)) return true;
    if (unsaved) setToast({ kind: "skipped", message: EXECUTE_NOW_UNSAVED, unsaved: true });
    // Not read: a buy is made at once, so not on a guess.
    else if (!held) setToast({ kind: "skipped", message: PRESS_NEVER_ARRIVED });
    else {
      // Changed elsewhere: that plan comes on the screen, and the next press is for that one.
      setToast({ kind: "skipped", message: EXECUTE_NOW_CHANGED_ELSEWHERE });
      await onRefresh();
    }
    return false;
  };
  const doExecuteNow = async () => {
    // The buy the member is shown and agrees to; the server refuses once it has moved.
    const shown = cfg.next_run_at;
    setBusy(true); setToast(null);
    try {
      // Unsaved by what the page last read: ask the node before the question, not after it.
      if (plan.unsaved && !(await buysByThePlanShown(await api.getAutoBuyStatus().catch(() => null)))) return;
      if (!confirm(EXECUTE_NOW_CONFIRM)) return;
      // Read on both sides, not from the page's poll: that can be 30 s old, and
      // a buy it hasn't seen would be taken for this one. Nor may the plan be
      // another than the one on the screen: another window may have saved since.
      const before = await api.getAutoBuyStatus().catch(() => null);
      if (!(await buysByThePlanShown(before))) return;
      let answered = true;
      try {
        await api.executeAutoBuyNow(shown);
      } catch (err) {
        if (isRefusal(err)) {
          setToast({ kind: "error", message: executeNowErrorText(err) });
          await onRefresh();
          return;
        }
        // No answer (a locked phone, a dropped Wi-Fi) isn't "nothing happened": the node
        // may be buying. The button stays locked until the node has said.
        answered = false;
        setToast({ kind: "skipped", message: EXECUTE_NOW_NO_ANSWER });
      }
      const after = answered ? await api.getAutoBuyStatus().catch(() => null) : await statusOnceIdle(() => mounted.current);
      if (!mounted.current) return;
      onRan();
      setToast(answered ? executeNowOutcome(before, after) : lostAnswerOutcome(before, after, shown));
      await onRefresh();
    }
    finally { setBusy(false); }
  };
  const exchange = exchangeName(cfg.provider);
  const held = cfg.buy_outcome_unknown === true;
  const threshold = cfg.failure_pause_threshold;

  return (
      <div className="panel" data-testid="auto-buy-state" style={{ marginBottom: 16 }}>
        <div className="panel-body" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
          <div>
            <div style={{ fontSize: "1rem", fontWeight: 600, marginBottom: 2 }}>
              {enabled ? <span style={{ color: "var(--green)" }}>● Enabled</span> : <span className="text-dim">○ Paused</span>}
            </div>
            <div className="text-dim" style={{ fontSize: "0.875rem" }}>
              {enabled && held
                ? `Checking a buy whose outcome is unknown: Auto-Buy is looking it up on ${exchange} before it buys again.`
                : enabled
                ? cfg.next_run_at
                  ? `Next scheduled tick: ${new Date(cfg.next_run_at * 1000).toLocaleString()}`
                  : "No scheduled tick yet"
                : pausedReason ? pausedLine(pausedReason, exchangeName(cfg.provider)) : "Master switch is off"}
            </div>
            {cfg.consecutive_failures > 0 && (
              <div className="warn-mark" style={{ fontSize: "0.875rem", color: "var(--text)", marginTop: 2 }}>
                {cfg.consecutive_failures} consecutive failure{cfg.consecutive_failures === 1 ? "" : "s"}{threshold != null ? ` (auto-pause at ${threshold})` : ""}
              </div>
            )}
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            {enabled ? (
              <>
                {planInView && <button className="btn btn-outline" onClick={doExecuteNow} disabled={busy || held || plan.saving} title={held ? HELD_BUY_REASON : ""}>{busy ? "…" : "Execute Now"}</button>}
                <button className="btn btn-outline" onClick={doPause} disabled={busy}>{busy ? "…" : "Pause"}</button>
              </>
            ) : planInView && (
              <button className="btn btn-primary" onClick={doEnable} disabled={busy || !canEnable || plan.saving} title={!canEnable ? "Connect + whitelist credentials first" : ""}>
                {busy ? "…" : "Enable"}
              </button>
            )}
          </div>
        </div>
        {toast && (planInView || !toast.unsaved) && (
          <div className={`alert ${toast.kind === "success" ? "healthy" : toast.kind === "skipped" ? "warning" : "critical"}`} style={{ margin: "0 16px 16px" }}>
            <div className="alert-body">{toast.message}</div>
          </div>
        )}
      </div>
  );
}

// All of these: Ethan, 2026-12-30.
const EXECUTE_NOW_UNSAVED = "You changed your plan but haven't saved it. Press Save Strategy first, then press Execute Now again.";
const EXECUTE_NOW_CHANGED_ELSEWHERE = "Your plan was changed in another window or on another device. This page now shows it, and nothing was bought. Check it, then press Execute Now again.";
const ENABLE_UNSAVED = "You changed your plan but haven't saved it. Press Save Strategy first, then turn Auto-Buy on.";
const PAUSE_NO_ANSWER = "Your node didn't answer, so Auto-Buy may still be on. Check that your node is running, then press Pause again.";

/** The answer, or an error once `ms` have passed. The request itself goes on: a late Pause is still wanted. */
function within<T>(ms: number, answer: Promise<T>): Promise<T> {
  return Promise.race([answer, new Promise<never>((_, no) => setTimeout(no, ms, new Error("no answer")))]);
}

/** Did the node itself say no? Without a status nothing came back; 502 to 504 come from whatever stands before it. */
function nodeAnswered(err: unknown): boolean {
  const status = (err as { status?: number } | null)?.status;
  return status !== undefined && ![502, 503, 504].includes(status);
}

/** After a lost Pause: does the node say it is paused? A few tries, so that a short break in the line passes. */
async function readsPaused(): Promise<boolean> {
  for (let i = 0; i < 3; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 2000));
    const s = await within(4000, api.getAutoBuyStatus()).catch(() => null);
    if (s?.config) return !s.config.enabled;
  }
  return false;
}

/**
 * What the member agrees to (consent text; StrategyTab.executeNow.test.tsx).
 * The route makes the scheduled buy due now and runs a tick, so the buy is
 * placed now, unless a cap or check refuses it, and the schedule restarts.
 */
const EXECUTE_NOW_CONFIRM =
  "Buy now? This places your next scheduled buy now instead of at its scheduled time, and your schedule restarts from now. Every cap and check still applies.";

const EXECUTE_NOW_NO_ANSWER = "Your node's answer didn't arrive. Checking whether the buy was made; please wait.";

/** Did the node say no? Without a status there was no answer, and after a 5xx nobody knows what ran. */
function isRefusal(err: unknown): boolean {
  const status = (err as { status?: number } | null)?.status;
  return status !== undefined && status >= 400 && status < 500;
}

/** The status, once it can be read and no tick is running. Null when the member has left the page. */
async function statusOnceIdle(stillHere: () => boolean): Promise<AutoBuyStatus | null> {
  while (stillHere()) {
    const s = await api.getAutoBuyStatus().catch(() => null);
    if (s?.config && !s.config.tick_in_flight) return s;
    await new Promise((r) => setTimeout(r, 3000));
  }
  return null;
}

/** Execute Now's refusals (409, kraken-unknown-outcome F-C) in words; anything else as the API sent it. */
function executeNowErrorText(err: unknown): string {
  const code = (err as { code?: string } | null)?.code;
  switch (code) {
    case "buy_outcome_unknown": return "Not run: a buy's outcome is still being checked. Auto-Buy looks it up before it buys again, so nothing was bought.";
    case "schedule_moved": return "Not run: the scheduled buy you pressed for has already run or moved, so nothing more was bought. The page now shows the next one.";
    case "not_enabled": return "Not run: Auto-Buy isn't enabled, so nothing was bought.";
    case "tick_in_flight": return "Not run: Auto-Buy is already running a tick. Nothing was bought; try again in a moment.";
    default: return err instanceof Error ? err.message : "Execute failed.";
  }
}

/** A pause reason's words on the active exchange, or undefined for a reason with no entry. */
function pauseCopy(reason: string, exchange: ExchangeName): { title: string; body: string } | undefined {
  return (exchange === "Kraken" ? KRAKEN_PAUSED_MESSAGES[reason] : undefined) ?? PAUSED_MESSAGES[reason];
}

/**
 * The master control's paused line (ruling C1b, P6 capture review): the
 * banner's title, never the raw code, on both exchanges — "Paused: No Kraken
 * key". A title that already starts "Paused" is shown as it is, so it never
 * reads "Paused: Paused …". Only a reason with no entry falls back to its code.
 */
function pausedLine(reason: string, exchange: ExchangeName): string {
  const copy = pauseCopy(reason, exchange);
  if (!copy) return `Paused: ${reason}`;
  return copy.title.startsWith("Paused") ? copy.title : `Paused: ${copy.title}`;
}

function PausedBanner({ reason, exchange }: { reason: string; exchange: ExchangeName }) {
  const { title, body } = pauseCopy(reason, exchange)
    ?? { title: "Auto-Buy paused", body: `paused_reason=${reason}` };
  return (
    <div className="alert warning" style={{ marginBottom: 16 }}>
      <span className="alert-icon"><Icon name="warn" /></span>
      <div className="alert-body">
        <div className="alert-type">{title}</div>
        <div className="alert-msg">{body}</div>
      </div>
    </div>
  );
}

const PAUSED_MESSAGES: Record<string, { title: string; body: string }> = {
  user_paused:             { title: "Paused by you",               body: "You can resume Auto-Buy from the master control." },
  no_credentials:          { title: "No Coinbase credentials",     body: "Connect a Coinbase CDP API key in the integration panel below." },
  credentials_invalid:     { title: "Coinbase credentials invalid", body: "Coinbase rejected the API key. Rotate the key and re-connect." },
  credentials_corrupted:   { title: "Credentials corrupted",       body: "The encrypted key could not be decrypted. Reconnect to repair." },
  address_not_whitelisted: { title: "Withdrawal address not whitelisted", body: "Add the displayed address to Coinbase's allowlist and confirm via the integration panel below. Withdrawals wait until you do. Turn Auto-Buy back on when you want to buy again." },
  consecutive_failures:    { title: "Auto-paused after 3 failures", body: "Review the purchase history for error messages, then re-enable." },
  // Ruling C1 (P6 capture review): a switch of exchange pauses Auto-Buy.
  // The node has another Lightning wallet than the one the address came from.
  wallet_changed:          { title: "Paused: withdrawal address not in your node's wallet", body: "Your node's wallet is new, or was restored from its recovery words, and doesn't have the withdrawal address any more. Set up the address now shown below, then turn Auto-Buy back on." },
  provider_changed:        { title: "Paused: exchange switched",   body: "Auto-Buy pauses when you switch exchanges. Check the new exchange's setup below, then turn Auto-Buy back on." },
};

// The pauses whose cause is the exchange's own setup, worded for Kraken
// (P6, D-P6-6). The other reasons read the same on either exchange.
const KRAKEN_PAUSED_MESSAGES: Record<string, { title: string; body: string }> = {
  no_credentials:          { title: "No Kraken key", body: "Connect a Kraken API key in the Kraken panel below." },
  credentials_invalid:     { title: "Kraken key refused", body: "Kraken rejected the API key. Create a new key with the five permissions and connect it. This also happens if another app uses the same key." },
  address_not_whitelisted: { title: "Withdrawal address not set up in Kraken", body: "Save your node's address as a Bitcoin withdrawal address in Kraken and confirm it, then press Verify below. Withdrawals wait until you do. Turn Auto-Buy back on when you want to buy again." },
  // Ethan, 2026-12-09: the sweep found no BTC withdrawal method and paused.
  kraken_no_withdraw_methods: { title: "Kraken can't withdraw bitcoin right now", body: "Nothing was sent; your bitcoin is still on Kraken. In Kraken, open Withdraw → Bitcoin and finish what it asks, then press Verify below and turn Auto-Buy back on." },
};
