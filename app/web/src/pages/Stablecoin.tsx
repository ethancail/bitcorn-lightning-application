// Stablecoin Settlements page — both shells: members, and the treasury since
// 2026-12-21 (Ethan), so its operator can pay a member in USDC. This supersedes
// §9.1's "not shown to the treasury operator UI shell".
//
// Spec: bitcorn-research/specs/2026-05-20-stablecoin-settlement-rail-v1.md §9.1
// Spec amendment: bitcorn-research/specs/2026-05-26-stablecoin-rail-frontend-ux.md
//
// Four panels per §9.1:
//   1. Wallet Status   — address + balance + "Manage in Settings" link
//   2. Send USDC       — settlement form (collapsible)
//   3. Recent Settlements — history list (or EmptyState)
//   4. Contract Status — fee bps + paused + router address
//
// Cross-cutting overlays:
//   - StaleBanner       (spec amendment §7 — 3 / 15 min thresholds)
//   - RailErrorBanner   (spec amendment §9 revised — the one reachable
//                        backend-error state: the API container itself is
//                        unreachable)
//   - ColdStartSpinner  (spec amendment §10 — initial cold-start UX)
//
// Error model (§9 revised 2026-05-27, Path A): the page reads the API
// container's local cache; the read endpoints never proxy to the Worker in
// real time. So Worker degradation (JWT or RPC) surfaces only as §7
// staleness (StaleBanner), NOT as a distinct error banner — the originally
// prescribed auth_failure / upstream_rpc states are unreachable here and
// were dropped. The single reachable error state is "the browser can't
// reach the API at all" (all reads reject), which renders RailErrorBanner
// and disables the Send form.

import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  stablecoinApi,
  type BalanceResponse,
  type ContractStateResponse,
  type SyncCursorResponse,
  type WalletStatusResponse,
} from "../stablecoin/client";
import { api, type NodeInfo, type SubscriptionStatus } from "../api/client";
import { useSubscriptionStatus } from "../components/useSubscriptionStatus";
import { railGateNoticeFor } from "../stablecoin/railAccess";
import RailErrorBanner from "../stablecoin/components/RailErrorBanner";
import BuyOnBase from "../stablecoin/components/BuyOnBase";
import StaleBanner from "../stablecoin/components/StaleBanner";
import SettlementForm from "../stablecoin/components/SettlementForm";
import SettlementHistoryList from "../stablecoin/components/SettlementHistoryList";
import WalletRegistrationPanel from "../stablecoin/components/WalletRegistrationPanel";
import { basescanAddressUrl, formatFeeRatePct } from "../stablecoin/contract";
import { hasRegisteredWallet, isAwaitingFirstSync } from "../stablecoin/walletStatusView";

const POLL_INTERVAL_MS = 15_000;

/** The member shell's page: gated on this member's own subscription. */
export default function Stablecoin() {
  return <StablecoinPage subStatus={useSubscriptionStatus()} />;
}

/**
 * The treasury shell's page. The treasury has no subscription, so it never
 * mounts useSubscriptionStatus (that hook is member-shell only). `null` is
 * railAccess.ts's "not applicable to this node": never gated, so the treasury
 * can always send. Its Worker token is full scope (tokenIssuance.ts). The
 * linked-wallet check and every other send check still apply (submitGuard.ts).
 */
export function TreasuryStablecoin() {
  return <StablecoinPage subStatus={null} />;
}

