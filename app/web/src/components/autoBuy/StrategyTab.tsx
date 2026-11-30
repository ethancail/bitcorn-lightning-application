// app/web/src/components/autoBuy/StrategyTab.tsx
import { useEffect, useRef, useState } from "react";
import { api, type AutoBuyMissed, type AutoBuyStatus, type AutoBuyZoneMultipliers, type CurrencyPreference, type ValuationCurrent, type ValuationZone } from "../../api/client";
import HistoryTable from "./HistoryTable";
import CoinbaseCard from "./CoinbaseCard";
import KrakenCard from "./KrakenCard";
import ProviderChoice from "./ProviderChoice";
import { canEnableAutoBuy } from "../../autoBuy/enableGate";
import ActionConfirmModal, { useActionConfirm } from "../actionConfirm/ActionConfirmModal";
import { summarizeCatchUp, fmtUsd } from "../actionConfirm/confirmAction";
import { classifyConfirmError, withConfirmView } from "../actionConfirm/confirmErrors";
import { exchangeName, holdLabel, type ExchangeName } from "../../autoBuy/exchangeCopy";

interface Props {
  status: AutoBuyStatus | null;
  valuation: ValuationCurrent | null;
  onRefresh: () => Promise<unknown>;
  /**
   * The page's valuation fetch error, forwarded so the Missed-buys block can
   * check that B-degraded's "see the notice above" has a referent ON THIS TAB.
   * The banner itself is the page's; this prop is only the fact of it.
   */
  valuationError?: { code?: string } | null;
}

// One-line explanation per currency-preference option (spec §6 / §12.3).
const CURRENCY_PREF_HELP: Record<CurrencyPreference, string> = {
  usd_only: "Spends only your USD balance; ignores USDC even if it would cover the buy.",
  usdc_only: "Spends only your USDC balance; ignores USD even if it would cover the buy.",
  usd_preferred: "Spends whichever balance covers the buy, trying USD first.",
  usdc_preferred: "Spends whichever balance covers the buy, trying USDC first.",
};

const ZONE_ORDER: Array<{ key: keyof AutoBuyZoneMultipliers; label: string }> = [
  { key: "extreme_buy",  label: "Extreme Buy"  },
  { key: "undervalued",  label: "Undervalued"  },
  { key: "fair_value",   label: "Fair Value"   },
  { key: "elevated",     label: "Elevated"     },
  { key: "overvalued",   label: "Overvalued"   },
  { key: "extreme_sell", label: "Extreme Sell" },
];

/**
 * Zone token → the label the page already shows.
 *
 * ⚠ ZONE_ORDER is one of TWO component-local zone-label maps in this app; the
 * other is `ZONE_BANDS` / `zoneLabel()` in ValuationTab.tsx, whose own comment
 * says "Kept in sync manually". This function is a lookup over the map that is
 * already in this file — deliberately NOT a third copy. Lifting one of the two
 * to a shared home is a real cleanup and a different arc's: they are keyed by
 * different types (`keyof AutoBuyZoneMultipliers` here, `ValuationZone` there)
 * and ValuationTab's carries thresholds and colours mirroring the Worker, so
 * merging means deciding where THOSE live.
 */
function zoneLabelFor(zone: string): string {
  return ZONE_ORDER.find((z) => z.key === zone)?.label ?? zone;
}

/**
 * A missed slot's date. Date only, no time (DATE-FMT).
 *
 * Same call as HistoryTable's own slot dates, so a missed interval reads
 * identically in the block and in the history row that records it. That helper
 * is component-local there; this is the same one-liner rather than an import,
 * and lifting both is the same class of question as the zone maps above.
 */
