// app/web/src/components/autoBuy/HistoryTable.tsx
import { useCallback, useEffect, useState } from "react";
import { api, type AutoBuyRun } from "../../api/client";
import { exchangeName, runHoldLabel } from "../../autoBuy/exchangeCopy";
import { fmtMultiplier, pctOfFairValue, runReasonText } from "../../autoBuy/modelView";
import { fmtUsd } from "../actionConfirm/confirmAction";

// The table's column count, for the colSpan of its one-cell rows.
const COLUMNS = 11;

/** A decision column's USD: empty, not "—", on a row with no decision (R24). */
function decisionUsd(n: number | null | undefined): string {
  return n != null ? fmtUsd(n) : "";
}

const PAGE_SIZE = 25;

const DOW_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// First UTC calendar day with getUTCDay() === sweepDow on/after `fromSec`.
// The sweep step (stepRunSweep) is gated to that UTC day-of-week, so this is
// the earliest day the withdrawal can be placed. Same-day sweep is possible
// when the hold elapses on the sweep day itself — hence the "~" estimate in
// the rendered text.
function nextSweepDateUtc(fromSec: number, sweepDow: number): Date {
  const d = new Date(fromSec * 1000);
  const candidate = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  while (candidate.getUTCDay() !== sweepDow) candidate.setUTCDate(candidate.getUTCDate() + 1);
  return candidate;
}

function fmtUtcDay(d: Date): string {
  return `${DOW_LABELS[d.getUTCDay()]} ${d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}`;
}