// Both shells wrap with RailScope (WagmiProvider + QueryClientProvider)
// — see App.tsx note. This page assumes those providers are in scope.
function StablecoinPage({ subStatus }: { subStatus: SubscriptionStatus | null }) {
  const [walletStatus, setWalletStatus] = useState<WalletStatusResponse | null>(null);
  const [balance, setBalance] = useState<BalanceResponse | null>(null);
  const [contractState, setContractState] = useState<ContractStateResponse | null>(null);
  const [cursor, setCursor] = useState<SyncCursorResponse | null>(null);
  const [node, setNode] = useState<NodeInfo | null>(null);
  const [offline, setOffline] = useState(false);
  const [errorDetail, setErrorDetail] = useState<string | undefined>();
  const [initialLoadDone, setInitialLoadDone] = useState(false);
  const [showSendForm, setShowSendForm] = useState(false);
  // P9: the send form starts open for a member with a wallet and no
  // settlements yet. Decided once, on the first history load while sending is
  // allowed: a prepay member who linked while the payment confirmed gets the
  // open form once the membership turns current.
  const sendFormDecidedRef = useRef(false);

  // Local node identity (member pubkey is the localStorage key namespace for
  // the Pending store, per architectural decision-1). Read on every poll until
  // it has a pubkey, not once: a page opened while the API restarts, or before
  // the first LND sync (200 with no pubkey), used to lose the Send and Recent
  // settlements panels for the whole visit.
  const nodePubkeyRef = useRef<string | null>(null);
  const fetchNodeUntilKnown = useCallback(async () => {
    if (nodePubkeyRef.current) return;
    try {
      const n = await api.getNode();
      if (n?.pubkey) {
        nodePubkeyRef.current = n.pubkey;
        setNode(n);
      }
    } catch {
      // Try again on the next poll.
    }
  }, []);

  const fetchAll = useCallback(async () => {
    void fetchNodeUntilKnown();
    const results = await Promise.allSettled([
      stablecoinApi.getWalletStatus(),
      stablecoinApi.getContractState(),
      stablecoinApi.getSyncCursor(),
    ]);

    // Only a total read failure (all calls reject) means "offline". A
    // partial success still renders — partial data beats nothing, and a
    // reachable API is by definition not offline.
    const errors = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    if (errors.length === results.length) {
      // All reads rejected → the browser can't reach the API at all. This
      // is the one reachable §9 error state ("Bitcorn is offline"). Worker
      // degradation never lands here — it leaves the API serving cached
      // 200s and surfaces as §7 staleness instead.
      const err = errors[0].reason;
      setOffline(true);
      setErrorDetail((err as { detail?: string; message?: string })?.detail ?? (err as { message?: string })?.message);
      setInitialLoadDone(true);
      return;
    }

    setOffline(false);
    setErrorDetail(undefined);

    const [wResult, cResult, cursorResult] = results;
    if (wResult.status === "fulfilled") setWalletStatus(wResult.value);
    if (cResult.status === "fulfilled") setContractState(cResult.value);
    if (cursorResult.status === "fulfilled") setCursor((was) => ((wResult.status === "fulfilled" ? hasRegisteredWallet(wResult.value) : was) ? cursorResult.value : null)); // none without a wallet: StaleBanner.tsx

    // Balance only meaningful if we have a registered wallet.
    if (wResult.status === "fulfilled" && wResult.value.wallet_address && wResult.value.is_active) {
      try {
        const bal = await stablecoinApi.getBalance();
        setBalance(bal);
      } catch (err) {
        // 404 balance_not_cached_yet during cold-start is expected for a
        // newly-registered wallet; surface as "—". A non-404 here is a
        // partial failure while other reads succeeded (so the API is up,
        // not offline) — show "—" without an offline banner.
        setBalance(null);
      }
    } else {
      setBalance(null);
    }

    setInitialLoadDone(true);
  }, [fetchNodeUntilKnown]);

  useEffect(() => {
    void fetchAll();
    const id = setInterval(() => void fetchAll(), POLL_INTERVAL_MS);
    return () => clearInterval(id);
  }, [fetchAll]);

  // Cross-page event: when the Settings page registers/unregisters a
  // wallet, refresh immediately rather than waiting for the next 15s tick.
  useEffect(() => {
    const onChange = () => void fetchAll();
    window.addEventListener("bitcorn:stablecoin-wallet-changed", onChange);
    return () => window.removeEventListener("bitcorn:stablecoin-wallet-changed", onChange);
  }, [fetchAll]);

  const memberPubkey = node?.pubkey ?? null;
  const hasWallet = hasRegisteredWallet(walletStatus);
  const chainId = parseInt(import.meta.env.VITE_BASE_CHAIN_ID ?? "84532", 10);

  // Subscription gate (railAccess.ts). Renders a "subscription required" notice
  // in place of the staleness banner for a payment-scope tier, so a lapsed
  // member is told the actual reason their data stopped moving.
  //
  // NOT a send-path gate, deliberately. The contract-state cache is never
  // cleared on lapse, so a member who was `current` when it was last written
  // still has a router address and CAN submit a settlement. That is consistent
  // with the rail being non-custodial — their wallet talks to BASE directly and
  // Bitcorn was never in the path. What lapses is Bitcorn's view, not their
  // ability to move their own money.
  const gateNotice = railGateNoticeFor(subStatus);

  return (
    <div className="page stablecoin-page">
      <header className="page-header">
        <h1>Stablecoin Settlements</h1>
        <p className="page-subtitle">
          Non-custodial USDC settlements on BASE. Bitcorn observes; your wallet signs.
        </p>
      </header>

      {offline && (
        <RailErrorBanner detail={errorDetail} onRetry={() => void fetchAll()} />
      )}

      {/* Subscription gate notice — and the staleness banner's suppressor.
          A gated member's Worker reads are refused 403, so the sync cursor
          stops advancing and StaleBanner would shout "settlement data is
          significantly out of date." That is a false diagnosis: the data
          isn't stale, the member isn't entitled. Rendering both would offer
          two contradictory explanations for one cause, so the gate notice
          wins and the staleness banner stands down. */}
      {gateNotice.render ? (
        <div className={`sub-alert ${gateNotice.variantClass} stablecoin-banner`}>
          <span className="sub-alert-icon" aria-hidden>{gateNotice.icon}</span>
          <div className="sub-alert-body">
            <strong>{gateNotice.headline}</strong>{" "}
            <span>{gateNotice.body}</span>
            <div style={{ marginTop: 8 }}>
              <Link to="/settings" className="btn btn-outline btn-sm">
                Manage subscription
              </Link>
            </div>
          </div>
        </div>
      ) : (
        <StaleBanner cursor={cursor} />
      )}

      {/* ─── Wallet registration ──────────────────────────────────────
          Registration lives HERE, on the page that needs it, not on
          Settings. It is the one action every member must take before the
          rail does anything, and it used to sit a navigation away behind a
          "Connect a wallet in Settings" link — a dead end for anyone
          following the v1.18.0 release notes, which tell members to open
          Stablecoin and register a wallet.

          The panel owns every wallet state itself (loading / unregistered /
          registered-with-Disconnect-and-Replace / fetch error), so it is
          mounted unconditionally rather than only when unregistered — that
          is also what keeps the registered-state management on this page
          instead of bouncing back to Settings.

          Rendered as a top-level sibling, NOT nested inside a panel: it
          renders its own `section.panel.ops`, and nesting would double the
          border and padding.

          The panel is NOT gated on this page's `initialLoadDone`: it fetches
          /wallet itself and renders its own loading state, so gating it would
          stack two spinners for one wait. The intro paragraph IS gated on it,
          and that asymmetry is the point — `hasWallet` is false while the
          page's first fetch is still in flight, so an ungated intro would
          flash "Register a wallet to get started" at a member who already has
          one. Same reasoning as the nav entry failing OPEN in App.tsx. It also
          waits for the wallet read itself: if only that read failed, the
          member may well have a wallet, and the panel shows the error. */}
      {initialLoadDone && walletStatus !== null && !hasWallet && (
        <p className="stablecoin-register-intro">
          <strong>Register a wallet to get started.</strong> Stablecoin settlements need a
          BASE wallet to send from and receive into. Choose one below — you'll be asked to
          sign a message proving you control it. Nothing moves on-chain, and Bitcorn never
          holds your funds.
        </p>
      )}
      <WalletRegistrationPanel />

      {/* ─── Panel 1: USDC balance ─────────────────────────────────────
          Balance only. The address, its BaseScan link, and the manage
          actions all live in the registration panel above now; keeping them
          here as well would show the same address twice on one screen. The
          "Manage wallet" link that used to close this panel pointed at
          Settings, which after the move would have been a round trip back
          to this page. */}
      {hasWallet && (
        <section className="panel ops">
          <header className="panel-header">
            <div className="panel-title">
              <span className="icon">◇</span>
              <h2>Balance</h2>
            </div>
          </header>
          <div className="panel-body">
            <div className="stablecoin-wallet-status">
              <div className="stablecoin-wallet-row">
                <div className="stablecoin-label">USDC BALANCE</div>
                <div className="stablecoin-balance">
                  {balance ? (
                    <>
                      <span>{balance.balance_human} USDC</span>
                      <span className="stablecoin-balance-staleness">
                        as of {Math.floor(balance.staleness_seconds)}s ago
                      </span>
                    </>
                  ) : isAwaitingFirstSync(walletStatus) ? (
                    // Registered very recently and the sync loop hasn't
                    // populated the cache yet — the /balance endpoint is
                    // returning 404 (balance_not_cached_yet) by design.
                    // Give the user a concrete affordance ("we know about
                    // it, it just isn't synced yet") instead of a bare "—"
                    // that reads as "unavailable forever." (Item 31c)
                    <>
                      <span className="stablecoin-balance-syncing">Syncing…</span>
                      <span className="stablecoin-balance-staleness">
                        first balance read after registration
                      </span>
                    </>
                  ) : (
                    "—"
                  )}
                </div>
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Buying is part of the rail, so it hides with Send while gated. */}
      {hasWallet && !gateNotice.render && (
        <BuyOnBase walletAddress={walletStatus!.wallet_address!} disabled={offline} />
      )}

      {/* ─── Panel 2: Send USDC ─────────────────────────────────────
          Hidden entirely when gated, rather than rendered disabled. A greyed-out
          money form sitting under a "subscription required" notice is two
          statements of the same fact, and the weaker one invites the member to
          fill it in and discover the refusal at the submit button. Hiding makes
          the page state unambiguous: the notice says what's wrong, and there is
          nothing here implying it might work.

          The submit guard is NOT conditional on this — validateSettlementSubmit
          checks entitlement regardless. The render state is the affordance; the
          guard is the block. Hiding the panel must never be the only thing
          stopping a submit. */}
      {hasWallet && memberPubkey && !gateNotice.render && (
        <section className="panel ops">
          <header className="panel-header">
            <div className="panel-title">
              <span className="icon">→</span>
              <h2>Send USDC</h2>
            </div>
            {!showSendForm && (
              <button
                className="btn btn-primary btn-sm"
                onClick={() => setShowSendForm(true)}
                disabled={offline}
              >
                New settlement
              </button>
            )}
          </header>
          {showSendForm && (
            <div className="panel-body">
              <SettlementForm
                contractState={contractState}
                cursor={cursor}
                memberPubkey={memberPubkey}
                registeredWalletAddress={walletStatus!.wallet_address!}
                subscriptionStatus={subStatus}
                disabled={offline}
                onSubmitted={() => void fetchAll()}
                onClose={() => setShowSendForm(false)}
              />
            </div>
          )}
        </section>
      )}

      {/* ─── Panel 3: Recent Settlements / Empty State ─────────────── */}
      {hasWallet && memberPubkey && (
        <section className="panel ops">
          <header className="panel-header">
            <div className="panel-title">
              <span className="icon">≡</span>
              <h2>Recent settlements</h2>
            </div>
          </header>
          <div className="panel-body">
            {/* SettlementHistoryList owns the empty/loading/list decision
                itself — it's the only component that knows BOTH the
                confirmed-row count AND the localStorage Pending count.
                The page used to branch on a confirmed-only count here,
                which (a) hid Pending rows when there were no confirmed
                settlements and (b) unmounted the list once empty, so it
                stopped polling and never recovered when a settlement
                later confirmed. Keeping it always-mounted fixes both. */}
            <SettlementHistoryList
              memberPubkey={memberPubkey}
              walletAddress={walletStatus!.wallet_address!}
              chainId={chainId}
              contractState={contractState}
              offline={offline}
              // No Send button in the empty state while gated: the Send panel
              // it opens is hidden then, so the button did nothing.
              onSendClick={gateNotice.render ? undefined : () => setShowSendForm(true)}
              onLoaded={(total) => {
                if (sendFormDecidedRef.current || gateNotice.render) return;
                sendFormDecidedRef.current = true;
                if (total === 0) setShowSendForm(true);
              }}
            />
          </div>
        </section>
      )}

      {/* ─── Panel 4: Contract Status ──────────────────────────────── */}
      {contractState && (
        <section className="panel ops stablecoin-contract-strip">
          <header className="panel-header">
            <div className="panel-title">
              <span className="icon">◌</span>
              <h2>Contract Status</h2>
            </div>
          </header>
          <div className="panel-body">
            <div className="stablecoin-contract-row">
              <div>
                <div className="stablecoin-label">FEE RATE</div>
                <div className="stablecoin-contract-value">
                  {formatFeeRatePct(contractState.current_fee_bps)}%
                  <span className="stablecoin-fee-rate"> ({contractState.current_fee_bps} bps)</span>
                </div>
              </div>
              <div>
                <div className="stablecoin-label">STATUS</div>
                <div className="stablecoin-contract-value">
                  {contractState.is_paused ? (
                    <span className="badge badge-muted">Paused</span>
                  ) : (
                    <span className="badge badge-green">Active</span>
                  )}
                </div>
              </div>
              <div>
                <div className="stablecoin-label">ROUTER</div>
                <a
                  className="stablecoin-row-link stablecoin-extlink"
                  href={basescanAddressUrl(chainId, contractState.settlement_router_address)}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="View on BaseScan"
                >
                  <code className="stablecoin-mini-address">
                    {contractState.settlement_router_address.slice(0, 8)}…{contractState.settlement_router_address.slice(-6)}
                  </code>
                  <span className="stablecoin-extlink-icon" aria-hidden>↗</span>
                </a>
              </div>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