function fmtSlotDate(sec: number): string {
  return new Date(sec * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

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
 * What the member is told when the catch-up refuses.
 *
 * ⚠ EVERY BRANCH RETURNS COPY ETHAN ACCEPTED. Refusals with no accepted string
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
    staleness?: { threshold_hours: number; age_hours: number };
    actual?: { intervals: number; usd: number };
    funds?: {
      needed_usd: number;
      considered: Array<"USD" | "USDC">;
      usd_balance: number | null;
      usdc_balance: number | null;
    };
  } | null,
  ctx: { pausedReason: string | null; zone: string | null; exchange: ExchangeName },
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

  // R-stale — this node's threshold, not a hardcoded 48. The field's ABSENCE
  // is what routes `invalid_updated_at` (same code, no age) to the frame.
  if (code === "valuation_stale" && body?.staleness) {
    return `Not placed: the valuation is more than ${body.staleness.threshold_hours} hours old. ${tail}`;
  }

  // R-zero — the zone LABEL, never the wire token.
  if (code === "zero_multiplier") {
    const token = body?.reason?.startsWith("zone=") ? body.reason.slice(5) : ctx.zone ?? "";
    return `Not placed: the current zone (${zoneLabelFor(token)}) has a 0× multiplier, so there is nothing to buy. ${tail}`;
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
  // order. The route raises no failed_buy row and claims nothing, and the next
  // run finds the order under the same id or places it, so it is never bought twice.
  if (code === "order_outcome_unknown") {
    const u = outcomeUnknownCopy(ctx.exchange);
    return `${u.title} ${u.detail}`;
  }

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
  missed, missedError, pausedReason, frequency, exchange, holdSeconds, onRefresh,
}: {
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
  const [toast, setToast] = useState<{ kind: "success" | "error"; message: string } | null>(null);

  const n = missed?.intervals ?? 0;
  const dates = missed ? `${fmtSlotDate(missed.oldest_slot)} and ${fmtSlotDate(missed.newest_slot)}` : "";
  const lead = `${n} ${frequency} ${plural(n, "buy", "buys")} ${plural(n, "was", "were")} missed between ${dates}`;

  // DEGRADED: count and dates are known, no amount is. Claim nothing else —
  // the row carries no cause, so the block asserts none and points at the
  // page's valuation notice, which renders on this tab.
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
          <div className="alert" style={{ background: toast.kind === "success" ? "var(--green)" : "var(--red)", color: "var(--bg)", marginBottom: 16 }}>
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
              {lead}. Buying them now would place one order of about {fmtUsd(missed!.estimated_usd!)} ({n} × {fmtUsd(missed!.base_unit_usd)} × {missed!.multiplier}× {zoneLabelFor(missed!.zone ?? "")}) at today's price. The final amount is set when you confirm.
            </p>

            {remainder && fits && (
              <p style={{ marginTop: 10, marginBottom: 0 }}>
                {fits.intervals} of {n} missed buys {plural(fits.intervals, "fits", "fit")} within this {remainder.binding_window === "7d" ? "7-day" : "30-day"} limit: about {fmtUsd(fits.estimated_usd)}. {remainder.intervals} missed {plural(remainder.intervals, "buy", "buys")} (about {fmtUsd(remainder.estimated_usd)}) {plural(remainder.intervals, "remains", "remain")} and can be bought once the limit frees up.
              </p>
            )}

            <div style={{ marginTop: 14 }}>
              <button
                className="btn btn-primary"
                onClick={() => {
                  if (!fits) return;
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
              kind: "error",
              // A confirmation-gate failure with no route-level code is the
              // gate's own refusal — render its classified detail rather than
              // a frame carrying a code the member cannot act on.
              message: cls && cls.kind === "mismatch" && !body?.error
                ? cls.detail
                : catchUpRefusalMessage(body, { pausedReason, zone: missed?.zone ?? null, exchange }),
            });
            // F1: the modal sits over the toast, so it must say the same
            // thing, not "The action failed" over the bare code. "Try again"
            // stays: a retry reuses the same cl_ord_id, so it cannot buy twice.
            if (body?.error === "order_outcome_unknown" && err && typeof err === "object") {
              throw withConfirmView(err, { kind: "other", ...outcomeUnknownCopy(exchange), retryable: true, isBug: false });
            }
            throw err;
          }
        }}
      />
    </div>
  );
}

