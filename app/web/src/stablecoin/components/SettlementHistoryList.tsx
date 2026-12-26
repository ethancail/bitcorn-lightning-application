// SettlementHistoryList — paginated history + Pending overlay.
//
// Spec: bitcorn-research/specs/2026-05-20-stablecoin-settlement-rail-v1.md §8.4, §9.1
// Spec amendment: bitcorn-research/specs/2026-05-26-stablecoin-rail-frontend-ux.md §3, §4
//
// Row layout (§3):
//   [direction icon]  [counterparty]    [amount]      [block N ↗]
//                                       [Fee: X if nonzero]
//
// The [amount] is direction-dependent: a SENT row shows the gross the
// member was debited, a RECEIVED row shows the net they were credited
// (`amount - fee` — the contract makes the recipient bear the fee, see
// SettlementRouter.sol:267). The selection lives in settlementAmounts.ts;
// the expanded detail pane renders gross/fee/net at full 6-decimal
// precision so the three figures reconcile on screen.
//
// Pending rows render at the top with a "Pending" pill and update in
// place once the Settled event lands (§4: "the UI does not pop a new
// row at the top while the old Pending row remains").
//
// Counterparty name resolution at v1 — falls back to truncated address.
// Spec §3 contemplates joining against member_base_wallet + member
// identity for name resolution; the API doesn't surface that today, so
// truncated-address-only is the v1 behavior. Flag as a follow-up.
//
// Reverted-tx detection (§4 (b)) runs through wagmi's publicClient. For
// each Pending entry, every 30s we call getTransactionReceipt and check
// receipt.status === 'reverted'. Cadence chosen to keep RPC load
// reasonable while still surfacing reverts within a 30-second worst-case
// window. Captured here so future implementers understand the trade-off
// (spec amendment §10's "deltas-record-worthy cadence choice").

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePublicClient } from "wagmi";
import { stablecoinApi, type ContractStateResponse, type SettlementRow } from "../client";
import {
  getPendingEntries,
  markPendingFailed,
  reconcileAgainstSettled,
  removePendingEntry,
  PENDING_CHANGED_EVENT,
  type PendingEntry,
} from "../pendingStore";
import { forgetListed, isFrom, sentRefs, tryToLookFor, unclearTries } from "../unclearTries";
import { basescanBlockUrl, basescanTxUrl, formatUsdcExact, USDC_ADDRESS_BY_CHAIN } from "../contract";
import { viewerDetailAmounts, viewerHeadlineAmount } from "../settlementAmounts";
import { classifyRevertOnChain } from "../revertClassifier";
import { DEFAULT_CHAIN } from "../wagmi";
import ColdStartSpinner from "./ColdStartSpinner";
import EmptyState from "./EmptyState";

const REFRESH_INTERVAL_MS = 15_000;
const REVERT_POLL_INTERVAL_MS = 30_000;

type View =
  | { kind: "loading" }
  /** `error`: the latest refresh failed; `rows` are from the last one that
   *  worked, kept on screen with the Pending rows. */
  | { kind: "loaded"; rows: SettlementRow[]; error?: { detail?: string } }
  | { kind: "error"; detail?: string };

interface Props {
  memberPubkey: string;
  walletAddress: string;
  chainId: number;
  /** Router address from /contract-state — used by the revert-reason
   *  classifier (Item 35) to pre-check `paused()`. When absent (cold
   *  start or offline), classification falls back to the generic message. */
  contractState: ContractStateResponse | null;
  /** True when the page-level RailErrorBanner is already shown. Suppress
   *  the list's own error banner in that case so the user sees a single
   *  offline surface, not two (Item 31a). */
  offline?: boolean;
  /** Absent when this member cannot send: the empty state shows no Send. */
  onSendClick?: () => void;
  /** Called after each successful load with the number of rows (settled plus
   *  Pending) the member has. */
  onLoaded?: (total: number) => void;
}