function fmtLocalDate(sec: number): string {
  return new Date(sec * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

interface Props {
  // autobuy_config.sweep_day_of_week (0=Sunday, UTC) — passed from StrategyTab's
  // status payload. Optional: when absent, the delivery line omits the sweep date.
  sweepDayOfWeek?: number;
  /**
   * kraken-unknown-outcome F-G: is the withdrawal address approved right now
   * (autobuy_config.withdraw_address_whitelisted_at set)? The sweep runs only
   * when it is, so while it is not (a withdrawals pause, a provider switch) no
   * "→ node" date is promised. Absent reads as approved, the old behaviour.
   */
  withdrawalsOpen?: boolean;
}

export default function HistoryTable({ sweepDayOfWeek, withdrawalsOpen = true }: Props) {
  const [rows, setRows] = useState<AutoBuyRun[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState<string>("");

  const load = useCallback(() => {
    setLoading(true);
    api.getAutoBuyHistory({ limit: PAGE_SIZE, offset, status: statusFilter || undefined })
      .then((r) => { setRows(r.rows); setTotal(r.total); })
      .catch(() => { setRows([]); setTotal(0); })
      .finally(() => setLoading(false));
  }, [offset, statusFilter]);

  useEffect(() => { load(); }, [load]);

  // Expected-delivery context for in-flight post-buy states. Answers "when
  // does the BTC actually reach my node?" without the admin needing to know
  // the hold + weekly-sweep mechanics. Returns null for all other statuses.
  const deliveryLine = (r: AutoBuyRun): { text: string; full: string } | null => {
    if (r.status === "awaiting_withdraw_hold") {
      // The hold end comes from the API per run (it depends on the provider).
      if (r.hold_ends_at == null) return null;
      const holdEnd = r.hold_ends_at;
      const holdStr = fmtLocalDate(holdEnd);
      // "Kraken 7-day hold" / "Coinbase 72-hour hold": the run's own exchange,
      // and the length from the API's hold end (P6, D-P6-2).
      const len = runHoldLabel(r);
      const holdName = `${exchangeName(r.provider)} ${len ? `${len} ` : ""}hold`;
      if (!withdrawalsOpen) {
        return {
          text: `hold ends ${holdStr} · then waits: withdrawals paused`,
          full: `${holdName} ends ${new Date(holdEnd * 1000).toLocaleString()}. Withdrawals are paused, so this BTC goes to your node once they resume.`,
        };
      }
      if (sweepDayOfWeek == null) {
        return {
          text: `hold ends ${holdStr}`,
          full: `${holdName} ends ${new Date(holdEnd * 1000).toLocaleString()}.`,
        };
      }
      const sweep = nextSweepDateUtc(holdEnd, sweepDayOfWeek);
      return {
        text: `hold ends ${holdStr} · → node ~${fmtUtcDay(sweep)} (UTC)`,
        full: `${holdName} ends ${new Date(holdEnd * 1000).toLocaleString()}; BTC sweeps to your node on the next configured sweep day (${DOW_LABELS[sweepDayOfWeek]}, UTC) — est. ${fmtUtcDay(sweep)}.`,
      };
    }
    if (r.status === "sweep_assigned") {
      if (!withdrawalsOpen) {
        return {
          text: "waiting: withdrawals paused",
          full: "Hold elapsed. Withdrawals are paused, so this BTC goes to your node once they resume.",
        };
      }
      if (sweepDayOfWeek == null) return null;
      const sweep = nextSweepDateUtc(Math.floor(Date.now() / 1000), sweepDayOfWeek);
      return {
        text: `→ node ~${fmtUtcDay(sweep)} (UTC)`,
        full: `Hold elapsed; BTC sweeps to your node on the next configured sweep day (${DOW_LABELS[sweepDayOfWeek]}, UTC) — est. ${fmtUtcDay(sweep)}.`,
      };
    }
    return null;
  };

  return (
    <div className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-header" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span>Upcoming & Recent Purchases</span>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <select
            aria-label="Filter by status"
            value={statusFilter}
            onChange={(e) => { setOffset(0); setStatusFilter(e.target.value); }}
            className="autobuy-filter"
          >
            <option value="">All statuses</option>
            <option value="scheduled">Scheduled</option>
            {/* kraken-unknown-outcome: a buy whose outcome is unknown, being looked up. */}
            <option value="buy_outcome_unknown">Checking</option>
            <option value="buy_not_known">Not known</option>
            <option value="buy_placed">Buy placed</option>
            <option value="buy_filled">Filled</option>
            <option value="awaiting_withdraw_hold">Awaiting hold</option>
            <option value="sweep_assigned">Sweep assigned</option>
            <option value="withdraw_placed">Withdraw placed</option>
            <option value="withdraw_confirmed">Withdrawn</option>
            {/* No longer written (powerlaw-dca); kept so older rows stay findable. */}
            <option value="skipped_stale_data">Skipped (stale)</option>
            {/* powerlaw-dca R2: the entitlement gate refused a due buy. R25: DRAFT label. */}
            <option value="skipped_not_entitled">Skipped (membership inactive)</option>
            <option value="skipped_zero_multiplier">Skipped (zero)</option>
            <option value="skipped_cap_hit">Skipped (cap)</option>
            <option value="skipped_insufficient_funds">Skipped (funds)</option>
            <option value="skipped_below_minimum">Skipped (minimum)</option>
            {/* An interval that elapsed with no tick at all — distinct from the
                four above, each of which means a tick ran and declined. The
                value is sent verbatim as ?status= and matched by exact equality
                server-side. See app/api/src/autoBuy/scheduler.ts. */}
            <option value="skipped_missed_interval">Missed (no tick)</option>
            <option value="failed_buy">Failed (buy)</option>
            <option value="failed_withdraw">Failed (withdraw)</option>
          </select>
          <button className="btn btn-outline btn-sm" onClick={load} disabled={loading}>
            {loading ? "…" : "Refresh"}
          </button>
        </div>
      </div>
      <div className="panel-body" style={{ padding: 0 }}>
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", fontSize: "0.8125rem", borderCollapse: "collapse" }}>
            <thead>
              <tr style={{ textAlign: "left", color: "var(--text-dim)", borderBottom: "1px solid var(--border)" }}>
                <th style={{ padding: "8px 12px" }}>When</th>
                <th style={{ padding: "8px 12px" }}>Status</th>
                {/* powerlaw-dca R24: the decision behind each run. Rows from
                    before the release have NULLs and show empty cells;
                    nothing is computed after the fact. R25: DRAFT headers. */}
                <th style={{ padding: "8px 12px", textAlign: "right" }}>Price</th>
                <th style={{ padding: "8px 12px", textAlign: "right" }}>Fair value</th>
                <th style={{ padding: "8px 12px", textAlign: "right" }}>% of fair value</th>
                <th style={{ padding: "8px 12px", textAlign: "right" }}>Tier</th>
                <th style={{ padding: "8px 12px", textAlign: "right" }}>Intended USD</th>
                <th style={{ padding: "8px 12px", textAlign: "right" }}>Filled BTC</th>
                <th style={{ padding: "8px 12px", textAlign: "right" }}>Filled USD</th>
                <th style={{ padding: "8px 12px" }}>Currency</th>
                <th style={{ padding: "8px 12px" }}>Reason</th>
              </tr>
            </thead>
            <tbody>
              {loading && rows.length === 0 ? (
                <tr><td colSpan={COLUMNS} style={{ padding: 16 }}><em className="text-dim">Loading…</em></td></tr>
              ) : rows.length === 0 ? (
                <tr><td colSpan={COLUMNS} style={{ padding: 16 }}><em className="text-dim">No runs yet.</em></td></tr>
              ) : rows.map((r) => (
                <tr key={r.id} style={{ borderBottom: "1px solid var(--border)" }}>
                  <td style={{ padding: "8px 12px", whiteSpace: "nowrap" }}>{formatTs(r.scheduled_for)}</td>
                  <td style={{ padding: "8px 12px" }}>
                    <StatusBadge status={r.status} />
                    {(() => {
                      const ctx = deliveryLine(r);
                      return ctx ? (
                        // Screenshot gate 2026-12-16 (S4, 390 px): nowrap ran this line
                        // past the screen edge; it wraps inside the Status column now.
                        <div className="text-dim" style={{ fontSize: "0.6875rem", marginTop: 2, minWidth: "14em" }} title={ctx.full}>
                          {ctx.text}
                        </div>
                      ) : null;
                    })()}
                  </td>
                  <td data-col="price" style={{ padding: "8px 12px", textAlign: "right", fontFamily: "var(--mono)" }}>{decisionUsd(r.decision_price_usd)}</td>
                  <td data-col="fair-value" style={{ padding: "8px 12px", textAlign: "right", fontFamily: "var(--mono)" }}>{decisionUsd(r.fair_value_usd)}</td>
                  <td data-col="ratio" style={{ padding: "8px 12px", textAlign: "right", fontFamily: "var(--mono)" }}>{r.ratio != null ? pctOfFairValue(r.ratio) : ""}</td>
                  <td data-col="tier" style={{ padding: "8px 12px", textAlign: "right" }}>{r.multiplier != null ? fmtMultiplier(r.multiplier) : "—"}</td>
                  <td data-col="intended-usd" style={{ padding: "8px 12px", textAlign: "right", fontFamily: "var(--mono)" }}>{r.intended_buy_usd != null ? fmtUsd(r.intended_buy_usd) : "—"}</td>
                  <td style={{ padding: "8px 12px", textAlign: "right", fontFamily: "var(--mono)" }}>{r.filled_btc != null ? r.filled_btc.toFixed(8) : "—"}</td>
                  <td data-col="filled-usd" style={{ padding: "8px 12px", textAlign: "right", fontFamily: "var(--mono)" }}>{r.filled_usd != null ? fmtUsd(r.filled_usd) : "—"}</td>
                  <td style={{ padding: "8px 12px" }}>{r.currency_used || (r.currencies_checked ? r.currencies_checked : "—")}</td>
                  {/* Capture review item 2: words for the codes it knows, the raw
                      code in the tooltip; anything else as stored. */}
                  {(() => {
                    const reason = r.error_code ? runReasonText(r.error_code) : { text: r.error_message ?? "", raw: null };
                    return (
                      <td data-col="reason" title={reason.raw ?? undefined} style={{ padding: "8px 12px", fontSize: "0.75rem", color: "var(--text-dim)" }}>
                        {reason.text}
                      </td>
                    );
                  })()}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <div style={{ padding: "8px 12px", fontSize: "0.75rem", color: "var(--text-dim)", display: "flex", justifyContent: "space-between", alignItems: "center", borderTop: "1px solid var(--border)" }}>
        <span>
          {total > 0 ? `${offset + 1}–${Math.min(offset + rows.length, total)} of ${total}` : "—"}
        </span>
        <div style={{ display: "flex", gap: 6 }}>
          <button onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))} disabled={offset === 0} className="btn btn-outline btn-sm">‹ Prev</button>
          <button onClick={() => setOffset(offset + PAGE_SIZE)} disabled={offset + PAGE_SIZE >= total} className="btn btn-outline btn-sm">Next ›</button>
        </div>
      </div>
    </div>
  );
}

function formatTs(sec: number | null | undefined): string {
  if (!sec) return "—";
  return new Date(sec * 1000).toLocaleString(undefined, {
    year: "numeric", month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit",
  });
}

function StatusBadge({ status }: { status: string }) {
  const STYLES: Record<string, { label: string; cls: string }> = {
    scheduled:               { label: "NEXT",              cls: "badge-blue" },
    buy_outcome_unknown:     { label: "CHECKING",          cls: "badge-amber" },
    buy_not_known:           { label: "NOT KNOWN",         cls: "badge-amber" },
    buy_placed:              { label: "PLACED",            cls: "badge-blue" },
    buy_filled:              { label: "FILLED",            cls: "badge-green" },
    awaiting_withdraw_hold:  { label: "AWAITING-WITHDRAW", cls: "badge-amber" },
    sweep_assigned:          { label: "SWEEP",             cls: "badge-amber" },
    withdraw_placed:         { label: "WITHDRAWING",       cls: "badge-amber" },
    withdraw_confirmed:      { label: "WITHDRAWN",         cls: "badge-green" },
    skipped_stale_data:      { label: "SKIPPED",           cls: "badge-muted" },
    // powerlaw-dca R2. R25: DRAFT label.
    skipped_not_entitled:    { label: "MEMBERSHIP INACTIVE", cls: "badge-muted" },
    skipped_zero_multiplier: { label: "SKIPPED",           cls: "badge-muted" },
    skipped_cap_hit:         { label: "CAP HIT",           cls: "badge-muted" },
    skipped_insufficient_funds:{ label: "LOW FUNDS",       cls: "badge-muted" },
    skipped_below_minimum:   { label: "BELOW MIN",         cls: "badge-muted" },
    skipped_missed_interval: { label: "MISSED",            cls: "badge-muted" },
    failed_buy:              { label: "FAILED",            cls: "badge-red" },
    failed_withdraw:         { label: "FAILED",            cls: "badge-red" },
  };
  const s = STYLES[status] ?? { label: status, cls: "badge-muted" };
  // Kraken gate follow-up c: at 390 px "AWAITING-WITHDRAW" broke at its hyphen.
  // A badge is one label, so it stays on one line; the table already scrolls
  // sideways at that width, inside its own overflow box.
  return <span className={`badge ${s.cls}`} style={{ whiteSpace: "nowrap" }}>{s.label}</span>;
}