export default function StrategyTab({ status, valuation, onRefresh, valuationError }: Props) {
  if (!status?.config) {
    return (
      <div className="panel"><div className="panel-body">
        <em className="text-dim">Config unavailable. Backend may not be initialized.</em>
      </div></div>
    );
  }
  const cfg = status.config;

  // Next-buy banner
  const currentMultiplier = valuation ? cfg.zone_multipliers[valuation.zone as ValuationZone] ?? 0 : 0;
  const nextBuyUsd = Math.round(cfg.base_unit_usd * currentMultiplier * 100) / 100;

  return (
    <div>
      <MasterControl status={status} onRefresh={onRefresh} />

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
          onRefresh={onRefresh}
        />
      )}

      {/* Summary banner */}
      <div className="panel" style={{ marginBottom: 16, background: "var(--panel)", borderLeft: `4px solid ${nextBuyUsd > 0 ? "var(--green)" : "var(--text-dim)"}` }}>
        <div className="panel-body">
          <div style={{ fontSize: "0.875rem", color: "var(--text-dim)", marginBottom: 4 }}>At current Z-score</div>
          <div style={{ fontSize: "1.25rem" }}>
            {valuation ? (
              // The LABEL, not the wire token: a member should not read
              // `fair_value` in prose one panel above a block that says
              // "Fair Value". Same helper, no third map.
              <>If base = <strong>${cfg.base_unit_usd.toFixed(2)}</strong> the next buy is <strong>${nextBuyUsd.toFixed(2)}</strong> (zone: {zoneLabelFor(valuation.zone)}, {currentMultiplier}×)</>
            ) : (
              <em className="text-dim">Valuation not loaded — next-buy calculation unavailable.</em>
            )}
          </div>
        </div>
      </div>

      {/* Multipliers editor */}
      <MultipliersEditor config={cfg} onSaved={onRefresh} />

      <HistoryTable sweepDayOfWeek={cfg.sweep_day_of_week} />
      {/* kraken-autobuy P4e: the exchange choice, then that exchange's card. */}
      <ProviderChoice status={status} onRefresh={onRefresh} />
      {cfg.provider === "kraken"
        ? <KrakenCard status={status} onRefresh={onRefresh} />
        : <CoinbaseCard status={status} onRefresh={onRefresh} />}
    </div>
  );
}

