import { useCallback, useEffect, useState } from "react";
import { format } from "date-fns";
import { api, type AutoBuyAlert } from "../../api/client";
import { filterHistory, summarizeAlert, type HistoryFilters } from "../../autoBuy/alertView";

// §4c — Alert history surface, rendered as the third Auto-Buy tab. Lists all
// alerts from the past 30 days (GET /api/autobuy/alerts/history) across every
// status, with client-side status/severity/type filters (the volume is a
// handful/month — no server-side filtering needed, spec §4c). Active rows are
// highlighted, resolved dimmed, dismissed struck/greyed (spec §3).

const TYPE_LABELS: Record<string, string> = {
  AUTOBUY_INSUFFICIENT_FUNDS: "Insufficient funds",
  AUTOBUY_AUTH_FAILURE: "Auth failure",
  AUTOBUY_RATE_LIMITED: "Rate limited",
  AUTOBUY_ORDER_FAILED: "Order failed",
  AUTOBUY_SWEEP_FAILED: "Withdrawal failed",
  // powerlaw-dca (R25: draft labels for Ethan's review).
  AUTOBUY_NOT_ENTITLED: "Membership inactive",
  AUTOBUY_PRICE_UNAVAILABLE: "Price unavailable",
  AUTOBUY_CAP_HIT: "Cap hit",
  // powerlaw-dca R32 follow-up (R25: draft label).
  AUTOBUY_PARTIAL_BUY: "Partial buy",
  AUTOBUY_WITHDRAWALS_UNAVAILABLE: "Withdrawals unavailable",
  // Draft labels for Ethan's review.
  AUTOBUY_BUY_BELOW_MINIMUM: "Buy below minimum",
  AUTOBUY_WITHDRAWAL_AWAITING_APPROVAL: "Withdrawal needs approval",
  AUTOBUY_LOW_FUNDS: "Low funds",
  AUTOBUY_BUY_NOT_KNOWN: "Buy not known",
  AUTOBUY_OLD_ACCOUNT_BTC: "In old account",
  AUTOBUY_NO_BTC_ACCOUNT: "No bitcoin account",
  AUTOBUY_NOT_ENOUGH_BTC: "Not enough bitcoin",
  AUTOBUY_MEMBERSHIP_UNCONFIRMED: "Membership not confirmed",
  AUTOBUY_WALLET_CHANGED: "Withdrawal address not in the wallet",
  AUTOBUY_WITHDRAWAL_UNCHECKED: "Withdrawal not checked",
  AUTOBUY_WITHDRAWAL_ON_HOLD: "Withdrawal on hold",
};

function fmtTs(epochSec: number | null | undefined): string {
  if (!epochSec || !Number.isFinite(epochSec)) return "—";
  return format(new Date(epochSec * 1000), "MMM d, HH:mm");
}

export default function AlertsTab() {
  const [all, setAll] = useState<AutoBuyAlert[]>([]);
  const [loading, setLoading] = useState(true);
  const [filters, setFilters] = useState<HistoryFilters>({ status: "all", severity: "all", type: "all" });

  const load = useCallback(() => {
    setLoading(true);
    api.getAutoBuyAlertHistory()
      .then(setAll)
      .catch(() => setAll([]))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => { load(); }, [load]);

  const rows = filterHistory(all, filters);

  // Distinct visual treatment per status (spec §3).
  const rowStyle = (status: string): React.CSSProperties => {
    if (status === "resolved") return { opacity: 0.55 };
    if (status === "dismissed") return { opacity: 0.55, textDecoration: "line-through" };
    return {}; // active — full strength
  };

  const statusBadge = (a: AutoBuyAlert) => {
    const cls = a.status === "active"
      ? (a.severity === "critical" ? "badge-red" : "badge-amber")
      : a.status === "resolved" ? "badge-green" : "badge-muted";
    return <span className={`badge ${cls}`} style={{ fontSize: "0.875rem" }}>{a.status}</span>;
  };

  return (
    <div className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-header" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <span className="panel-title">Alert History <span className="text-dim" style={{ fontWeight: 400 }}>· last 30 days</span></span>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <select
            aria-label="Filter by status"
            value={filters.status}
            onChange={(e) => setFilters((f) => ({ ...f, status: e.target.value as HistoryFilters["status"] }))}
            className="autobuy-filter"
          >
            <option value="all">All states</option>
            <option value="active">Active</option>
            <option value="resolved">Resolved</option>
            <option value="dismissed">Dismissed</option>
          </select>
          <select
            aria-label="Filter by severity"
            value={filters.severity}
            onChange={(e) => setFilters((f) => ({ ...f, severity: e.target.value as HistoryFilters["severity"] }))}
            className="autobuy-filter"
          >
            <option value="all">All severities</option>
            <option value="warning">Warning</option>
            <option value="critical">Critical</option>
          </select>
          <select
            aria-label="Filter by type"
            value={filters.type}
            onChange={(e) => setFilters((f) => ({ ...f, type: e.target.value }))}
            className="autobuy-filter"
          >
            <option value="all">All types</option>
            {Object.entries(TYPE_LABELS).map(([k, label]) => (
              <option key={k} value={k}>{label}</option>
            ))}
          </select>
          <button className="btn btn-outline btn-sm" onClick={load} disabled={loading}>
            {loading ? "…" : "Refresh"}
          </button>
        </div>
      </div>
      <div className="panel-body" style={{ padding: 0 }}>
        {loading ? (
          <div className="loading-shimmer" style={{ height: 120, borderRadius: 6, margin: 12 }} />
        ) : rows.length === 0 ? (
          <div style={{ padding: "24px 12px", textAlign: "center", color: "var(--text-3)", fontSize: "0.875rem" }}>
            {all.length === 0 ? "No alerts in the last 30 days." : "No alerts match the current filters."}
          </div>
        ) : (
          <div className="autobuy-table-wrap" style={{ overflowX: "auto" }}>
            <table className="autobuy-table phone-card">
              <thead>
                <tr>
                  <th>First seen</th>
                  <th>Type</th>
                  <th>Severity</th>
                  <th>State</th>
                  <th className="num">×</th>
                  <th>Detail</th>
                  <th>Resolved / dismissed</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((a) => {
                  const { message } = summarizeAlert(a);
                  const closedAt = a.status === "resolved" ? a.resolved_at : a.status === "dismissed" ? a.dismissed_at : null;
                  return (
                    <tr key={a.id} style={rowStyle(a.status)}>
                      <td className="td-primary" style={{ whiteSpace: "nowrap", fontFamily: "var(--mono)", fontSize: "0.875rem" }}>{fmtTs(a.created_at)}</td>
                      <td data-label="Type" style={{ whiteSpace: "nowrap" }}>{TYPE_LABELS[a.type] ?? a.type}</td>
                      <td data-label="Severity">
                        <span className={a.severity === "critical" ? undefined : "warn-mark"} style={{ color: a.severity === "critical" ? "var(--red)" : "var(--text)" }}>{a.severity}</span>
                      </td>
                      <td data-label="State">{statusBadge(a)}</td>
                      <td data-label="×" className="num" style={{ fontFamily: "var(--mono)" }}>{a.consecutive_count}</td>
                      <td data-label="Detail" className="td-wrap" style={{ color: "var(--text-2)", maxWidth: 360 }}>{message}</td>
                      <td data-label="Resolved / dismissed" style={{ whiteSpace: "nowrap", fontFamily: "var(--mono)", fontSize: "0.875rem", color: "var(--text-3)" }}>{fmtTs(closedAt)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