export default function SettlementHistoryList({
  memberPubkey,
  walletAddress,
  chainId,
  contractState,
  offline = false,
  onSendClick,
  onLoaded,
}: Props) {
  // In a ref so an inline callback does not re-create fetchHistory (and
  // restart its poll) on every parent render.
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;
  const [view, setView] = useState<View>({ kind: "loading" });
  const [pending, setPending] = useState<PendingEntry[]>(() => getPendingEntries(memberPubkey));
  const [expandedTxHash, setExpandedTxHash] = useState<string | null>(null);
  // Pinned to the settlement chain. Unpinned, wagmi's client follows the
  // wallet's chain (and defaults to chains[0], Base Sepolia), so a mainnet
  // build with the wallet on Base Sepolia asked the wrong chain for every
  // receipt, got "not found" forever, and a reverted settle never left Pending.
  const publicClient = usePublicClient({ chainId: DEFAULT_CHAIN.id });

  const refreshPending = useCallback(() => {
    setPending(getPendingEntries(memberPubkey));
  }, [memberPubkey]);

  const fetchHistory = useCallback(async () => {
    try {
      const resp = await stablecoinApi.getSettlements({ limit: 50 });
      setView({ kind: "loaded", rows: resp.settlements });
      onLoadedRef.current?.(resp.settlements.length + getPendingEntries(memberPubkey).length);

      // Reconcile Pending vs Settled on every refresh — exit condition
      // (a) per spec amendment §4.
      const settledSet = new Set(
        resp.settlements.map((r) => r.tx_hash.toLowerCase()),
      );
      const { removed } = reconcileAgainstSettled(memberPubkey, settledSet);
      if (removed > 0) refreshPending();
      // A payment that may have gone is in the list: it did.
      forgetListed(memberPubkey, sentRefs(resp.settlements));
    } catch (err) {
      const e = err as { detail?: string; message?: string };
      const detail = e.detail ?? e.message;
      // A failed refresh keeps the rows already loaded (and the Pending rows
      // always render), so one hiccup does not hide a payment in flight.
      setView((prev) =>
        prev.kind === "loaded" ? { ...prev, error: { detail } } : { kind: "error", detail },
      );
    }
  }, [memberPubkey, refreshPending]);

  useEffect(() => {
    void fetchHistory();
    const id = setInterval(() => void fetchHistory(), REFRESH_INTERVAL_MS);
    return () => clearInterval(id);
  }, [fetchHistory]);

  // Re-read the Pending store whenever a sibling mutates it (notably the
  // settlement form adding an entry on submit). Without this, a freshly
  // submitted Pending entry sits invisibly in localStorage until a
  // confirm-reconcile sweeps it away, so the Pending row never renders
  // during the in-flight window — defeating the point of the Pending state.
  useEffect(() => {
    const onPendingChanged = () => refreshPending();
    window.addEventListener(PENDING_CHANGED_EVENT, onPendingChanged);
    return () => window.removeEventListener(PENDING_CHANGED_EVENT, onPendingChanged);
  }, [refreshPending]);

  // Reverted-tx detection — for each Pending entry, poll receipt every 30s.
  // Stop polling once the entry is removed or marked failed. When a revert
  // is detected, run the on-chain reason classifier (Item 35) so the user
  // sees the actual cause ("Settlement contract is paused" / "Allowance
  // insufficient") instead of the generic copy.
  const routerAddress = contractState?.settlement_router_address as `0x${string}` | undefined;
  const usdcAddress = USDC_ADDRESS_BY_CHAIN[chainId];
  useEffect(() => {
    if (!publicClient || pending.length === 0) return;
    let cancelled = false;
    const checkAll = async () => {
      for (const entry of pending) {
        if (entry.status === "failed") continue;
        try {
          const receipt = await publicClient.getTransactionReceipt({ hash: entry.tx_hash });
          if (cancelled) return;
          if (receipt && receipt.status === "reverted") {
            let reason = "Transaction reverted on-chain.";
            if (routerAddress && usdcAddress) {
              reason = await classifyRevertOnChain(publicClient, {
                router: routerAddress,
                usdc: usdcAddress,
                wallet: walletAddress as `0x${string}`,
                amount: BigInt(entry.amount_units_raw),
              });
              if (cancelled) return;
            }
            markPendingFailed(memberPubkey, entry.tx_hash, reason);
            refreshPending();
          }
        } catch {
          // Not yet mined OR RPC hiccup; either way we'll retry on the
          // next interval.
        }
      }
    };
    const id = setInterval(() => void checkAll(), REVERT_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [memberPubkey, pending, publicClient, refreshPending, routerAddress, usdcAddress, walletAddress]);

  const handleDismissPending = useCallback(
    (txHash: `0x${string}`) => {
      removePendingEntry(memberPubkey, txHash);
      refreshPending();
    },
    [memberPubkey, refreshPending],
  );

  const sortedPending = useMemo(
    () => [...pending].sort((a, b) => b.submitted_at - a.submitted_at),
    [pending],
  );

  if (view.kind === "loading") {
    return <ColdStartSpinner />;
  }

  if (view.kind === "error" && sortedPending.length === 0) {
    // When the page-level RailErrorBanner is already shown (offline), don't
    // surface a second "couldn't load history" banner — same root cause,
    // single user-actionable retry, less noise. The list will recover
    // automatically once the offline state clears and the next poll
    // succeeds. (Item 31a)
    if (offline) {
      return null;
    }
    return (
      <div className="sub-alert sub-alert-dim-red stablecoin-banner">
        <span className="sub-alert-icon" aria-hidden>✕</span>
        <div className="sub-alert-body">
          Couldn't load settlement history.
          {view.detail ? <span className="sub-error-detail"> ({view.detail})</span> : null}
          <div style={{ marginTop: 8 }}>
            <button className="btn btn-outline btn-sm" onClick={() => void fetchHistory()}>Retry</button>
          </div>
        </div>
      </div>
    );
  }

  const rows = view.kind === "loaded" ? view.rows : [];
  const refreshError = view.kind === "loaded" ? view.error : view.kind === "error" ? view : undefined;
  const totalRows = sortedPending.length + rows.length;
  // One that may have gone (unclearTries.ts): the empty state would pass over it.
  // Not one from another wallet: that never shows here, and the form tells of it.
  const maybeGone = tryToLookFor(unclearTries(memberPubkey).filter((t) => isFrom(t, walletAddress)), null);
  if (totalRows === 0 && !refreshError && !maybeGone) {
    // Truly empty: no confirmed settlements AND no Pending entries.
    // Rendered here (rather than the parent) so a Pending row submitted
    // while the list is otherwise empty still shows — and so the list
    // stays mounted + polling, picking up the settlement when it
    // confirms instead of being stuck on the empty state.
    return <EmptyState walletAddress={walletAddress} onSend={onSendClick} />;
  }

  return (
    <div className="stablecoin-history">
      <div className="stablecoin-history-header">
        <h3 className="stablecoin-history-title">Recent settlements</h3>
        <button className="btn btn-ghost btn-sm" onClick={() => void fetchHistory()}>
          Refresh
        </button>
      </div>
      {refreshError && !offline && (
        <div className="stablecoin-submit-hint" style={{ marginBottom: 8 }}>
          Couldn't refresh settlement history; showing what was last loaded.
          {refreshError.detail ? <span className="sub-error-detail"> ({refreshError.detail})</span> : null}
        </div>
      )}
      {maybeGone && (
        <div className="stablecoin-submit-hint" style={{ marginBottom: 8 }}>
          A try to send {formatUsdcExact(BigInt(maybeGone.units))} USDC to {truncate(maybeGone.recipient)} may
          have gone. If it did, it will show here. That can take a few minutes.
        </div>
      )}
      <ul className="stablecoin-history-list">
        {sortedPending.map((entry) => (
          <PendingRow
            key={entry.tx_hash}
            entry={entry}
            chainId={chainId}
            expanded={expandedTxHash === entry.tx_hash}
            onToggle={() =>
              setExpandedTxHash((prev) => (prev === entry.tx_hash ? null : entry.tx_hash))
            }
            onDismiss={() => handleDismissPending(entry.tx_hash)}
          />
        ))}
        {rows.map((row) => (
          <SettledRow
            key={`${row.tx_hash}-${row.log_index}`}
            row={row}
            walletAddress={walletAddress}
            chainId={chainId}
            expanded={expandedTxHash === row.tx_hash}
            onToggle={() =>
              setExpandedTxHash((prev) => (prev === row.tx_hash ? null : row.tx_hash))
            }
          />
        ))}
      </ul>
    </div>
  );
}

// ─── Pending row ────────────────────────────────────────────────────────

// How long the just-flipped pulse animation runs. Long enough to draw the
// eye for a user who's looking at the page, short enough that the row's
// resting state is the canonical visual after a few seconds. (Item 37)
const FLIP_PULSE_DURATION_MS = 2_000;

function PendingRow({
  entry,
  chainId,
  expanded,
  onToggle,
  onDismiss,
}: {
  entry: PendingEntry;
  chainId: number;
  expanded: boolean;
  onToggle: () => void;
  onDismiss: () => void;
}) {
  const ageSec = Math.floor((Date.now() - entry.submitted_at) / 1000);
  const ageLabel =
    ageSec < 60
      ? `${ageSec}s ago`
      : ageSec < 3600
      ? `${Math.floor(ageSec / 60)}m ago`
      : `${Math.floor(ageSec / 3600)}h ago`;
  const isFailed = entry.status === "failed";

  // Track the previous status so we can detect the Pending→Failed transition
  // and apply a one-shot pulse animation. Without this the .stablecoin-row-failed
  // animation would run on every mount — including reloads where the row was
  // already failed when the page loaded — defeating the point of the cue.
  // (Item 37; Item 33 live trial showed users had to discover the silent
  // status flip on their own.)
  const prevStatusRef = useRef(entry.status);
  const [justFlipped, setJustFlipped] = useState(false);
  useEffect(() => {
    const prev = prevStatusRef.current;
    if (prev !== "failed" && entry.status === "failed") {
      setJustFlipped(true);
      const id = setTimeout(() => setJustFlipped(false), FLIP_PULSE_DURATION_MS);
      prevStatusRef.current = entry.status;
      return () => clearTimeout(id);
    }
    prevStatusRef.current = entry.status;
  }, [entry.status]);

  const submittedAt = new Date(entry.submitted_at);

  return (
    <li
      className={`stablecoin-row stablecoin-row-pending ${isFailed ? "stablecoin-row-failed" : ""} ${justFlipped ? "stablecoin-row-just-failed" : ""} ${expanded ? "stablecoin-row-expanded" : ""}`}
    >
      <button type="button" className="stablecoin-row-main" onClick={onToggle}>
        <span className={`stablecoin-pill ${isFailed ? "stablecoin-pill-failed" : "stablecoin-pill-pending"}`}>
          {isFailed ? "Failed" : "Pending"}
        </span>
        <span className="stablecoin-row-direction">→</span>
        <code className="stablecoin-row-address">{truncate(entry.recipient_address)}</code>
        <span className="stablecoin-row-amount">{entry.amount_human} USDC</span>
        <a
          className="stablecoin-row-link"
          href={basescanTxUrl(chainId, entry.tx_hash)}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
          title="View on BaseScan"
        >
          tx ↗
        </a>
      </button>
      <div className="stablecoin-row-secondary">
        <span>{isFailed ? entry.revert_reason ?? "Transaction reverted" : `Submitted ${ageLabel} — waiting for confirmation`}</span>
        <button className="btn btn-ghost btn-sm" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
      {expanded && (
        <div className="stablecoin-row-detail">
          <DetailRow label="Transaction">
            <a
              href={basescanTxUrl(chainId, entry.tx_hash)}
              target="_blank"
              rel="noopener noreferrer"
              className="stablecoin-row-link"
            >
              {entry.tx_hash} ↗
            </a>
          </DetailRow>
          <DetailRow label="Recipient">
            <code className="ident">{entry.recipient_address}</code>
          </DetailRow>
          <DetailRow label="Amount">{entry.amount_human} USDC</DetailRow>
          <DetailRow label="Submitted">
            {submittedAt.toLocaleString()}
          </DetailRow>
          <DetailRow label="Status">
            {isFailed
              ? (entry.revert_reason ?? "Transaction reverted on-chain.")
              : "Waiting for your node to confirm it. That can take a few minutes."}
          </DetailRow>
        </div>
      )}
    </li>
  );
}

// ─── Settled row ────────────────────────────────────────────────────────

function SettledRow({
  row,
  walletAddress: _walletAddress,
  chainId,
  expanded,
  onToggle,
}: {
  row: SettlementRow;
  walletAddress: string;
  chainId: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  const counterparty =
    row.direction === "sent" ? row.recipient_address : row.sender_address;
  const directionGlyph = row.direction === "sent" ? "→" : "←";
  const directionLabel = row.direction === "sent" ? "Sent" : "Received";
  const feeUnits = BigInt(row.fee_units_raw);
  const hasFee = feeUnits > 0n;
  const syncedAt = new Date(row.discovered_at);
  // Sent → gross (debited), received → net (credited). See
  // settlementAmounts.ts for why the two directions differ.
  const headlineAmount = viewerHeadlineAmount(row);
  const isReceived = row.direction === "received";
  // Detail pane runs at full 6dp so gross - fee = net reconciles on
  // screen; the headline stays 2dp for scannability.
  const detail = viewerDetailAmounts(row);
  return (
    <li className={`stablecoin-row stablecoin-row-settled ${expanded ? "stablecoin-row-expanded" : ""}`}>
      <button type="button" className="stablecoin-row-main" onClick={onToggle}>
        <span className={`stablecoin-pill stablecoin-pill-${row.direction}`}>{directionLabel}</span>
        <span className="stablecoin-row-direction">{directionGlyph}</span>
        <code className="stablecoin-row-address">{truncate(counterparty)}</code>
        <span className="stablecoin-row-amount">{headlineAmount} USDC</span>
        <a
          className="stablecoin-row-link"
          href={basescanBlockUrl(chainId, row.block_number)}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
          title="View block on BaseScan"
        >
          Block {row.block_number.toLocaleString()} ↗
        </a>
      </button>
      {hasFee && (
        <div className="stablecoin-row-fee-inline">
          Fee: {row.fee_human} USDC
        </div>
      )}
      {expanded && (
        <div className="stablecoin-row-detail">
          <DetailRow label="Transaction">
            <a
              href={basescanTxUrl(chainId, row.tx_hash)}
              target="_blank"
              rel="noopener noreferrer"
              className="stablecoin-row-link"
            >
              {row.tx_hash} ↗
            </a>
          </DetailRow>
          <DetailRow label="Counterparty">
            <code className="ident">{counterparty}</code>
          </DetailRow>
          {/* Full 6-decimal precision here, unlike the 2dp headline: this
              is the reconciliation surface, and truncated figures don't
              add up (25bps on 45001.00 shows 45001.00 - 112.50 = 44888.50
              at 2dp, while the true net is 44888.4975). Both directions
              get full precision so the fee shown matches BaseScan. */}
          <DetailRow label={isReceived ? "Gross" : "Amount"}>
            {detail.gross} USDC
          </DetailRow>
          <DetailRow label="Fee">
            {detail.fee} USDC <span className="stablecoin-fee-rate">(historical)</span>
          </DetailRow>
          {isReceived && (
            <DetailRow label="Net received">
              {detail.net} USDC{" "}
              <span className="stablecoin-fee-rate">(gross − fee)</span>
            </DetailRow>
          )}
          <DetailRow label="Reference">
            <code className="ident">{row.trade_ref}</code>
          </DetailRow>
          <DetailRow label="Synced">
            <span title="Bitcorn observed this settlement at this time; the on-chain settlement happened in the named block.">
              {syncedAt.toLocaleString()} — sync clock, not block time
            </span>
          </DetailRow>
        </div>
      )}
    </li>
  );
}

function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="stablecoin-detail-row">
      <span className="stablecoin-detail-label">{label}</span>
      <span className="stablecoin-detail-value">{children}</span>
    </div>
  );
}

function truncate(addr: string): string {
  if (!addr.startsWith("0x") || addr.length < 12) return addr;
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}