function MultipliersEditor({ config, onSaved }: { config: NonNullable<AutoBuyStatus["config"]>; onSaved: () => Promise<unknown> }) {
  const [baseUnit, setBaseUnit] = useState(String(config.base_unit_usd));
  const [frequency, setFrequency] = useState(config.frequency);
  const [mult, setMult] = useState<AutoBuyZoneMultipliers>(config.zone_multipliers);
  const [currencyPref, setCurrencyPref] = useState<CurrencyPreference>(config.currency_preference);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<{ kind: "success" | "error"; message: string } | null>(null);

  // Only sync from server when the user has NO unsaved edits. A background
  // 30s poll tick can re-render with a fresh `config` object reference; without
  // this guard, it would clobber in-progress edits. Detect "clean" state by
  // comparing current local form state to the last-applied server config.
  const lastAppliedRef = useRef<typeof config | null>(null);
  useEffect(() => {
    const applied = lastAppliedRef.current;
    const localMatchesApplied = applied
      ? String(applied.base_unit_usd) === baseUnit
        && applied.frequency === frequency
        && JSON.stringify(applied.zone_multipliers) === JSON.stringify(mult)
        && applied.currency_preference === currencyPref
      : true; // first mount: no local edits yet

    if (localMatchesApplied) {
      setBaseUnit(String(config.base_unit_usd));
      setFrequency(config.frequency);
      setMult(config.zone_multipliers);
      setCurrencyPref(config.currency_preference);
      lastAppliedRef.current = config;
    }
    // else: preserve the user's unsaved edits, ignore this server update
  }, [config, baseUnit, frequency, mult, currencyPref]);

  const handleSave = async () => {
    setSaving(true); setToast(null);
    try {
      const base = Number(baseUnit);
      if (!Number.isFinite(base) || base <= 0) { setToast({ kind: "error", message: "Base unit must be a positive number." }); setSaving(false); return; }
      for (const { key, label } of ZONE_ORDER) {
        const v = mult[key];
        if (!Number.isFinite(v) || v < 0) { setToast({ kind: "error", message: `${label} multiplier must be ≥ 0.` }); setSaving(false); return; }
      }
      await api.patchAutoBuyConfig({
        base_unit_usd: base,
        frequency,
        zone_multipliers: mult,
        currency_preference: currencyPref,
      });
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
          <div className="alert" style={{ background: toast.kind === "success" ? "var(--green)" : "var(--red)", color: "var(--bg)", marginBottom: 16 }}>
            <div className="alert-body">{toast.message}</div>
          </div>
        )}

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16, marginBottom: 16 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span className="text-dim" style={{ fontSize: "0.75rem" }}>Base unit (USD)</span>
            <input type="number" step="1" min="1" value={baseUnit} onChange={(e) => setBaseUnit(e.target.value)} />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span className="text-dim" style={{ fontSize: "0.75rem" }}>Frequency</span>
            <select value={frequency} onChange={(e) => setFrequency(e.target.value as typeof frequency)}>
              <option value="daily">Daily</option>
              <option value="weekly">Weekly</option>
              <option value="biweekly">Biweekly</option>
              <option value="monthly">Monthly</option>
            </select>
          </label>
        </div>

        <div style={{ marginBottom: 16 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span className="text-dim" style={{ fontSize: "0.75rem" }}>Currency Preference</span>
            <select
              value={currencyPref}
              onChange={(e) => setCurrencyPref(e.target.value as CurrencyPreference)}
              title={CURRENCY_PREF_HELP[currencyPref]}
            >
              <option value="usd_only">USD only</option>
              <option value="usdc_only">USDC only</option>
              <option value="usd_preferred">Both, USD first</option>
              <option value="usdc_preferred">Both, USDC first</option>
            </select>
          </label>
          <div className="text-dim" style={{ fontSize: "0.75rem", marginTop: 4 }}>
            {CURRENCY_PREF_HELP[currencyPref]}
          </div>
        </div>

        <div style={{ fontSize: "0.75rem", color: "var(--text-dim)", marginBottom: 8, textTransform: "uppercase", letterSpacing: "0.05em" }}>Zone Buy Multipliers</div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 12, marginBottom: 16 }}>
          {ZONE_ORDER.map(({ key, label }) => (
            <label key={key} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span className="text-dim" style={{ fontSize: "0.75rem" }}>{label}</span>
              <input
                type="number"
                step="0.25"
                min="0"
                value={mult[key]}
                onChange={(e) => setMult({ ...mult, [key]: Number(e.target.value) })}
              />
            </label>
          ))}
        </div>

        <button onClick={handleSave} disabled={saving}>{saving ? "Saving…" : "Save Strategy"}</button>
      </div>
    </div>
  );
}

function MasterControl({ status, onRefresh }: { status: AutoBuyStatus; onRefresh: () => Promise<unknown> }) {
  const cfg = status.config;
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<{ kind: "success" | "error"; message: string } | null>(null);

  if (!cfg) return null;
  const enabled = cfg.enabled;
  const pausedReason = cfg.paused_reason;
  const canEnable = canEnableAutoBuy(status); // the active provider's credentials (kraken-autobuy P4e)

  const doEnable = async () => {
    setBusy(true); setToast(null);
    try { await api.enableAutoBuy(); setToast({ kind: "success", message: "Auto-Buy enabled." }); await onRefresh(); }
    catch (err) { setToast({ kind: "error", message: err instanceof Error ? err.message : "Enable failed." }); }
    finally { setBusy(false); }
  };
  const doPause = async () => {
    setBusy(true); setToast(null);
    try { await api.pauseAutoBuy(); setToast({ kind: "success", message: "Auto-Buy paused." }); await onRefresh(); }
    catch (err) { setToast({ kind: "error", message: err instanceof Error ? err.message : "Pause failed." }); }
    finally { setBusy(false); }
  };
  const doExecuteNow = async () => {
    if (!confirm("Run a buy tick now? This respects all caps and will only place a buy if the schedule is due.")) return;
    setBusy(true); setToast(null);
    try { await api.executeAutoBuyNow(); setToast({ kind: "success", message: "Tick executed. Check history." }); await onRefresh(); }
    catch (err) { setToast({ kind: "error", message: err instanceof Error ? err.message : "Execute failed." }); }
    finally { setBusy(false); }
  };

  return (
    <>
      {pausedReason && <PausedBanner reason={pausedReason} exchange={exchangeName(cfg.provider)} />}

      <div className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-body" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
          <div>
            <div style={{ fontSize: "1rem", fontWeight: 600, marginBottom: 2 }}>
              {enabled ? <span style={{ color: "var(--green)" }}>● Enabled</span> : <span className="text-dim">○ Paused</span>}
            </div>
            <div className="text-dim" style={{ fontSize: "0.75rem" }}>
              {enabled
                ? cfg.next_run_at
                  ? `Next scheduled tick: ${new Date(cfg.next_run_at * 1000).toLocaleString()}`
                  : "No scheduled tick yet"
                : pausedReason ? pausedLine(pausedReason, exchangeName(cfg.provider)) : "Master switch is off"}
            </div>
            {cfg.consecutive_failures > 0 && (
              <div className="warn-mark" style={{ fontSize: "0.75rem", color: "var(--text)", marginTop: 2 }}>
                {cfg.consecutive_failures} consecutive failure{cfg.consecutive_failures === 1 ? "" : "s"} (auto-pause at 3)
              </div>
            )}
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            {enabled ? (
              <>
                <button onClick={doExecuteNow} disabled={busy}>{busy ? "…" : "Execute Now"}</button>
                <button onClick={doPause} disabled={busy}>{busy ? "…" : "Pause"}</button>
              </>
            ) : (
              <button onClick={doEnable} disabled={busy || !canEnable} title={!canEnable ? "Connect + whitelist credentials first" : ""}>
                {busy ? "…" : "Enable"}
              </button>
            )}
          </div>
        </div>
        {toast && (
          <div className="alert" style={{ background: toast.kind === "success" ? "var(--green)" : "var(--red)", color: "var(--bg)", margin: "0 16px 16px" }}>
            <div className="alert-body">{toast.message}</div>
          </div>
        )}
      </div>
    </>
  );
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
      <span className="alert-icon">⚠</span>
      <div className="alert-body">
        <div className="alert-type">{title}</div>
        <div className="alert-msg">{body}</div>
      </div>
    </div>
  );
}

const PAUSED_MESSAGES: Record<string, { title: string; body: string }> = {
  user_paused:             { title: "Paused by operator",          body: "You can resume Auto-Buy from the master control." },
  no_credentials:          { title: "No Coinbase credentials",     body: "Connect a Coinbase Cloud Key in the integration panel below." },
  credentials_invalid:     { title: "Coinbase credentials invalid", body: "Coinbase rejected the API key. Rotate the key and re-connect." },
  credentials_corrupted:   { title: "Credentials corrupted",       body: "The encrypted key could not be decrypted. Reconnect to repair." },
  address_not_whitelisted: { title: "Withdrawal address not whitelisted", body: "Add the displayed address to Coinbase's allowlist and confirm via the integration panel below." },
  consecutive_failures:    { title: "Auto-paused after 3 failures", body: "Review the purchase history for error messages, then re-enable." },
  // Ruling C1 (P6 capture review): a switch of exchange pauses Auto-Buy.
  provider_changed:        { title: "Paused: exchange switched",   body: "Auto-Buy pauses when you switch exchanges. Check the new exchange's setup below, then turn Auto-Buy back on." },
};

// The three pauses whose cause is the exchange's own setup, worded for Kraken
// (P6, D-P6-6). The other reasons read the same on either exchange.
const KRAKEN_PAUSED_MESSAGES: Record<string, { title: string; body: string }> = {
  no_credentials:          { title: "No Kraken key", body: "Connect a Kraken API key in the Kraken panel below." },
  credentials_invalid:     { title: "Kraken key refused", body: "Kraken rejected the API key. Create a new key with the five permissions and connect it. This also happens if another app uses the same key." },
  address_not_whitelisted: { title: "Withdrawal address not set up in Kraken", body: "Save your node's address as a Bitcoin withdrawal address in Kraken and confirm it, then press Verify below." },
};
