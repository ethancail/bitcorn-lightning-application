import React, { useCallback, useEffect, useRef, useState } from "react";
import { BrowserRouter, Routes, Route, Navigate, NavLink, Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import "./font.css"; // Z4: the font faces and tokens, self-hosted; before styles.css
import "./styles.css";
import bitcornLogo from "./assets/bitcorn-logo.svg";
import bitcornLogoLight from "./assets/bitcorn-logo-light.svg";
import { api, type NodeInfo, type Contact, type PendingChannel, type AutoBuyAlertBadge, type ExchangeRate, type FeeEstimates, type FeeOptionKey, findContact, resolveContactName } from "./api/client";
import BuyBitcoin from "./onramp/BuyBitcoin";
import Dashboard from "./pages/Dashboard";
import TreasurySetup, { feeNeverSaved } from "./pages/TreasurySetup";
import MemberDashboard from "./pages/MemberDashboard";
import Charts from "./pages/Charts";
import Contacts from "./pages/Contacts";
import Payments from "./pages/Payments";
import DepositBitcoin from "./pages/DepositBitcoin";
import WithdrawBitcoin from "./pages/WithdrawBitcoin";
import SwapOperations from "./pages/SwapOperations";
import RefillChannel from "./pages/RefillChannel";
import Peers from "./pages/Peers";
import AutoBuy from "./pages/AutoBuy";
import SubscriptionPanel from "./components/SubscriptionPanel";
import ErrorState from "./components/ErrorState";
import ActionConfirmModal, {
  RESHOWN,
  useActionConfirm,
} from "./components/actionConfirm/ActionConfirmModal";
import {
  challengePrompt,
  challengeSatisfied,
  summarizeCloseChannel,
  summarizeTreasuryOpenChannel,
} from "./components/actionConfirm/confirmAction";
import { classifyConfirmError } from "./components/actionConfirm/confirmErrors";
import ProfilePanel from "./components/ProfilePanel";
import BitcornNamePanel from "./components/BitcornNamePanel";
import ChannelRolePanel from "./components/firstRun/ChannelRolePanel";
import { SET_ROLE_PATH } from "./components/firstRun/useChannelRole";
import { Choice } from "./components/Choice";
import { ClosedChannelsPanel } from "./components/ClosedChannelsPanel";
import { FeeCost } from "./components/amount/FeeCost";
import { usableUsd } from "./components/amount/Amount";
import { meansDollars, NotSats, useSatsBox } from "./components/amount/satsBox";
import { percentText, ppmFromPercent } from "./components/percent";
import { useNodeRate } from "./components/useNodeRate";
import { NoRateNote } from "./components/amount/NoRateNote";
import {
  DEFAULT_FEE_OPTION,
  FEE_COPY,
  FEE_OPTION_LABEL,
  chosenOption,
  closePayer,
  feeOptions,
  isAboveCeiling,
  shownDataAgeMinutes,
  timeText,
  typedFee,
  type ChosenFee,
} from "./components/fees/feeEstimatesDescriptor";
import { TypedFeeRate } from "./components/fees/TypedFeeRate";
import { isStaleAtConfirm, useFeeEstimates } from "./components/fees/useFeeEstimates";
import LoadingSplash from "./components/shell/LoadingSplash";
import ApiUnreachableScreen from "./components/shell/ApiUnreachableScreen";
import { isCatchingUp, nodeState } from "./components/nodeLine";
import { CatchingUpProvider } from "./components/catchingUp";
import { useLanding } from "./components/useLanding";
import MenuMark from "./components/shell/MenuMark";
import PageFrame from "./components/shell/PageFrame";
import { useSubscriptionStatus } from "./components/useSubscriptionStatus";
import {
  settingsBadgeFor,
  autoPayBadgeSeverity,
  combineBadges,
  type BadgeDescriptor,
  type BadgeSeverity,
} from "./components/subscriptionBanner";
import { useAutoPayConfig } from "./components/useAutoPayConfig";
import SubscriptionPayments from "./pages/SubscriptionPayments";
import Stablecoin, { TreasuryStablecoin } from "./pages/Stablecoin";
import { RailScope } from "./stablecoin/RailScope";
import AdminMembers from "./pages/AdminMembers";
import Liquidity from "./pages/Liquidity";
import Daybreak from "./pages/Daybreak";
import { DAYBREAK_NAV_LABEL } from "./daybreak/daybreakCopy";
import DaybreakEditor from "./pages/DaybreakEditor";
import AutomaticTransfers from "./pages/AutomaticTransfers";
import { transfersApi } from "./api/client";
import { EDITOR_NAV_LABEL } from "./daybreakEditor/editorCopy";
import { Icon, Tick, type IconName } from "./components/icons";

// ─── Prevent scroll-to-change on number inputs ──────────────────────────
// Browsers change number input values on scroll wheel — confusing for sats fields.
document.addEventListener("wheel", (e) => {
  const el = document.activeElement;
  if (el instanceof HTMLInputElement && el.type === "number") {
    el.blur();
  }
}, { passive: true });

// ─── Theme initialization ─────────────────────────────────────────────────
// Runs once on load — checks localStorage, falls back to OS preference.

// Round 1, Z1: ONE font for the whole app. The font presets (FONT_PRESETS,
// applyFont) and the Settings control are gone; the family is the --font
// token. A previously stored "bitcorn_font" is simply ignored: nothing reads
// it and nothing deletes it (no migration write).

const SYSTEM_DARK_QUERY = "(prefers-color-scheme: dark)";

function storedThemeChoice(): "light" | "dark" | null {
  const stored = localStorage.getItem("bitcorn_theme");
  return stored === "light" || stored === "dark" ? stored : null;
}

let followingSystemTheme = false;

/** System theme: apply the device's scheme now, and keep following it while
 *  the page is open — an OS switch re-applies unless an explicit Light or Dark
 *  has been stored since. The listener is added once, the first time System is
 *  in effect (at load, or when chosen in Settings), and checks the stored
 *  choice on every change rather than being removed. */
function followSystemTheme() {
  const query = window.matchMedia(SYSTEM_DARK_QUERY);
  document.documentElement.dataset.theme = query.matches ? "dark" : "light";
  if (followingSystemTheme) return;
  followingSystemTheme = true;
  query.addEventListener("change", (e) => {
    if (storedThemeChoice()) return;
    document.documentElement.dataset.theme = e.matches ? "dark" : "light";
  });
}

function initTheme() {
  const stored = storedThemeChoice();
  if (stored) {
    document.documentElement.dataset.theme = stored;
  } else {
    followSystemTheme();
  }
  // Restore text scale
  const scale = localStorage.getItem("bitcorn_text_scale");
  if (scale) {
    document.documentElement.style.setProperty("--text-scale", scale);
  }
}
initTheme();

// ─── App status hook ──────────────────────────────────────────────────────
//
// Determines which shell to render based on node_role:
//   "treasury_setup" → the setup page, at any address, while no fee was ever saved
//   "treasury"       → treasury AppShell
//   "node"           → member MemberShell (all non-treasury nodes)
//
// All non-treasury nodes get the same MemberShell regardless of whether
// they have a channel to the hub. MemberDashboard handles the no-channel
// state contextually with a "Connect to Hub" CTA.

type AppStatus = "loading" | "treasury_setup" | "treasury" | "node" | "unreachable";

function useAppStatus(): { status: AppStatus; node: NodeInfo | null; retry: () => void; leaveSetup: () => void } {
  const [status, setStatus] = useState<AppStatus>("loading");
  const [node, setNode] = useState<NodeInfo | null>(null);

  const check = useCallback(() => {
    api
      .getNode()
      .then((node) => {
        setNode(node);
        if (node.node_role === "treasury") {
          api.getFeePolicy().then(
            (fee) => setStatus(feeNeverSaved(fee) ? "treasury_setup" : "treasury"),
            // Not read is not "never set up": the next visit asks again.
            () => setStatus("treasury"),
          );
        } else {
          // All non-treasury nodes — member, external, unsynced — same shell
          setStatus("node");
        }
      })
      // U24 shell fix: this used to fall back to the member shell, so a
      // treasury operator with a down API got a member UI full of fake-empty
      // panels. Surface the outage as its own screen instead.
      .catch(() => setStatus("unreachable"));
  }, []);

  useEffect(() => {
    check();
  }, [check]);

  // Auto-retry while unreachable — self-heals when the API comes back
  // (e.g. container restarting) without requiring a manual click.
  useEffect(() => {
    if (status !== "unreachable") return;
    const id = setInterval(check, 15_000);
    return () => clearInterval(id);
  }, [status, check]);

  return { status, node, retry: check, leaveSetup: () => setStatus("treasury") };
}

// ─── Shared Topbar ────────────────────────────────────────────────────────

function Topbar({
  node,
  role,
  onMenuToggle,
  menuMark,
  displayName,
}: {
  node: NodeInfo | null;
  role: "TREASURY" | "MEMBER";
  onMenuToggle: () => void;
  menuMark: MenuMark | null;
  /** The member's Bitcorn-level name, shown in place of the public alias when
   *  set (D8 call 7). Only MemberShell passes it; the treasury's bar is
   *  unchanged. */
  displayName?: string | null;
}) {
  const state = node ? nodeState(node, Date.now()) : null;
  return (
    <header className="topbar">
      <button
        className="hamburger-btn"
        onClick={onMenuToggle}
        aria-label={menuMark ? `Toggle menu. ${menuMark.label}` : "Toggle menu"}
      >
        <Icon name="menu" />
        {menuMark && <span className={`hamburger-mark hamburger-mark-${menuMark.severity}`} aria-hidden />}
      </button>
      <div className="topbar-logo">
        {/* Two assets, one per theme; styles.css shows the one matching
            [data-theme]. An <img> SVG cannot see the page's theme. */}
        <img src={bitcornLogo} alt="BitCorn" className="topbar-logo-img topbar-logo-dark" />
        <img src={bitcornLogoLight} alt="BitCorn" className="topbar-logo-img topbar-logo-light" />
        {role === "TREASURY" && <span className="topbar-tag">Treasury</span>}
      </div>
      <div className="topbar-spacer" />
      {node && (
        <div className="topbar-node">
          <span className={state === "Synced" ? "dot good" : "dot"} aria-hidden />
          {/* CR-5: the dot's state in words, so colour never says it alone. */}
          <span className={`topbar-sync${state === "Synced" ? " is-synced" : ""}`}>{state}</span>
          {/* A node without a name calls itself by the start of its ID: no name to show a member. */}
          {(displayName || role === "TREASURY" || (node.alias && !node.pubkey?.startsWith(node.alias))) && (
            <span className="topbar-node-name">{displayName || node.alias || "—"}</span>
          )}
          {/* A member's node ID stands whole in Settings, under Public alias. */}
          {role === "TREASURY" && node.pubkey && (
            <span className="topbar-node-id">· {node.pubkey.slice(0, 10)}…{node.pubkey.slice(-4)}</span>
          )}
        </div>
      )}
    </header>
  );
}

// ─── Treasury AppShell ─────────────────────────────────────────────────────

// Auto-Buy nav badge (Phase 2, spec §4a). Polls the lightweight badge-count
// endpoint every 60s (consistent with the Dashboard alert poll) so the
// always-mounted shells never fetch full alert bodies app-wide. Each shell
// calls it once, for its sidebar's badge and its menu button's mark.
function useAutoBuyBadge(): AutoBuyAlertBadge {
  const [badge, setBadge] = useState<AutoBuyAlertBadge>({ active_count: 0, highest_severity: null });
  useEffect(() => {
    const load = () => api.getAutoBuyAlertBadge().then(setBadge).catch(() => {});
    load();
    const id = setInterval(load, 60_000);
    return () => clearInterval(id);
  }, []);
  return badge;
}

// Count chip on the Auto-Buy nav item. Red if any active alert is critical,
// amber if all are warnings, nothing if zero — reusing the existing badge CSS
// primitives (no new colours). Right-aligned via marginLeft:auto.
const autoBuyBadgeLabel = (badge: AutoBuyAlertBadge) =>
  `${badge.active_count} active Auto-Buy alert${badge.active_count === 1 ? "" : "s"}`;

function NavAlertBadge({ badge }: { badge: AutoBuyAlertBadge }) {
  if (badge.active_count <= 0) return null;
  return (
    <span
      className={`badge ${badge.highest_severity === "critical" ? "badge-red" : "badge-amber"}`}
      style={{ marginLeft: "auto", fontSize: "0.875rem" }}
      aria-label={autoBuyBadgeLabel(badge)}
    >
      {badge.active_count}
    </span>
  );
}

// Subscription state marker on the member Settings nav entry (Direction
// A-lite). A near-clone of NavAlertBadge — but subscription state is a
// tier, not a quantity, so it renders a sign rather than a count: ! for the
// lapsed family, and for prepay's quiet register the menu button's own blue
// dot. Severity follows the shared banner map via settingsBadgeFor; hidden for
// current and every not-applicable / null state. Kept separate from
// NavAlertBadge (which is count-typed and shipping) rather than generalizing it.

const subscriptionBadgeLabel = (severity: BadgeSeverity) =>
  `Membership status: ${severity === "blue" ? "activation pending" : "action needed"}`;

function SubscriptionNavBadge({ badge }: { badge: BadgeDescriptor }) {
  if (!badge.show || !badge.severity) return null;
  if (badge.severity === "blue") {
    return <span className="sidebar-dot" role="img" aria-label={subscriptionBadgeLabel("blue")} />;
  }
  return (
    <span
      className={`badge badge-${badge.severity}`}
      style={{ marginLeft: "auto", fontSize: "0.875rem" }}
      aria-label={subscriptionBadgeLabel(badge.severity)}
    >
      !
    </span>
  );
}

// On a phone the sidebar's badges are off-screen until the menu opens, so the
// menu button carries one mark while either shows: the higher severity's
// colour, and the badges' own labels for a screen reader.
type MenuMark = { severity: BadgeSeverity; label: string };

function menuMarkFor(autoBuy: AutoBuyAlertBadge, subscription: BadgeDescriptor = { show: false }): MenuMark | null {
  const alerts = autoBuy.active_count > 0;
  const { severity } = combineBadges(
    subscription,
    alerts ? (autoBuy.highest_severity === "critical" ? "red" : "amber") : null,
  );
  if (!severity) return null;
  const labels = [
    ...(alerts ? [autoBuyBadgeLabel(autoBuy)] : []),
    ...(subscription.show && subscription.severity ? [subscriptionBadgeLabel(subscription.severity)] : []),
  ];
  return { severity, label: labels.join(". ") };
}

type NavItem = { to: string; icon: IconName; label: string };

function SidebarLink({ item, children }: { item: NavItem; children?: React.ReactNode }) {
  const inside = <><Icon name={item.icon} />{item.label}{children}</>;
  // Into a section of Settings, whose own link marks the page as the current one.
  if (item.to.includes("?")) return <Link to={item.to} className="sidebar-item">{inside}</Link>;
  return <NavLink to={item.to} className={({ isActive }) => `sidebar-item ${isActive ? "active" : ""}`}>{inside}</NavLink>;
}

/** The menu's last, quieter group. `shut`: behind one line until it is opened. */
type NavGroup = { label: string; items: NavItem[]; shut?: boolean };

// One sidebar for both shells. A shell passes its items, its last group and
// Settings' badge. Shell-only hooks stay in the shell: the treasury must never
// start the member's subscription and auto-pay polls.
function Sidebar({
  open,
  onClose,
  first,
  items,
  group,
  autoBuyBadge,
  settingsBadge,
}: {
  open: boolean;
  onClose: () => void;
  /** Above Buy Bitcoin. */
  first: NavItem;
  items: NavItem[];
  group: NavGroup;
  autoBuyBadge: AutoBuyAlertBadge;
  settingsBadge?: React.ReactNode;
}) {
  const { pathname } = useLocation();
  // A page of the group is open, so the group is.
  const shut = group.shut === true && !group.items.some((item) => item.to === pathname);

  // Another page, or Escape, shuts the menu on a small screen.
  const close = useRef(onClose);
  close.current = onClose;
  const { key } = useLocation();
  useEffect(() => close.current(), [key]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close.current();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const list = group.items.map((item) => <SidebarLink key={item.to} item={item} />);
  return (
    <nav className={`sidebar ${open ? "open" : ""}`} aria-label="Menu">
      <button className="sidebar-close-btn" onClick={onClose} aria-label="Close menu"><Icon name="close" /></button>
      <div className="sidebar-list">
        <MenuMark />
        <SidebarLink item={first} />
        <BuyBitcoin
          buttonClassName="sidebar-item"
          label={<><Icon name="bitcoin" />Buy Bitcoin</>}
          loadingLabel={<><Icon name="bitcoin" />Opening…</>}
        />
        {items.map((item) => (
          <SidebarLink key={item.to} item={item}>
            {item.to === "/auto-buy" && <NavAlertBadge badge={autoBuyBadge} />}
          </SidebarLink>
        ))}
        <SidebarLink item={{ to: "/settings", icon: "sliders", label: "Settings" }}>{settingsBadge}</SidebarLink>
        <div className="sidebar-group">
          {/* Keyed by its state: it stands open or shut as the node says, and after that as the member left it. */}
          {shut
            ? <details key="shut"><summary>{group.label}<Icon name="down" /></summary>{list}</details>
            : <><h2>{group.label}</h2>{list}</>}
        </div>
      </div>
    </nav>
  );
}

const DEPOSIT: NavItem = { to: "/deposit", icon: "into", label: "Deposit Bitcoin" };

function TreasurySidebar({ open, onClose, autoBuyBadge }: { open: boolean; onClose: () => void; autoBuyBadge: AutoBuyAlertBadge }) {
  return (
    <Sidebar
      open={open}
      onClose={onClose}
      autoBuyBadge={autoBuyBadge}
      first={{ to: "/dashboard", icon: "home", label: "Dashboard" }}
      items={[
        DEPOSIT,
        { to: "/stablecoin", icon: "dollar", label: "Stablecoin" },
        { to: "/auto-buy", icon: "repeat", label: "Auto-Buy" },
        { to: "/charts", icon: "chart", label: "Charts" },
        // The Daybreak CMS (spec §3.4.5): treasury shell only — never in MemberSidebar.
        { to: "/daybreak-editor", icon: "pen", label: EDITOR_NAV_LABEL },
        { to: "/contacts", icon: "people", label: "Contacts" },
        { to: "/admin/members", icon: "person", label: "Members" },
      ]}
      // Not optional here: this node is what everybody else connects to.
      group={{
        label: "Lightning",
        items: [
          { to: "/channels", icon: "bolt", label: "Channels" },
          { to: "/peers", icon: "network", label: "Peers" },
          { to: "/payments", icon: "list", label: "Payments" },
          { to: "/liquidity", icon: "drop", label: "Liquidity" },
          { to: "/swaps", icon: "bothWays", label: "Swaps" },
        ],
      }}
    />
  );
}

/** `first`: the node as the first read had it, so the bar and the menu are right at once. */
function AppShell({ first }: { first: NodeInfo | null }) {
  const [node, setNode] = useState<NodeInfo | null>(first);
  const [menuOpen, setMenuOpen] = useState(false);
  const autoBuyBadge = useAutoBuyBadge();

  useEffect(() => {
    const load = () => api.getNode().then(setNode).catch(() => {});
    load();
    const id = setInterval(load, 15_000);
    return () => clearInterval(id);
  }, []);

  // RailScope wraps the whole shell, as in MemberShell (its note has the reason):
  // the treasury operator links one wallet and settles from /stablecoin.
  return (
    <RailScope>
      <div className="app-shell">
        <Topbar node={node} role="TREASURY" onMenuToggle={() => setMenuOpen((v) => !v)} menuMark={menuMarkFor(autoBuyBadge)} />
        <div className={`sidebar-overlay ${menuOpen ? "visible" : ""}`} onClick={() => setMenuOpen(false)} />
        <CatchingUpProvider value={isCatchingUp(node, Date.now())}>
        <TreasurySidebar open={menuOpen} onClose={() => setMenuOpen(false)} autoBuyBadge={autoBuyBadge} />
        <PageFrame>
          <Routes>
            <Route path="/dashboard" element={<Dashboard />} />
            <Route path="/charts" element={<Charts />} />
            <Route path="/contacts" element={<Contacts />} />
            <Route path="/peers" element={<Peers />} />
            <Route path="/channels" element={<ChannelsPage />} />
            <Route path="/payments" element={<Payments title="Payments" />} />
            <Route path="/stablecoin" element={<TreasuryStablecoin />} />
            <Route path="/liquidity" element={<LiquidityPage />} />
            <Route path="/deposit" element={<DepositBitcoin />} />
            <Route path="/swaps" element={<SwapOperations />} />
            <Route path="/auto-buy" element={<AutoBuy />} />
            <Route path="/daybreak-editor" element={<DaybreakEditor />} />
            <Route path="/settings" element={<SettingsPage isTreasury />} />
            <Route path="/admin/members" element={<AdminMembers />} />
            <Route path="*" element={<Navigate to="/dashboard" replace />} />
          </Routes>
        </PageFrame>
        </CatchingUpProvider>
      </div>
    </RailScope>
  );
}

// ─── Member AppShell ───────────────────────────────────────────────────────

function MemberSidebar({
  open,
  onClose,
  channelRole,
  autoBuyBadge,
  subscriptionBadge,
  dollarWallet,
  hasConnection,
}: {
  open: boolean;
  onClose: () => void;
  /** null: not read yet, or the read failed. Withdraw shows, so a way to the money is never lost to a failed read. */
  channelRole: string | null;
  autoBuyBadge: AutoBuyAlertBadge;
  subscriptionBadge: BadgeDescriptor;
  /** This node offers the BitCorn wallet. */
  dollarWallet: boolean;
  /** False only when the node says that it has none. */
  hasConnection: boolean;
}) {
  // Canonical operation names per decisions/2026-07-09-ui-vocabulary-canonical-terms.md
  // (Knot 2, updated: "Withdraw" = farmer Loop Out; "Top Up" = merchant Loop In).
  // No declared role: the menu asks for it (Ethan, 2026-12-28), and the
  // dashboard's connection tile keeps the way to Withdraw.
  const liquidity: NavItem =
    channelRole === "merchant" ? { to: "/refill", icon: "into", label: "Top Up" }
    : channelRole === "unknown" ? { to: SET_ROLE_PATH, icon: "person", label: "Set your role" }
    : { to: "/cashout", icon: "outOf", label: "Withdraw" };

  return (
    <Sidebar
      open={open}
      onClose={onClose}
      autoBuyBadge={autoBuyBadge}
      settingsBadge={<SubscriptionNavBadge badge={subscriptionBadge} />}
      first={{ to: "/dashboard", icon: "home", label: "My Dashboard" }}
      items={[
        DEPOSIT,
        // Always there, a lapsed member included: the page tells them why sending is
        // paused (Ethan, 2026-12-22). The menu gates nothing; the submit guard and
        // the Worker's full-scope gate do.
        { to: "/stablecoin", icon: "dollar", label: dollarWallet ? "Dollar wallet" : "Stablecoin" },
        { to: "/auto-buy", icon: "repeat", label: "Auto-Buy" },
        { to: "/charts", icon: "chart", label: "Charts" },
        { to: "/daybreak", icon: "sunrise", label: DAYBREAK_NAV_LABEL },
        { to: "/contacts", icon: "people", label: "Contacts" },
      ]}
      // R-140: optional, last, and shut until there is a connection.
      group={{
        label: "Lightning (optional)",
        shut: !hasConnection,
        items: [
          { to: "/channels", icon: "bolt", label: "Your connection" },
          liquidity,
          { to: "/payments", icon: "list", label: "My Payments" },
          { to: "/automatic-transfers", icon: "bothWays", label: "Automatic transfers" },
        ],
      }}
    />
  );
}

function MemberShell({ first }: { first: NodeInfo | null }) {
  const [node, setNode] = useState<NodeInfo | null>(first);
  const [menuOpen, setMenuOpen] = useState(false);
  const [channelRole, setChannelRole] = useState<string | null>(null);
  const [bitcornName, setBitcornName] = useState<string | null>(null);
  const autoBuyBadge = useAutoBuyBadge();
  const subStatus = useSubscriptionStatus();
  // Combine the tier signal with the auto-pay signal (active alert OR pending
  // price change), taking the higher severity (§7C). The badge also fires for
  // an opted-in member with a failed auto-pay or an unacknowledged price
  // change, even when their tier is healthy.
  const { cfg: autoPay } = useAutoPayConfig();
  const subscriptionBadge = combineBadges(settingsBadgeFor(subStatus), autoPayBadgeSeverity(autoPay));

  useEffect(() => {
    // The top bar shows the member's Bitcorn-level name, else the public alias
    // (D8 call 7). Read on mount and on "bitcorn:name-changed", which
    // BitcornNamePanel dispatches after a save — the name changes only through
    // this node's own Settings, so there is no poll. A failed read falls back
    // to the alias, silently: the top bar makes no claim about the name.
    const loadName = () => {
      api.getBitcornName()
        .then((n) => setBitcornName(n.bitcorn_name))
        .catch(() => setBitcornName(null));
    };
    loadName();
    window.addEventListener("bitcorn:name-changed", loadName);
    return () => window.removeEventListener("bitcorn:name-changed", loadName);
  }, []);

  useEffect(() => {
    const load = () => api.getNode().then(setNode).catch(() => {});
    load();
    const id = setInterval(load, 15_000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    // channelRole is polled every 15s AND refetched on a "bitcorn:role-changed" event
    // (dispatched by Settings after a role save). Without the poll, the sidebar would
    // show stale labels after role changes; without the event, it'd take up to 15s
    // to update after save.
    const loadRole = () => {
      api.getMemberLiquidityStatus()
        .then((s) => {
          // SH9: the declared role, which the API returns whether or not the
          // treasury channel is active (classification is null while it isn't).
          const r = s.channelRole ?? s.classification?.channelRole;
          if (r) setChannelRole(r);
        })
        .catch(() => {});
    };
    loadRole();
    const id = setInterval(loadRole, 15_000);
    const onRoleChanged = () => loadRole();
    window.addEventListener("bitcorn:role-changed", onRoleChanged);
    return () => {
      clearInterval(id);
      window.removeEventListener("bitcorn:role-changed", onRoleChanged);
    };
  }, []);

  // RailScope wraps the entire MemberShell so the wagmi WagmiProvider's
  // connection state survives leaving /stablecoin (where the wallet is
  // linked and signs settlements) and coming back. Without this, a
  // route-local RailScope would create a separate wagmi context and the
  // connection would have to round-trip through localStorage on every
  // navigation — a noticeable flicker. The treasury's AppShell does the
  // same.
  return (
    <RailScope>
      <div className="app-shell">
        <Topbar
          node={node}
          role="MEMBER"
          displayName={bitcornName}
          onMenuToggle={() => setMenuOpen((v) => !v)}
          menuMark={menuMarkFor(autoBuyBadge, subscriptionBadge)}
        />
        <div className={`sidebar-overlay ${menuOpen ? "visible" : ""}`} onClick={() => setMenuOpen(false)} />
        <CatchingUpProvider value={isCatchingUp(node, Date.now())}>
        <MemberSidebar
          open={menuOpen}
          onClose={() => setMenuOpen(false)}
          channelRole={channelRole}
          autoBuyBadge={autoBuyBadge}
          subscriptionBadge={subscriptionBadge}
          dollarWallet={node?.dollar_wallet === true}
          hasConnection={!((node && !node.membership_status) || node?.membership_status === "no_treasury_channel" || (node?.membership_status === "unsynced" && !node.has_treasury_channel))}
        />
        <PageFrame>
          <Routes>
            <Route path="/dashboard" element={<MemberDashboard />} />
            <Route path="/charts" element={<Charts />} />
            <Route path="/daybreak" element={<Daybreak />} />
            <Route path="/contacts" element={<Contacts />} />
            <Route path="/channels" element={<ChannelsPage />} />
            <Route path="/payments" element={<Payments title="My Payments" />} />
            <Route path="/auto-buy" element={<AutoBuy />} />
            <Route path="/deposit" element={<DepositBitcoin />} />
            <Route path="/cashout" element={<WithdrawBitcoin />} />
            <Route path="/refill" element={<RefillChannel />} />
            <Route path="/withdraw" element={<WithdrawBitcoin />} />
            <Route path="/automatic-transfers" element={<AutomaticTransfers />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/subscription/payments" element={<SubscriptionPayments />} />
            {/* Intentionally NOT gated: a lapsed member's page explains the lapse.
                Enforcement lives in the Worker's full-scope gate, not here. */}
            <Route path="/stablecoin" element={<Stablecoin />} />
            <Route path="*" element={<Navigate to="/dashboard" replace />} />
          </Routes>
        </PageFrame>
        </CatchingUpProvider>
      </div>
    </RailScope>
  );
}

// ─── Settings page ─────────────────────────────────────────────────────────

type ThemeChoice = "dark" | "light" | "system";

const TEXT_SCALE_PRESETS = [
  { value: "0.85", label: "Small" },
  { value: "1", label: "Default" },
  { value: "1.15", label: "Large" },
  { value: "1.3", label: "Extra Large" },
];

/**
 * The Settings membership section's hook (membership-gating B1): the element id
 * that /settings?focus=membership finds. Pinned by App.settingsMembershipFocus.test.tsx;
 * a Settings restructure keeps this id on the element wrapping SubscriptionPanel.
 */
const MEMBERSHIP_SECTION_ID = "settings-membership";

function SettingsPage({ isTreasury }: { isTreasury?: boolean }) {
  /** This node offers the BitCorn wallet: the page has another name in the menu then. */
  const [dollarWallet, setDollarWallet] = useState(false);
  const [searchParams] = useSearchParams();
  const { key: navigationKey } = useLocation();
  // ?focus=membership: once the panel has loaded, scroll its section into view
  // and move keyboard focus to its heading. No highlight. Runs once per mount.
  const focusMembership = searchParams.get("focus") === "membership";
  const membershipFocused = useRef(false);
  const focusMembershipSection = useCallback(() => {
    if (!focusMembership || membershipFocused.current) return;
    const section = document.getElementById(MEMBERSHIP_SECTION_ID);
    const heading = section?.querySelector<HTMLElement>("h2");
    if (!section || !heading) return;
    membershipFocused.current = true;
    section.scrollIntoView({ block: "start" });
    heading.focus({ preventScroll: true });
  }, [focusMembership]);
  // ?focus=other-ways (OTHER_WAYS_PATH): the pay window sends the member here for
  // the address and QR code, which stand in a closed row. It is opened, and
  // brought into view, at each press: the window can be opened on this page too.
  const membershipSection = useRef<HTMLDivElement>(null);
  const [membershipLoaded, setMembershipLoaded] = useState(false);
  const onMembershipLoaded = useCallback(() => {
    setMembershipLoaded(true);
    focusMembershipSection();
  }, [focusMembershipSection]);
  useLanding(membershipLoaded && searchParams.get("focus") === "other-ways" ? navigationKey : null, membershipSection, () => {
    const row = membershipSection.current?.querySelector<HTMLDetailsElement>("[data-row='other-ways']");
    if (!row) return membershipSection.current?.querySelector<HTMLElement>("h2");
    row.open = true;
    const address = row.querySelector<HTMLElement>(".sub-deposit") ?? row.querySelector("summary")!;
    address.tabIndex = -1; // to be focused by script
    return address;
  });
  const [theme, setTheme] = useState<ThemeChoice>(() => {
    const stored = localStorage.getItem("bitcorn_theme");
    if (stored === "light" || stored === "dark") return stored;
    return "system";
  });
  const [textScale, setTextScale] = useState(() => localStorage.getItem("bitcorn_text_scale") || "1");
  // app-update-notice B2: the version line under the heading, both shells. The
  // API decides whether a newer release exists (app_update_version).
  const [appVersion, setAppVersion] = useState<{ current: string | null; newer: string | null } | null>(null);
  useEffect(() => {
    let cancelled = false;
    api
      .getNode()
      .then((n) => {
        if (cancelled) return;
        setAppVersion({ current: n.app_version ?? null, newer: n.app_update_version ?? null });
        setDollarWallet(n.dollar_wallet === true);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  function changeTheme(value: ThemeChoice) {
    setTheme(value);
    if (value === "system") {
      localStorage.removeItem("bitcorn_theme");
      followSystemTheme();
    } else {
      localStorage.setItem("bitcorn_theme", value);
      document.documentElement.dataset.theme = value;
    }
  }

  function changeTextScale(value: string) {
    setTextScale(value);
    document.documentElement.style.setProperty("--text-scale", value);
    if (value === "1") {
      localStorage.removeItem("bitcorn_text_scale");
    } else {
      localStorage.setItem("bitcorn_text_scale", value);
    }
  }

  const options: { value: ThemeChoice; icon: string; label: string; desc: string }[] = [
    { value: "dark", icon: "◐", label: "Dark", desc: "Amber on black — the original" },
    { value: "light", icon: "○", label: "Light", desc: "Warm cream with amber accents" },
    { value: "system", icon: "◑", label: "System", desc: "Follow your OS preference" },
  ];

  const personal = (
    <>
      <div className="settings-section-label">Personal</div>

      {/* Bitcorn-level name — member-only; stored on this node and sent to
          BitCorn with each token refresh under its own signature (D8); NOT the
          LND alias. Directly above ProfilePanel, which its visibility line
          points to ("Your public alias, below, is published."). The dashboard's
          member-name prompt sends the farmer here, to /settings?focus=name,
          which lands focused on the field (App.settingsNameLink.test.tsx).
          Spec 2026-09-23-member-name-prompt §7.4. */}
      {!isTreasury && <BitcornNamePanel focusOnMount={searchParams.get("focus") === "name"} />}

      {/* Public alias (ProfilePanel) — member-only public Lightning alias.
          Identity reads ahead of appearance; mounted with !isTreasury
          (treasury sets BitCorn1 via Umbrel/lnd.conf, not here). See
          member-naming spec §6. */}
      {!isTreasury && <ProfilePanel />}

      {/* marginTop matches the inline-margin convention every other Settings
          panel uses (ChannelRole .panel.ops marginTop:12, dashboard panels
          marginTop:16); without it Appearance sat flush against ProfilePanel
          — the only adjacent-panel transition on the page with 0px gap. */}
      <div className="panel" style={{ marginTop: 16 }}>
        <div className="panel-header">
          <span className="panel-title" id="settings-appearance-title">Appearance</span>
        </div>
        <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {/* Theme: horizontal chips, a Choice; labels only, as before */}
          <Choice
            name="settings-theme"
            labelledBy="settings-appearance-title"
            value={theme}
            onChange={changeTheme}
            options={options.map((opt) => ({ value: opt.value, label: opt.label }))}
          />

          {/* Text size: slider only, no presets */}
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
              <span id="settings-text-size-label" style={{ fontSize: "0.875rem", fontWeight: 500 }}>Text Size</span>
              <span style={{ fontFamily: "var(--mono)", fontSize: "0.875rem", color: "var(--text-3)" }}>{Math.round(parseFloat(textScale) * 100)}%</span>
            </div>
            <input
              type="range" min="0.75" max="1.5" step="0.05" value={textScale}
              aria-labelledby="settings-text-size-label"
              aria-valuetext={`${Math.round(parseFloat(textScale) * 100)}%`}
              onChange={(e) => changeTextScale(e.target.value)}
              style={{ width: "100%", accentColor: "var(--text)" }}
            />
          </div>
        </div>
      </div>
    </>
  );

  const operations = (
    <>
      {/* Operations section — both roles have at least one operational panel,
          so the label is unconditional (member: Channel Role; treasury: Fee Policy + Capital Guardrails). */}
      <div className="settings-section-label ops">Operations</div>

      {!isTreasury && <ChannelRolePanel landing={searchParams.get("focus") === "role" ? navigationKey : null} />}

      {isTreasury && <FeePolicyPanel />}
      {isTreasury && <CapitalPolicyPanel />}
    </>
  );

  return (
    <div>
      <h1 style={{ marginBottom: 4 }}>Settings</h1>
      <p style={{ color: "var(--text-3)", fontSize: "0.875rem", marginBottom: 4 }}>
        Preferences for your BitCorn node
      </p>
      {/* The line is always there (a blank until the read lands, or on a local
          build with no version), so the page below does not move. */}
      <p style={{ color: "var(--text-3)", fontSize: "0.875rem", marginBottom: 16 }}>
        {appVersion?.current
          ? `BitCorn Lightning ${appVersion.current}` +
            (appVersion.newer ? ` · ${appVersion.newer} is available in your Umbrel's App Store` : "")
          : "\u00a0"}
      </p>

      <div className="settings-cols">
      <div className="fade-in">
      {/* Subscription panel — member nodes only. Treasury doesn't
          subscribe to itself; its own /api/subscription/status returns
          Case E (no_channel to self), which would render a misleading
          state. The treasury operator inspects subscription state via
          the admin debug path (Stage 5b admin view). The wrapper carries
          the ?focus=membership hook (MEMBERSHIP_SECTION_ID, above). */}
      {!isTreasury && (
        <div id={MEMBERSHIP_SECTION_ID} ref={membershipSection}>
          <SubscriptionPanel onLoaded={onMembershipLoaded} />
        </div>
      )}

      {/* Stablecoin Wallet — a POINTER now. The registration panel itself moved
          to pages/Stablecoin.tsx, where the wallet is actually used; this stays
          because Settings is where a farmer looks for account setup, and because
          every member who read the v1.18.0 release notes was told to register a
          wallet on the Stablecoin page. Landing on nothing here would read as a
          missing feature.

          Member shell only (`!isTreasury`): the treasury has its own Stablecoin
          page (since 2026-12-21) and never had wallet setup here, so it has no
          moved panel to point to. */}
      {!isTreasury && (
        <div className="panel" style={{ marginTop: 16 }}>
          <div className="panel-header">
            <span className="panel-title">{dollarWallet ? "Dollar wallet" : "Stablecoin Wallet"}</span>
          </div>
          <div className="panel-body">
            <p style={{ color: "var(--text-2)", fontSize: "0.875rem", marginBottom: 12 }}>
              {dollarWallet
                ? "Your wallet for paying and getting paid in dollars has its own page."
                : "Wallet setup now lives on the Stablecoin page, alongside the settlements it's used for — connect, replace, or disconnect your BASE wallet there."}
            </p>
            <Link to="/stablecoin" className="btn btn-outline btn-sm">
              {dollarWallet ? "Go to Dollar wallet" : "Go to Stablecoin"}
            </Link>
          </div>
        </div>
      )}

        {isTreasury ? personal : null}
      </div>
      <div className="fade-in">
        {isTreasury ? null : personal}
        {operations}
      </div>
      </div>
    </div>
  );
}

// ─── Capital Policy Panel (treasury settings) ─────────────────────────────

type PolicyField = {
  key: string;
  label: string;
  unit: string;
  help: string;
  min?: number;
  step?: number;
};

const POLICY_FIELDS: PolicyField[] = [
  { key: "min_onchain_reserve_sats", label: "Min On-Chain Reserve", unit: "sats", help: "Minimum sats kept on-chain after channel opens", min: 0, step: 10000 },
  { key: "max_deploy_ratio_ppm", label: "Max Deploy Ratio", unit: "%", help: "The most of your bitcoin, wallet and channels together, that may be in channels" },
  { key: "max_peer_capacity_sats", label: "Max Per-Peer Capacity", unit: "sats", help: "Maximum total channel capacity to a single peer", min: 100000, step: 100000 },
  { key: "max_pending_opens", label: "Max Pending Opens", unit: "channels", help: "Maximum simultaneous channel opens in flight", min: 1, step: 1 },
  { key: "peer_cooldown_minutes", label: "Peer Cooldown", unit: "minutes", help: "Minimum wait between channel opens to the same peer", min: 0, step: 10 },
  { key: "max_expansions_per_day", label: "Max Opens Per Day", unit: "channels", help: "Maximum channel opens in a 24h window", min: 1, step: 1 },
  { key: "max_daily_deploy_sats", label: "Max Daily Deploy", unit: "sats", help: "Maximum sats deployed into channels per day", min: 100000, step: 100000 },
  { key: "max_daily_loss_sats", label: "Max Daily Loss", unit: "sats", help: "The most to spend in 24 hours on swap fees and on opening and closing channels. A swap, an open or a close that would reach it is refused", min: 0, step: 1000 },
];

// ─── PolicyCard ─────────────────────────────────────────────────
// Dual-mode card used in FeePolicyPanel + CapitalPolicyPanel.
// Read mode: large mono value with unit + interactive caret.
// Edit mode: text input with inline-numeric comma formatting, matches
// the existing pattern in CapitalPolicyPanel.

type PolicyCardProps = {
  id: string;
  label: string;
  meta: string;
  value: number;
  unit: string;
  inputWidth?: number;
  isEditing: boolean;
  isFocused: boolean;
  onEditRequest: (id: string) => void;
  onValueChange: (id: string, next: number) => void;
  /** Only for a card that counts in sats: the dollars typed into it, and what to do with them. */
  sats?: { dollars: string | undefined; onDollars: (id: string, typed: string | undefined) => void; usdPerBtc: number | null };
  /** Only for a share, stored in ppm and shown in percent: what is typed stands as typed ("62." on the way to 62.5). */
  percent?: { typed: string | null; onTyped: (id: string, typed: string) => void; like: string };
  /** Only for a card that takes a whole number: what is typed stands as typed while it isn't one. */
  whole?: { typed: string | undefined; onTyped: (id: string, typed: string | undefined) => void };
};

/** Null when it isn't a whole number. Commas only between thousands: "5,5" is no 55. An emptied box is 0. */
function wholeNumber(typed: string): number | null {
  const bare = typed.trim();
  return /^(\d*|\d{1,3}(,\d{3})+)$/.test(bare) ? Number(bare.replace(/,/g, "")) : null;
}

function PolicyCard({
  id, label, meta, value, unit, inputWidth = 150,
  isEditing, isFocused, onEditRequest, onValueChange, sats, percent, whole,
}: PolicyCardProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isEditing && isFocused && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isEditing, isFocused]);

  if (isEditing) {
    return (
      <div className={`policy-card editing${isFocused ? " focus" : ""}`}>
        <div>
          <div className="policy-card-label">{label}</div>
          <div className="policy-card-meta">{meta}</div>
        </div>
        <div className="policy-card-edit">
          <input
            aria-label={label}
            ref={inputRef}
            type="text"
            inputMode={percent ? "decimal" : "numeric"}
            value={percent ? percent.typed ?? percentText(value) : whole ? whole.typed ?? String(value) : sats?.dollars ?? (value > 0 ? value.toLocaleString() : "0")}
            onChange={(e) => {
              if (percent) return percent.onTyped(id, e.target.value);
              if (whole) {
                const n = wholeNumber(e.target.value);
                whole.onTyped(id, n === null ? e.target.value : undefined);
                if (n !== null) onValueChange(id, n);
                return;
              }
              const dollars = sats !== undefined && meansDollars(e.target.value);
              sats?.onDollars(id, dollars ? e.target.value : undefined);
              if (dollars) return;
              const raw = e.target.value.replace(/[^0-9]/g, "");
              onValueChange(id, raw === "" ? 0 : Number(raw));
            }}
            style={{ width: inputWidth }}
          />
          <span className="unit">{unit}</span>
        </div>
        {sats?.dollars !== undefined && (
          <div style={{ gridColumn: "1 / -1" }}><NotSats typed={sats.dollars} usdPerBtc={sats.usdPerBtc} /></div>
        )}
        {percent?.typed != null && ppmFromPercent(percent.typed) === null && (
          <div className="not-sats" role="alert" style={{ gridColumn: "1 / -1" }}>Type a percentage from 0 to 100, like {percent.like}.</div>
        )}
        {whole?.typed !== undefined && (
          <div className="not-sats" role="alert" style={{ gridColumn: "1 / -1" }}>Type a whole number, like 12.</div>
        )}
      </div>
    );
  }

  return (
    <button
      type="button"
      className="policy-card"
      onClick={() => onEditRequest(id)}
      aria-label={`Edit ${label}`}
    >
      <div>
        <div className="policy-card-label">{label}</div>
        <div className="policy-card-meta">{meta}</div>
      </div>
      <div className="policy-card-value">
        {percent ? percentText(value) : value.toLocaleString()}
        <span className="unit">{unit}</span>
        <span className="policy-card-caret">›</span>
      </div>
    </button>
  );
}

function FeePolicyPanel() {
  const [baseFee, setBaseFee] = useState(1000); // msat
  const [feeRate, setFeeRate] = useState(500); // ppm
  // The rate as it is typed, in percent. What can't be read as one isn't saved.
  const [rateTyped, setRateTyped] = useState<string | null>(null);
  // The fixed amount as it is typed, while it isn't a whole number. It isn't saved either.
  const [baseTyped, setBaseTyped] = useState<string | undefined>();
  const unreadable = baseTyped !== undefined || (rateTyped !== null && ppmFromPercent(rateTyped) === null);
  const [loadedBaseFee, setLoadedBaseFee] = useState(1000);
  const [loadedFeeRate, setLoadedFeeRate] = useState(500);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isEditing, setIsEditing] = useState(false);
  // The last save didn't reach every channel: the same numbers may be saved again.
  const [behind, setBehind] = useState(false);
  const [focusedField, setFocusedField] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api.getFeePolicy()
      .then((p) => {
        setBaseFee(p.base_fee_msat); setFeeRate(p.fee_rate_ppm);
        setLoadedBaseFee(p.base_fee_msat); setLoadedFeeRate(p.fee_rate_ppm);
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  }, []);

  const dirtyCount =
    (baseFee !== loadedBaseFee ? 1 : 0) + (feeRate !== loadedFeeRate ? 1 : 0);

  function startEdit(fieldId: string) {
    setFocusedField(fieldId);
    setIsEditing(true);
    setSaved(false);
  }

  function cancelEdit() {
    setBaseFee(loadedBaseFee); setBaseTyped(undefined);
    setFeeRate(loadedFeeRate); setRateTyped(null);
    setIsEditing(false);
    setFocusedField(null);
    setError(null);
  }

  function handleRate(typed: string) {
    setRateTyped(typed);
    const ppm = ppmFromPercent(typed);
    if (ppm !== null) setFeeRate(ppm);
  }

  async function handleSave() {
    if (unreadable) return;
    setSaving(true); setError(null); setSaved(false);
    try {
      const resp = await api.setFeePolicy(baseFee, feeRate);
      const { base_fee_msat: newBase, fee_rate_ppm: newRate } = resp.policy;
      setBaseFee(newBase); setFeeRate(newRate); setRateTyped(null);
      setLoadedBaseFee(newBase); setLoadedFeeRate(newRate);
      setIsEditing(false); setFocusedField(null);
      const n = resp.not_applied.length;
      setBehind(n > 0);
      if (n > 0) {
        setError(
          `Saved, but ${n} of your channels still ${n === 1 ? "has its" : "have their"} old fee, because your node couldn't ` +
          `read or change ${n === 1 ? "it" : "them"}. To try again, press Edit, then Save Changes.`,
        );
        return;
      }
      setSaved(true);
      setTimeout(() => setSaved(false), 3000);
    } catch (e: any) { setBehind(true); setError(e.message ?? "Failed to save"); }
    finally { setSaving(false); }
  }

  // Keep a ref in sync with `saving` so the Esc handler sees the current value
  // across its lifetime without re-binding the listener on every save state change.
  const savingRef = useRef(saving);
  useEffect(() => { savingRef.current = saving; }, [saving]);

  // Esc-to-cancel while editing (skipped during an in-flight save)
  useEffect(() => {
    if (!isEditing) return;
    const el = panelRef.current;
    if (!el) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !savingRef.current) {
        e.preventDefault();
        cancelEdit();
      }
    };
    el.addEventListener("keydown", handler);
    return () => el.removeEventListener("keydown", handler);
    // cancelEdit is intentionally omitted — loadedBaseFee/loadedFeeRate don't
    // mutate during edit mode, so the captured closure is safe.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEditing]);

  // Example fee for 100k payment
  const examplePayment = 100_000;
  const exampleFee = Math.round(baseFee / 1000) + Math.round(examplePayment * feeRate / 1_000_000);
  const pctDisplay = percentText(feeRate);

  return (
    <div ref={panelRef} className="panel ops" style={{ marginTop: 12 }}>
      <div className="panel-header">
        <span className="panel-title">
          Routing Fee Policy
          {isEditing && (
            <span style={{ marginLeft: 8, fontFamily: "var(--mono)", fontSize: "0.875rem", color: "var(--text-2)", textTransform: "none" }}>
              · editing
            </span>
          )}
        </span>
        {saved && <span style={{ fontFamily: "var(--mono)", fontSize: "0.875rem", color: "var(--green)" }}>✓ Applied</span>}
        {!saved && isEditing && dirtyCount > 0 && (
          <span aria-live="polite" style={{ fontFamily: "var(--mono)", fontSize: "0.875rem", color: "var(--text-3)" }}>
            {dirtyCount} unsaved
          </span>
        )}
        {!saved && !isEditing && !loading && (
          <button
            className="btn btn-sm btn-outline"
            onClick={() => startEdit("base_fee_msat")}
          >
            Edit
          </button>
        )}
      </div>
      <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {loading ? (
          <div className="loading-shimmer" style={{ height: 60, borderRadius: 6 }} />
        ) : (
          <>
            <p className="text-dim" style={{ fontSize: "0.875rem", margin: 0 }}>
              Fee charged on every payment routed through your channels. Applied to all channels.
            </p>

            <PolicyCard
              id="base_fee_msat"
              label="Base Fee"
              meta="Flat fee per routed payment"
              value={baseFee}
              unit="msat"
              isEditing={isEditing}
              isFocused={focusedField === "base_fee_msat"}
              onEditRequest={startEdit}
              onValueChange={(_id, v) => setBaseFee(v)}
              whole={{ typed: baseTyped, onTyped: (_id, typed) => setBaseTyped(typed) }}
            />
            <PolicyCard
              id="fee_rate_ppm"
              label="Fee Rate"
              meta="The share you earn of every payment that passes through your channels"
              value={feeRate}
              unit="%"
              isEditing={isEditing}
              isFocused={focusedField === "fee_rate_ppm"}
              onEditRequest={startEdit}
              onValueChange={(_id, v) => setFeeRate(v)}
              percent={{ typed: rateTyped, onTyped: (_id, typed) => handleRate(typed), like: "0.05" }}
            />

            <div style={{ padding: "8px 12px", background: "var(--bg-1)", borderRadius: 6, fontSize: "0.875rem", color: "var(--text-2)" }}>
              Example: a {examplePayment.toLocaleString()} sat payment would cost the sender <strong>{exampleFee.toLocaleString()} sats</strong> in routing fees ({pctDisplay}% + {Math.round(baseFee / 1000)} sat base).
            </div>

            {error && <div style={{ color: "var(--red)", fontSize: "0.875rem" }}>{error}</div>}

            {isEditing && (
              <div className="policy-action-row">
                <button className="btn btn-ghost btn-sm" onClick={cancelEdit} disabled={saving}>Cancel</button>
                <button className="btn btn-primary btn-sm" onClick={handleSave} disabled={saving || unreadable || (dirtyCount === 0 && !behind)}>
                  {saving ? "Applying..." : "Save Changes"}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function CapitalPolicyPanel() {
  const [policy, setPolicy] = useState<Record<string, number> | null>(null);
  const [loadedPolicy, setLoadedPolicy] = useState<Record<string, number> | null>(null);
  // What can't be read as a limit: dollars in one in sats, "5.5" in a whole number. The limit itself stays what it was, and nothing is saved meanwhile.
  const [unread, setUnread] = useState<Record<string, string | undefined>>({});
  // The share as it is typed, in percent. What can't be read as one isn't saved either.
  const [share, setShare] = useState<string | null>(null);
  const unreadable = Object.values(unread).some((typed) => typed !== undefined) || (share !== null && ppmFromPercent(share) === null);
  const usdPerBtc = usableUsd(useNodeRate().rate);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isEditing, setIsEditing] = useState(false);
  const [focusedField, setFocusedField] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api.getCapitalPolicy()
      .then((p) => {
        const rec = p as unknown as Record<string, number>;
        setPolicy(rec); setLoadedPolicy(rec);
        setLoading(false);
      })
      .catch((e: Error) => { setError(e.message); setLoading(false); });
  }, []);

  const dirtyCount = policy && loadedPolicy
    ? POLICY_FIELDS.reduce((n, f) => n + ((policy[f.key] ?? 0) !== (loadedPolicy[f.key] ?? 0) ? 1 : 0), 0)
    : 0;

  function startEdit(fieldId: string) {
    setFocusedField(fieldId);
    setIsEditing(true);
    setSaved(false);
  }

  function cancelEdit() {
    if (loadedPolicy) setPolicy(loadedPolicy);
    setUnread({}); setShare(null);
    setIsEditing(false); setFocusedField(null); setError(null);
  }

  function handleChange(key: string, value: number) {
    if (!policy) return;
    setPolicy({ ...policy, [key]: value });
    setSaved(false);
  }

  const handleUnread = (key: string, typed: string | undefined) => setUnread((u) => ({ ...u, [key]: typed }));

  function handleShare(key: string, typed: string) {
    setShare(typed);
    const ppm = ppmFromPercent(typed);
    if (ppm !== null) handleChange(key, ppm);
  }

  async function handleSave() {
    if (!policy || unreadable) return;
    setSaving(true); setError(null); setSaved(false);
    try {
      const updated = await api.setCapitalPolicy(policy as any);
      const rec = updated as unknown as Record<string, number>;
      setPolicy(rec); setLoadedPolicy(rec); setShare(null);
      setIsEditing(false); setFocusedField(null); setSaved(true);
      setTimeout(() => setSaved(false), 3000);
    } catch (e: any) {
      setError(e.message ?? "Failed to save");
    } finally {
      setSaving(false);
    }
  }

  // Keep a ref in sync with `saving` so the Esc handler sees the current value
  // without re-binding the listener on every save state change.
  const savingRef = useRef(saving);
  useEffect(() => { savingRef.current = saving; }, [saving]);

  // Esc-to-cancel while editing (skipped during an in-flight save)
  useEffect(() => {
    if (!isEditing) return;
    const el = panelRef.current;
    if (!el) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !savingRef.current) {
        e.preventDefault();
        cancelEdit();
      }
    };
    el.addEventListener("keydown", handler);
    return () => el.removeEventListener("keydown", handler);
    // cancelEdit is intentionally omitted — loadedPolicy doesn't mutate
    // during edit mode, so the captured closure is safe.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEditing]);

  return (
    <div ref={panelRef} className="panel ops" style={{ marginTop: 12 }}>
      <div className="panel-header">
        <span className="panel-title">
          Capital Guardrails
          {isEditing && (
            <span style={{ marginLeft: 8, fontFamily: "var(--mono)", fontSize: "0.875rem", color: "var(--text-2)", textTransform: "none" }}>
              · editing
            </span>
          )}
        </span>
        {saved && <span style={{ fontFamily: "var(--mono)", fontSize: "0.875rem", color: "var(--green)" }}>✓ Saved</span>}
        {!saved && isEditing && dirtyCount > 0 && (
          <span aria-live="polite" style={{ fontFamily: "var(--mono)", fontSize: "0.875rem", color: "var(--text-3)" }}>
            {dirtyCount} unsaved
          </span>
        )}
        {!saved && !isEditing && !loading && policy && (
          <button
            className="btn btn-sm btn-outline"
            onClick={() => startEdit(POLICY_FIELDS[0].key)}
          >
            Edit
          </button>
        )}
      </div>
      <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {loading ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {[1, 2, 3, 4].map((i) => (
              <div key={i} className="loading-shimmer" style={{ height: 48, borderRadius: 6 }} />
            ))}
          </div>
        ) : error && !policy ? (
          <div style={{ color: "var(--red)", fontSize: "0.875rem" }}>{error}</div>
        ) : policy ? (
          <>
            <p className="text-dim" style={{ fontSize: "0.875rem", lineHeight: 1.5, margin: 0, marginBottom: 2 }}>
              Enforced before every channel open.
            </p>

            {POLICY_FIELDS.map((f) => (
              <PolicyCard
                key={f.key}
                id={f.key}
                label={f.label}
                meta={f.help}
                value={policy[f.key] ?? 0}
                unit={f.unit}
                inputWidth={150}
                isEditing={isEditing}
                isFocused={focusedField === f.key}
                onEditRequest={startEdit}
                onValueChange={handleChange}
                sats={f.unit === "sats" ? { dollars: unread[f.key], onDollars: handleUnread, usdPerBtc } : undefined}
                percent={f.unit === "%" ? { typed: share, onTyped: handleShare, like: "62.5" } : undefined}
                whole={f.unit === "channels" || f.unit === "minutes" ? { typed: unread[f.key], onTyped: handleUnread } : undefined}
              />
            ))}

            {error && <div style={{ color: "var(--red)", fontSize: "0.875rem" }}>{error}</div>}

            {isEditing && (
              <div className="policy-action-row">
                <button className="btn btn-ghost btn-sm" onClick={cancelEdit} disabled={saving}>Cancel</button>
                <button className="btn btn-primary btn-sm" onClick={handleSave} disabled={saving || dirtyCount === 0 || unreadable}>
                  {saving ? "Saving..." : "Save Changes"}
                </button>
              </div>
            )}
          </>
        ) : null}
      </div>
    </div>
  );
}

// ─── Page stubs ────────────────────────────────────────────────────────────

// ─── Capacity classification ──────────────────────────────────────────────
// Treasury channels carry all member traffic (forced routing), need more capacity.
// External peers are supplementary routing — lower thresholds.

const TREASURY_PUBKEY = "02b759b1552f6471599420c9aa8b7fb52c0a343ecc8a06157b452b5a3b107a1bca";

type CapacityStatus = "undersized" | "adequate" | "large";

function classifyCapacity(capacitySat: number, isTreasury: boolean): CapacityStatus {
  if (isTreasury) {
    if (capacitySat < 2_000_000) return "undersized";
    if (capacitySat < 10_000_000) return "adequate";
    return "large";
  }
  if (capacitySat < 1_000_000) return "undersized";
  if (capacitySat < 5_000_000) return "adequate";
  return "large";
}

function recommendedUpgradeSize(capacitySat: number, isTreasury: boolean): number {
  if (isTreasury) {
    if (capacitySat < 2_000_000) return 5_000_000;
    return 10_000_000;
  }
  if (capacitySat < 1_000_000) return 1_000_000;
  return 5_000_000;
}

function ChannelsPage() {
  const navigate = useNavigate();
  const [channels, setChannels] = useState<
    Array<{
      channel_id: string;
      peer_pubkey: string;
      capacity_sat: number;
      local_balance_sat: number;
      remote_balance_sat: number;
      active: number;
      is_initiator?: number | null;
    }>
  >([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [expandedHint, setExpandedHint] = useState<string | null>(null);
  const [nodeRole, setNodeRole] = useState<string | null>(null);
  const [closingChannel, setClosingChannel] = useState<string | null>(null);
  // openedAtMs: when the dialog opened, so only an answer fetched since is frozen.
  const [closeConfirm, setCloseConfirm] = useState<{ channelId: string; peerName: string; capacity: number; openedAtMs: number; opener: number | null } | null>(null);
  // The operator's word that the other side agreed to pay the closing fee.
  const [closeAgreed, setCloseAgreed] = useState(false);
  // Typed challenge for the close. The existing dialog already carries the peer,
  // capacity and fee-rate picker, so only this gate was missing — and the
  // challenge logic is shared with the generic modal rather than re-derived.
  const [closeTyped, setCloseTyped] = useState("");
  // fee-estimates: the option is held by KEY (F3); its rate is live and is a
  // proposal to the peer (R2). The estimate is fetched while the dialog is open.
  const [closeFeeKey, setCloseFeeKey] = useState<FeeOptionKey>(DEFAULT_FEE_OPTION);
  // With no estimate, the operator types a rate. Once they did, a late estimate
  // doesn't take its place: the rate typed is the rate sent.
  const [closeRateText, setCloseRateText] = useState("");
  const [closeNotice, setCloseNotice] = useState<string | null>(null);
  const closeFees = useFeeEstimates({ enabled: closeConfirm != null });
  // The figure is FROZEN when the dialog opens, like the modal's summary (Ethan,
  // 2026-11-18): the 5-min refresh does not move it; only the 10-min rule at
  // confirm replaces it (refresh, re-show, ask again). What is frozen is the
  // first answer fetched since this opening, never a previous opening's. With
  // no figure (unavailable) there is nothing to freeze: the dialog follows the
  // live read, so a later answer can still arrive.
  const [closeFrozen, setCloseFrozen] = useState<{ estimates: FeeEstimates; fetchedAtMs: number } | null>(null);
  const closeFresh = closeConfirm != null && closeFees.fetchedAtMs != null && closeFees.fetchedAtMs >= closeConfirm.openedAtMs;
  const closeShown = closeRateText !== "" ? null : closeFrozen
    ?? (closeFresh && closeFees.status === "ready" && closeFees.estimates
      ? { estimates: closeFees.estimates, fetchedAtMs: closeFees.fetchedAtMs! }
      : null);
  useEffect(() => {
    if (closeConfirm && !closeFrozen && closeShown) setCloseFrozen(closeShown);
  }, [closeConfirm, closeFrozen, closeShown]);
  const closeStatus = closeShown ? "ready" : closeRateText !== "" ? "unavailable" : closeFresh ? closeFees.status : "loading";
  const closeOptions = feeOptions(closeShown?.estimates ?? null);
  const closeOption = closeOptions?.find((o) => o.key === closeFeeKey) ?? null;
  const closeSelected = closeOption ? chosenOption(closeOption) : typedFee(closeRateText);
  const closeFeeBlocked: string | null =
    closeStatus === "loading" ? null
    : !closeSelected ? FEE_COPY.unavailable
    : closeShown && closeOption && isAboveCeiling(closeShown.estimates, closeOption) ? FEE_COPY.aboveCeiling(closeShown.estimates.ceiling_sat_per_vbyte)
    : null;
  function resetCloseDialog() {
    setCloseConfirm(null);
    setCloseFrozen(null);
    setCloseFeeKey(DEFAULT_FEE_OPTION); // F3: the reset is to Economy, the key
    setCloseRateText("");
    setCloseTyped("");
    setCloseNotice(null);
    setCloseAgreed(false);
  }
  const [closeError, setCloseError] = useState<string | null>(null);
  const [closeResult, setCloseResult] = useState<{ channelId: string; txid: string | null } | null>(null);
  const [closingPubkeys, setClosingPubkeys] = useState<Set<string>>(new Set());

  // Drive-mode P3 (R40(2)): on a MEMBER's page, the hub channel is measured
  // against the one formula's live minimum for the member's strategy, not a
  // fixed 2,000,000 with 5,000,000 recommended. The treasury's branch is
  // unchanged. null: no figure (no rate yet) — no size claim.
  const [memberMinimum, setMemberMinimum] = useState<number | null>(null);
  // The connection the advisor tells a farmer to withdraw from now, so this
  // card and the dashboard's advice say the same. null: none, or not known.
  const [withdrawFromId, setWithdrawFromId] = useState<string | null>(null);
  // The treasury's fee pickers show each fee in dollars over sats (Ethan's
  // ruling "fix the five" item 5, 2026-11-16). undefined while it loads; null
  // when the read failed — both show sats alone. Display only.
  const [feeRateInfo, setFeeRateInfo] = useState<ExchangeRate | null | undefined>(undefined);
  const closePays = closeConfirm && closePayer({
    opener: closeConfirm.opener,
    name: closeConfirm.peerName,
    sats: closeSelected?.cost_sats.close ?? null,
    usdPerBtc: usableUsd(feeRateInfo),
  });
  const closeMayGo = closePays?.payer === "us" || (closePays?.payer === "them" && closeAgreed);
  useEffect(() => {
    if (nodeRole !== "treasury") return;
    api.getExchangeRate().then(setFeeRateInfo).catch(() => setFeeRateInfo(null));
  }, [nodeRole]);

  useEffect(() => {
    if (nodeRole !== "member") return;
    transfersApi.getTransferSettings()
      .then((r) => setMemberMinimum(r.member[r.settings.strategy === "open" ? "open" : "save"]?.sats ?? null))
      .catch(() => setMemberMinimum(null));
    api.getMemberLiquidityStatus()
      .then((s) => setWithdrawFromId(s.recommendation?.withdrawNow ? s.classification?.channelId ?? null : null))
      .catch(() => setWithdrawFromId(null));
  }, [nodeRole]);

  useEffect(() => {
    api.getNode().then((n) => setNodeRole(n.node_role)).catch(() => {});
    Promise.all([
      api.getChannels(),
      api.getContacts("named").catch(() => [] as Contact[]),
      api.getPendingChannels().catch(() => [] as PendingChannel[]),
    ]).then(([ch, ct, pend]) => {
      setChannels(ch);
      setContacts(ct);
      setClosingPubkeys(new Set(pend.filter((p: PendingChannel) => p.status === "closing").map((p: PendingChannel) => p.peer_pubkey)));
      setLoadError(null);
      setLoading(false);
    }).catch((e: any) => {
      // U24 H3: a failed channels fetch must not render as "No channels
      // found." — capture it for the error branch below.
      setLoadError(e?.detail ?? e?.message ?? "fetch failed");
      setLoading(false);
    });
  }, []);

  function refreshChannels() {
    Promise.all([
      api.getChannels(),
      api.getContacts("named").catch(() => [] as Contact[]),
      api.getPendingChannels().catch(() => [] as PendingChannel[]),
    ]).then(([ch, ct, pend]) => {
      setChannels(ch); setContacts(ct);
      setClosingPubkeys(new Set(pend.filter((p: PendingChannel) => p.status === "closing").map((p: PendingChannel) => p.peer_pubkey)));
      setLoadError(null);
    }).catch((e: any) => setLoadError(e?.detail ?? e?.message ?? "fetch failed"));
  }

  async function handleCloseChannel() {
    if (!closeConfirm || !closeSelected || closeFeeBlocked || !closeMayGo) return;
    // O6 / P18: the shown estimate is over 10 min old (since the dialog fetched
    // it). Refresh, re-show, ask again: clear the typed word, send nothing.
    if (closeShown && isStaleAtConfirm(closeShown.fetchedAtMs, Date.now())) {
      const next = await closeFees.refresh();
      setCloseFrozen(next.estimates ? { estimates: next.estimates, fetchedAtMs: next.fetchedAtMs } : null);
      setCloseTyped("");
      setCloseNotice(FEE_COPY.refreshed);
      return;
    }
    setClosingChannel(closeConfirm.channelId);
    setCloseError(null);
    const channelId = closeConfirm.channelId;
    const feeRate = closeSelected.rate; // the rate shown, proposed to the peer
    const agreed = closePays?.payer === "them";
    resetCloseDialog();
    try {
      const res = await api.treasuryCloseChannel({ channel_id: channelId, fee_rate: feeRate, started_from: "channel_list", ...(agreed ? { member_agreed: true as const } : {}) });
      setCloseResult({ channelId, txid: res.closing_txid });
      setTimeout(refreshChannels, 3000);
    } catch (e: any) {
      // A 409 here means this dashboard and the API disagree about the action;
      // classifyConfirmError supplies wording that does not invite a retry.
      const cf = classifyConfirmError(e);
      // LND refused the proposed rate as below this node's relay floor (D6
      // ruling, extended to the close by Ethan, 2026-11-18).
      if (!cf && e?.code === "fee_rate_below_network_minimum") { setCloseError(FEE_COPY.tooLowForNetwork); return; }
      if (e?.code === "member_agreement_required") { setCloseError(e.detail); return; }
      setCloseError(cf ? cf.title + " \u2014 " + cf.detail : (e.message ?? "Failed to close channel"));
    } finally {
      setClosingChannel(null);
    }
  }

  return (
    <div>
      {/* Close channel confirmation dialog */}
      {closeConfirm && (
        <div className="dialog-overlay">
          <div className="dialog-card">
            <div className="dialog-title">Close Channel?</div>
            <div className="dialog-body">
              This will cooperatively close the channel to <strong className="ident">{closeConfirm.peerName}</strong> ({closeConfirm.capacity.toLocaleString()} sats).
              Funds will return to your on-chain wallet after confirmation. This cannot be undone.
            </div>
            <div style={{ marginTop: 14 }}>
              <div id="close-fee-rate-label" style={{ fontSize: "0.875rem", fontFamily: "var(--mono)", color: "var(--text-3)", marginBottom: 6 }}>
                {FEE_COPY.closeRateHeading}
              </div>
              {/* fee-estimates: live options, held by key (F3). A cooperative
                  close's rate is a PROPOSAL to the peer (R2): the heading says so,
                  and closePayer's line below the cards says that the final fee
                  is often more (Ethan, 2026-12-28; it stood in each card). The
                  cost is rate × 192 vB (P14). No estimate → no figure, Close blocked (O7); above
                  200 sat/vB → the figure, disabled, with the reason (P15). */}
              {closeOptions && closeShown ? (
                <Choice<FeeOptionKey>
                  name="close-fee-rate"
                  labelledBy="close-fee-rate-label"
                  value={closeFeeKey}
                  onChange={(key) => setCloseFeeKey(key)}
                  options={closeOptions.map((opt) => ({
                    value: opt.key,
                    label: FEE_OPTION_LABEL[opt.key],
                    description: `~${opt.rate} sat/vB`,
                    meta: timeText(opt),
                    cost: <FeeCost sats={opt.cost_sats.close} rate={feeRateInfo} />,
                    disabled: isAboveCeiling(closeShown.estimates, opt),
                    disabledReason: FEE_COPY.aboveCeiling(closeShown.estimates.ceiling_sat_per_vbyte),
                  }))}
                />
              ) : closeStatus === "unavailable" ? (
                <TypedFeeRate id="close-fee-typed" value={closeRateText} onChange={setCloseRateText} act="close" rate={feeRateInfo} />
              ) : null}
              {/* The costs above are in sats alone: say why, once. */}
              {closeOptions && closeShown && <NoRateNote rate={feeRateInfo} />}
              {(() => {
                const age = shownDataAgeMinutes(closeShown?.estimates ?? null, closeShown?.fetchedAtMs ?? null, Date.now());
                return age != null ? <div className="fee-data-age" style={{ fontSize: "0.875rem", color: "var(--text-3)", marginTop: 6 }}>{FEE_COPY.dataAge(age)}</div> : null;
              })()}
              {closeSelected && (
                <div className="close-fee-summary" style={{ fontSize: "0.875rem", marginTop: 8 }}>
                  {/* CONFIRM-RULING: the confirm summary's live-rate row. */}
                  {summarizeCloseChannel({ channelId: closeConfirm.channelId, fee: closeSelected })
                    .rows.filter((r) => r.label === "Fee rate proposed")
                    .map((r) => <span key={r.label}>{r.label}: {r.value}</span>)}
                </div>
              )}
              {closePays && <div className="close-fee-payer" style={{ fontSize: "0.875rem", marginTop: 8 }}>{closePays.text}</div>}
              {closePays?.payer === "them" && (
                <label className="close-fee-agreed" style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: "0.875rem", marginTop: 8 }}>
                  <input type="checkbox" checked={closeAgreed} onChange={(e) => setCloseAgreed(e.target.checked)} />
                  <span>{FEE_COPY.closeAgreed(closeConfirm.peerName)}</span>
                </label>
              )}
              {closeFeeBlocked && closeFeeBlocked !== FEE_COPY.unavailable && (
                <div style={{ color: "var(--red)", fontSize: "0.875rem", marginTop: 6 }}>{closeFeeBlocked}</div>
              )}
              {closeNotice && <div role="status" className="close-fee-notice" style={{ fontSize: "0.875rem", marginTop: 6 }}>{closeNotice}</div>}
            </div>
            <div style={{ marginTop: 14 }}>
              <label htmlFor="close-channel-challenge" style={{ display: "block", marginBottom: 6, fontSize: "0.875rem" }}>
                {challengePrompt(summarizeCloseChannel({ channelId: closeConfirm.channelId }).challenge)}
              </label>
              <input
                id="close-channel-challenge"
                className="form-input action-confirm-input"
                type="text"
                autoComplete="off"
                value={closeTyped}
                onChange={(e) => setCloseTyped(e.target.value)}
                style={{ width: "100%" }}
              />
            </div>
            <div className="dialog-actions">
              <button className="btn btn-ghost" onClick={resetCloseDialog}>Cancel</button>
              <button
                className="btn btn-danger"
                disabled={
                  !challengeSatisfied(summarizeCloseChannel({ channelId: closeConfirm.channelId }).challenge, closeTyped) ||
                  closeStatus === "loading" || closeFeeBlocked != null || !closeMayGo
                }
                onClick={() => { void handleCloseChannel(); }}
              >
                Close Channel
              </button>
            </div>
          </div>
        </div>
      )}

      <div style={{ marginBottom: 24 }}>
        <h1 style={{ marginBottom: 4 }}>Channels</h1>
        <p className="text-dim" style={{ fontSize: "0.875rem" }}>
          {nodeRole === "treasury" ? "Channel lifecycle management" : "Your channel to the BitCorn hub"}
        </p>
      </div>

      {closeError && (
        <div className="alert warning" style={{ marginBottom: 16 }}>
          <span className="alert-icon"><Icon name="warn" /></span>
          <div className="alert-body">
            <div className="alert-msg">{closeError}</div>
          </div>
        </div>
      )}

      {/* ─── Treasury: Purpose / State lane view ─────────────────────────── */}
      {nodeRole === "treasury" && !loading && channels.length > 0 && (() => {
        // ── Lane purpose (stable) ──────────────────────────────────────
        // Determined by explicit contact tags or known pubkeys. NEVER by balance.
        // Purpose reflects WHY the channel exists in the Bitcorn topology.
        type LanePurpose = "merchant_lane" | "farmer_lane" | "external_peer" | "unclassified";

        // ── Lane state (dynamic) ───────────────────────────────────────
        // Computed from balance. Interpretation depends on purpose.
        type MerchantState = "fresh" | "active" | "degrading" | "renew_soon" | "exhausted";
        type FarmerState = "open_for_receiving" | "earning" | "getting_full" | "full_needs_withdrawal";
        type ExternalState = "healthy" | "constrained" | "critical";
        type LaneState = MerchantState | FarmerState | ExternalState | "unknown";

        function merchantState(treasuryLocalPct: number): MerchantState {
          // As merchant spends → treasury local rises → channel depletes
          if (treasuryLocalPct < 30) return "fresh";
          if (treasuryLocalPct < 50) return "active";
          if (treasuryLocalPct < 70) return "degrading";
          if (treasuryLocalPct < 85) return "renew_soon";
          return "exhausted";
        }

        function farmerState(treasuryLocalPct: number): FarmerState {
          // As farmer earns → treasury local falls → farmer side fills
          if (treasuryLocalPct >= 70) return "open_for_receiving";
          if (treasuryLocalPct >= 30) return "earning";
          if (treasuryLocalPct >= 15) return "getting_full";
          return "full_needs_withdrawal";
        }

        function externalState(treasuryLocalPct: number): ExternalState {
          if (treasuryLocalPct >= 25 && treasuryLocalPct <= 75) return "healthy";
          if (treasuryLocalPct >= 15 && treasuryLocalPct <= 85) return "constrained";
          return "critical";
        }

        function stateLabel(state: LaneState): string {
          const labels: Record<string, string> = {
            fresh: "Fresh", active: "Active", degrading: "Degrading",
            renew_soon: "Renew soon", exhausted: "Exhausted",
            open_for_receiving: "Receiving", earning: "Earning",
            getting_full: "Getting full", full_needs_withdrawal: "Needs withdrawal",
            healthy: "Healthy", constrained: "Constrained", critical: "Critical",
          };
          return labels[state] ?? state;
        }

        // D3 / PR3-1: capacity is never red. The lane keeps its own states, and
        // the tier that was red (exhausted, full_needs_withdrawal, critical)
        // joins the amber warnings. PR3-7: amber on the bar and the badge's dot
        // only — the badge's word and the percentage stay in --text.
        function stateBadge(state: LaneState): string {
          const green: LaneState[] = ["fresh", "active", "open_for_receiving", "earning", "healthy"];
          return green.includes(state) ? "badge-green" : "badge-caution";
        }

        function stateColor(state: LaneState): string {
          return stateBadge(state) === "badge-green" ? "var(--green)" : "var(--amber)";
        }

        function stateTextColor(state: LaneState): string {
          return stateBadge(state) === "badge-green" ? "var(--green)" : "var(--text)";
        }

        // ── Known external pubkeys ─────────────────────────────────────
        const externalPubkeys = new Set([
          "03864ef025fde8fb587d989186ce6a4a186895ee44a926bfc370e2c366597a3f8f", // ACINQ
        ]);

        // ── Classify channels ──────────────────────────────────────────
        type LaneChannel = typeof channels[0] & {
          localPct: number; peerName: string;
          purpose: LanePurpose; state: LaneState;
        };

        const merchantLanes: LaneChannel[] = [];
        const farmerLanes: LaneChannel[] = [];
        const externalLanes: LaneChannel[] = [];
        const unclassifiedLanes: LaneChannel[] = [];

        for (const c of channels) {
          // The one closed here stands under Closing. Only this one: its member may have another, live.
          if (closeResult?.channelId === c.channel_id && closingPubkeys.has(c.peer_pubkey)) continue;

          const contact = findContact(c.peer_pubkey, contacts);
          const tags = (contact?.tags ?? []).map((t) => t.toLowerCase());
          const localPct = c.capacity_sat > 0 ? Math.round((c.local_balance_sat / c.capacity_sat) * 100) : 0;
          const peerName = resolveContactName(c.peer_pubkey, contacts);

          // Purpose: explicit tags or known pubkeys — never balance
          let purpose: LanePurpose = "unclassified";
          let state: LaneState = "unknown";

          // Accept both the short tag (`external`) and the lane-purpose name
          // (`external-peer`) so tagging matches the vocabulary used in
          // dev-setup.md and the Bitcorn lane model. Same for merchant /
          // farmer.
          if (externalPubkeys.has(c.peer_pubkey) || tags.includes("external") || tags.includes("external-peer")) {
            purpose = "external_peer";
            state = externalState(localPct);
          } else if (tags.includes("merchant") || tags.includes("merchant-lane")) {
            purpose = "merchant_lane";
            state = merchantState(localPct);
          } else if (tags.includes("farmer") || tags.includes("farmer-lane")) {
            purpose = "farmer_lane";
            state = farmerState(localPct);
          }

          const entry: LaneChannel = { ...c, localPct, peerName, purpose, state };

          if (purpose === "merchant_lane") merchantLanes.push(entry);
          else if (purpose === "farmer_lane") farmerLanes.push(entry);
          else if (purpose === "external_peer") externalLanes.push(entry);
          else unclassifiedLanes.push(entry);
        }

        // Renewal alert: merchant lanes in renew_soon or exhausted
        const needsRenewal = merchantLanes.filter((c) => c.state === "renew_soon" || c.state === "exhausted");
        const projectedCapitalNeeded = needsRenewal.reduce((sum, c) => sum + c.capacity_sat, 0);

        // Shared close button renderer
        const closeBtn = (c: LaneChannel, label?: string) => (
          <>
            {c.active === 1 && closingChannel !== c.channel_id && closeResult?.channelId !== c.channel_id && (
              <button
                className="btn btn-outline btn-sm"
                onClick={() => setCloseConfirm({ channelId: c.channel_id, peerName: c.peerName, capacity: c.capacity_sat, openedAtMs: Date.now(), opener: c.is_initiator ?? null })}
              >
                {label ?? "Close"}
              </button>
            )}
            {closingChannel === c.channel_id && (
              <span style={{ fontSize: "0.875rem", color: "var(--text-2)" }}>Closing…</span>
            )}
            {closeResult?.channelId === c.channel_id && (
              <span style={{ fontSize: "0.875rem", color: "var(--green)" }}>✓ Closing</span>
            )}
          </>
        );

        // Shared capacity formatter
        const fmtCap = (sats: number) =>
          sats >= 1_000_000
            ? `${(sats / 1_000_000).toFixed(sats % 1_000_000 === 0 ? 0 : 1)}M`
            : `${(sats / 1_000).toFixed(0)}k`;

        return (
          <>
            {/* ── Unclassified channels — prompt to tag ───────────────── */}
            {unclassifiedLanes.length > 0 && (
              <div className="alert info" style={{ marginBottom: 16 }}>
                <span className="alert-icon"><Icon name="info" /></span>
                <div className="alert-body">
                  <div className="alert-type">{unclassifiedLanes.length} unclassified channel{unclassifiedLanes.length > 1 ? "s" : ""}</div>
                  <div className="alert-msg">
                    <span className="ident">{unclassifiedLanes.map((c) => c.peerName).join(", ")}</span> — tag as
                    <strong> merchant</strong> or <strong>farmer</strong> in Contacts to classify.
                  </div>
                </div>
              </div>
            )}

            {/* ── Projected Capital Needs ─────────────────────────────── */}
            {needsRenewal.length > 0 && (
              <div className="alert warning" style={{ marginBottom: 16 }}>
                <span className="alert-icon"><Icon name="warn" /></span>
                <div className="alert-body">
                  <div className="alert-type">Merchant channel renewals needed</div>
                  <div className="alert-msg">
                    {needsRenewal.length} merchant channel{needsRenewal.length > 1 ? "s" : ""} approaching exhaustion.
                    Estimated on-chain capital needed: {projectedCapitalNeeded.toLocaleString()} sats.
                  </div>
                </div>
              </div>
            )}

            {/* ── Shared column widths for consistent alignment ────── */}
            {/* All lane tables use: Name(auto) | Capacity(90px) | Detail(120px) | Gauge(140px) | State(110px) | Action(80px) */}

            {/* ── Merchant Lanes ──────────────────────────────────────── */}
            <div className="panel ops fade-in" style={{ marginBottom: 16 }}>
              <div className="panel-header">
                <span className="panel-title">Merchant Lanes</span>
                <span className="badge badge-muted">{merchantLanes.length}</span>
              </div>
              {merchantLanes.length === 0 ? (
                <div className="empty-state">No merchant channels. Tag contacts as "merchant" to classify.</div>
              ) : (
                <div style={{ overflowX: "auto" }}>
                  <table className="data-table phone-card" style={{ tableLayout: "fixed", width: "100%" }}>
                    <colgroup>
                      <col style={{ width: "25%" }} />
                      <col style={{ width: "12%" }} />
                      <col style={{ width: "15%" }} />
                      <col style={{ width: "20%" }} />
                      <col style={{ width: "15%" }} />
                      <col style={{ width: "13%" }} />
                    </colgroup>
                    <thead>
                      <tr>
                        <th>Merchant</th>
                        <th>Capacity</th>
                        {/* "Remaining": the merchant's remaining sats (remote_balance_sat), the sats form of Forwarding Left — not a forwarded total. Decision B, bitcorn-research decisions/2026-10-22-merchant-lanes-forwarded-column-relabelled-remaining.md */}
                        <th style={{ textAlign: "right" }}>Remaining</th>
                        <th>Forwarding Left</th>
                        <th>State</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {merchantLanes.map((c) => {
                        const fwdLeftPct = 100 - c.localPct;
                        const color = stateColor(c.state);
                        const actionLabel = "Close";
                        return (
                          <tr key={c.channel_id}>
                            <td className="ident td-primary" style={{ fontWeight: 500 }}>{c.peerName}</td>
                            <td data-label="Capacity" className="td-mono">{fmtCap(c.capacity_sat)}</td>
                            <td data-label="Remaining" className="td-num" style={{ fontFamily: "var(--mono)" }}>
                              {c.remote_balance_sat.toLocaleString()}
                            </td>
                            <td data-label="Forwarding Left">
                              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                                <div style={{ width: 60, height: 6, borderRadius: 3, background: "var(--bg-3)", overflow: "hidden", flexShrink: 0 }}>
                                  <div data-testid="capacity-bar" style={{ height: "100%", width: `${fwdLeftPct}%`, background: color, borderRadius: 3 }} />
                                </div>
                                <span data-testid="capacity-text" style={{ fontFamily: "var(--mono)", color: stateTextColor(c.state), fontSize: "0.875rem" }}>{fwdLeftPct}%</span>
                              </div>
                            </td>
                            <td data-label="State">
                              <span data-testid="capacity-text" className={`badge ${stateBadge(c.state)}`}>{stateLabel(c.state)}</span>
                            </td>
                            <td data-label="Action">{closeBtn(c, actionLabel)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* ── Farmer Lanes ────────────────────────────────────────── */}
            <div className="panel ops fade-in" style={{ marginBottom: 16 }}>
              <div className="panel-header">
                <span className="panel-title">Farmer Lanes</span>
                <span className="badge badge-muted">{farmerLanes.length}</span>
              </div>
              {farmerLanes.length === 0 ? (
                <div className="empty-state">No farmer channels. Tag contacts as "farmer" to classify.</div>
              ) : (
                <div style={{ overflowX: "auto" }}>
                  <table className="data-table phone-card" style={{ tableLayout: "fixed", width: "100%" }}>
                    <colgroup>
                      <col style={{ width: "25%" }} />
                      <col style={{ width: "12%" }} />
                      <col style={{ width: "15%" }} />
                      <col style={{ width: "20%" }} />
                      <col style={{ width: "15%" }} />
                      <col style={{ width: "13%" }} />
                    </colgroup>
                    <thead>
                      <tr>
                        <th>Farmer</th>
                        <th>Capacity</th>
                        <th style={{ textAlign: "right" }}>Accumulated</th>
                        <th>Receive Capacity</th>
                        <th>State</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {farmerLanes.map((c) => {
                        const accumulated = c.remote_balance_sat;
                        const recvPct = c.localPct;
                        const color = stateColor(c.state);
                        return (
                          <tr key={c.channel_id}>
                            <td className="ident td-primary" style={{ fontWeight: 500 }}>{c.peerName}</td>
                            <td data-label="Capacity" className="td-mono">{fmtCap(c.capacity_sat)}</td>
                            <td data-label="Accumulated" className="td-num" style={{ fontFamily: "var(--mono)" }}>
                              {accumulated.toLocaleString()}
                            </td>
                            <td data-label="Receive Capacity">
                              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                                <div style={{ width: 60, height: 6, borderRadius: 3, background: "var(--bg-3)", overflow: "hidden", flexShrink: 0 }}>
                                  <div data-testid="capacity-bar" style={{ height: "100%", width: `${recvPct}%`, background: color, borderRadius: 3 }} />
                                </div>
                                <span data-testid="capacity-text" style={{ fontFamily: "var(--mono)", color: stateTextColor(c.state), fontSize: "0.875rem" }}>{recvPct}%</span>
                              </div>
                            </td>
                            <td data-label="State">
                              <span data-testid="capacity-text" className={`badge ${stateBadge(c.state)}`}>{stateLabel(c.state)}</span>
                            </td>
                            <td data-label="Action">{closeBtn(c)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* ── External Routing Peers ──────────────────────────────── */}
            {externalLanes.length > 0 && (
              <div className="panel ops fade-in" style={{ marginBottom: 16 }}>
                <div className="panel-header">
                  <span className="panel-title">External Routing Peers</span>
                  <span className="badge badge-muted">{externalLanes.length}</span>
                </div>
                <div style={{ overflowX: "auto" }}>
                  <table className="data-table phone-card" style={{ tableLayout: "fixed", width: "100%" }}>
                    <colgroup>
                      <col style={{ width: "25%" }} />
                      <col style={{ width: "12%" }} />
                      <col style={{ width: "15%" }} />
                      <col style={{ width: "20%" }} />
                      <col style={{ width: "15%" }} />
                      <col style={{ width: "13%" }} />
                    </colgroup>
                    <thead>
                      <tr>
                        <th>Peer</th>
                        <th>Capacity</th>
                        <th style={{ textAlign: "right" }}>Local</th>
                        <th>Balance</th>
                        <th>State</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {externalLanes.map((c) => {
                        const color = stateColor(c.state);
                        return (
                          <tr key={c.channel_id}>
                            <td className="ident td-primary" style={{ fontWeight: 500 }}>{c.peerName}</td>
                            <td data-label="Capacity" className="td-mono">{fmtCap(c.capacity_sat)}</td>
                            <td data-label="Local" className="td-num" style={{ fontFamily: "var(--mono)" }}>
                              {c.local_balance_sat.toLocaleString()}
                            </td>
                            <td data-label="Balance">
                              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                                <div style={{ width: 60, height: 6, borderRadius: 3, background: "var(--bg-3)", overflow: "hidden", flexShrink: 0 }}>
                                  <div data-testid="capacity-bar" style={{ height: "100%", width: `${c.localPct}%`, background: color, borderRadius: 3 }} />
                                </div>
                                <span data-testid="capacity-text" style={{ fontFamily: "var(--mono)", color: stateTextColor(c.state), fontSize: "0.875rem" }}>{c.localPct}%</span>
                              </div>
                            </td>
                            <td data-label="State">
                              <span data-testid="capacity-text" className={`badge ${stateBadge(c.state)}`}>{stateLabel(c.state)}</span>
                            </td>
                            <td data-label="Action">{closeBtn(c)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* ── Unclassified Channels table ────────────────────────── */}
            {unclassifiedLanes.length > 0 && (
              <div className="panel ops fade-in" style={{ marginBottom: 16 }}>
                <div className="panel-header">
                  <span className="panel-title">Unclassified</span>
                  <span className="badge badge-muted">{unclassifiedLanes.length}</span>
                </div>
                <div style={{ overflowX: "auto" }}>
                  <table className="data-table phone-card" style={{ tableLayout: "fixed", width: "100%" }}>
                    <colgroup>
                      <col style={{ width: "25%" }} />
                      <col style={{ width: "12%" }} />
                      <col style={{ width: "15%" }} />
                      <col style={{ width: "20%" }} />
                      <col style={{ width: "15%" }} />
                      <col style={{ width: "13%" }} />
                    </colgroup>
                    <thead>
                      <tr>
                        <th>Peer</th>
                        <th>Capacity</th>
                        <th style={{ textAlign: "right" }}>Local</th>
                        <th>Balance</th>
                        <th></th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {unclassifiedLanes.map((c) => (
                        <tr key={c.channel_id}>
                          <td className="ident td-primary" style={{ fontWeight: 500 }}>{c.peerName}</td>
                          <td data-label="Capacity" className="td-mono">{fmtCap(c.capacity_sat)}</td>
                          <td data-label="Local" className="td-num" style={{ fontFamily: "var(--mono)" }}>
                            {c.local_balance_sat.toLocaleString()}
                          </td>
                          <td data-label="Balance">
                            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                              <div style={{ width: 60, height: 6, borderRadius: 3, background: "var(--bg-3)", overflow: "hidden", flexShrink: 0 }}>
                                <div style={{ height: "100%", width: `${c.localPct}%`, background: "var(--text-3)", borderRadius: 3 }} />
                              </div>
                              <span style={{ fontFamily: "var(--mono)", color: "var(--text-3)", fontSize: "0.875rem" }}>{c.localPct}%</span>
                            </div>
                          </td>
                          <td></td>
                          <td data-label="Action">{closeBtn(c)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </>
        );
      })()}

      {/* ─── Member / loading / empty: original channel list ─────────────── */}
      {(nodeRole !== "treasury" || loading || channels.length === 0) && (
      <div className="panel fade-in">
        <div className="panel-header">
          <span className="panel-title">
            All Channels
          </span>
          {!loading && channels.length > 0 && (
            <span className="badge badge-amber">{channels.length}</span>
          )}
        </div>
        {loading ? (
          <div
            className="panel-body"
            style={{ display: "flex", flexDirection: "column", gap: 12 }}
          >
            {[1, 2, 3].map((i) => (
              <div key={i} className="channel-card">
                <div className="loading-shimmer" style={{ height: 14, width: "50%", marginBottom: 8 }} />
                <div className="loading-shimmer" style={{ height: 8, width: "100%", borderRadius: 4, marginBottom: 8 }} />
                <div className="loading-shimmer" style={{ height: 12, width: "70%" }} />
              </div>
            ))}
          </div>
        ) : loadError !== null && channels.length === 0 ? (
          /* U24 H3: fetch failed with nothing loaded — error, not fake-empty.
             This branch is shared with the treasury shell's empty-fallback,
             which benefits incidentally; the treasury lane tables are Batch B. */
          <div className="panel-body">
            <ErrorState
              bare
              message="Couldn't load your channels. Your channels and funds are unaffected — this is a display problem."
              detail={loadError}
              onRetry={refreshChannels}
            />
          </div>
        ) : channels.length === 0 ? (
          <div className="empty-state">No channels found.</div>
        ) : (
          <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {channels.map((c) => {
              const localPct = c.capacity_sat > 0 ? (c.local_balance_sat / c.capacity_sat) * 100 : 0;
              const remotePct = c.capacity_sat > 0 ? (c.remote_balance_sat / c.capacity_sat) * 100 : 0;
              const isTreasury = c.peer_pubkey === TREASURY_PUBKEY;
              // Drive-mode P3: a member's own hub channel uses the formula's size.
              const memberHub = nodeRole === "member" && isTreasury;
              const capStatus: CapacityStatus = memberHub
                ? (memberMinimum != null && c.capacity_sat < memberMinimum ? "undersized" : "adequate")
                : classifyCapacity(c.capacity_sat, isTreasury);
              const upgradeSize = memberHub ? (memberMinimum ?? 0) : recommendedUpgradeSize(c.capacity_sat, isTreasury);
              const isExpanded = expandedHint === c.channel_id;
              return (
                <div key={c.channel_id} className="channel-card">
                  <div className="channel-card-top">
                    <span className="channel-peer mono ident">
                      {resolveContactName(c.peer_pubkey, contacts)}
                    </span>
                    {capStatus === "undersized" && (
                      // PR3-5: a size warning, not an error — the amber dot, the word in --text.
                      <span data-testid="capacity-text" className="badge badge-caution">Too small</span>
                    )}
                    {c.active ? (
                      <span className="badge badge-green">active</span>
                    ) : (
                      <span className="badge badge-muted">inactive</span>
                    )}
                  </div>
                  <div className="channel-capacity mono">
                    {c.capacity_sat.toLocaleString()} sats
                  </div>
                  <div className="channel-balance-bar">
                    <div
                      className="channel-balance-local"
                      style={{ width: `${localPct}%` }}
                    />
                  </div>
                  <div className="channel-balance-labels">
                    <span className="channel-label-local">
                      <span className="channel-dot" style={{ background: "var(--green)" }} />
                      Your side: {c.local_balance_sat.toLocaleString()}
                      <span className="channel-pct">({localPct.toFixed(0)}%)</span>
                    </span>
                    <span className="channel-label-remote">
                      <span className="channel-dot" style={{ background: "var(--text-3)" }} />
                      Their side: {c.remote_balance_sat.toLocaleString()}
                      <span className="channel-pct">({remotePct.toFixed(0)}%)</span>
                    </span>
                  </div>
                  {capStatus === "undersized" && (
                    <div style={{ marginTop: 6 }}>
                      <div
                        onClick={() => setExpandedHint(isExpanded ? null : c.channel_id)}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 6,
                          cursor: "pointer",
                          fontSize: "0.875rem",
                          fontFamily: "var(--mono)",
                        }}
                      >
                        <span style={{ color: "var(--yellow)" }}>⚠</span>
                        <span>Upgrade recommended → {upgradeSize.toLocaleString()} sats</span>
                        <span style={{ fontSize: "0.875rem", color: "var(--text-3)", marginLeft: 4 }}>
                          {isExpanded ? "▲" : "▼"}
                        </span>
                      </div>
                      {isExpanded && (
                        <div
                          style={{
                            marginTop: 6,
                            padding: "8px 12px",
                            background: "var(--bg-1)",
                            border: "1px solid var(--border)",
                            borderRadius: 6,
                            fontSize: "0.875rem",
                            color: "var(--text-2)",
                            display: "flex",
                            flexDirection: "column",
                            gap: 4,
                          }}
                        >
                          <div>
                            <span style={{ color: "var(--text-3)" }}>Current capacity: </span>
                            <span style={{ fontFamily: "var(--mono)" }}>{c.capacity_sat.toLocaleString()} sats</span>
                          </div>
                          <div>
                            <span style={{ color: "var(--text-3)" }}>Recommended: </span>
                            <span style={{ fontFamily: "var(--mono)", color: "var(--text)" }}>{upgradeSize.toLocaleString()} sats</span>
                          </div>
                          {isTreasury && (
                            <>
                              <div style={{ color: "var(--text-3)", fontSize: "0.875rem" }}>
                                Treasury channels carry all routed payments.
                              </div>
                              {/* member-first-run-ui slice 2: the upgrade form is
                                  gone until Ethan decides who pays; the flag stays. */}
                              {withdrawFromId === c.channel_id ? (
                                <>
                                  <div>Withdraw to make room to receive more.</div>
                                  <button
                                    className="btn btn-outline alert-action"
                                    style={{ alignSelf: "flex-start" }}
                                    onClick={() => navigate("/cashout")}
                                  >
                                    Withdraw Earnings →
                                  </button>
                                </>
                              ) : (
                                <div>Making your connection bigger is coming soon.</div>
                              )}
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
      )}

      {/* Treasury: Open Channel panel */}
      {nodeRole === "treasury" && <TreasuryOpenChannelPanel contacts={contacts} rate={feeRateInfo} onChannelOpened={refreshChannels} />}
      {nodeRole === "treasury" && <ClosedChannelsPanel contacts={contacts} refreshKey={channels} />}

      {/* RecommendedPeersPanel removed — hub-and-spoke model uses intentionally
         unbalanced merchant/farmer lanes; members don't need external peers */}
    </div>
  );
}

// ─── Treasury Open Channel ────────────────────────────────────────────────

const TREASURY_CHANNEL_PRESETS = [1_000_000, 5_000_000, 10_000_000];

function TreasuryOpenChannelPanel({ contacts: named, rate, onChannelOpened }: {
  contacts: Contact[];
  /** For the fee cards' dollars; undefined while loading, null when the read failed. */
  rate: ExchangeRate | null | undefined;
  onChannelOpened: () => void;
}) {
  const [selectedPubkey, setSelectedPubkey] = useState("");
  const [manualPubkey, setManualPubkey] = useState("");
  const [useManual, setUseManual] = useState(false);
  const [capacity, setCapacity] = useState(5_000_000);
  const box = useSatsBox(capacity > 0);
  // fee-estimates: held by KEY (F3); live; fetched while the form is shown.
  const [feeKey, setFeeKey] = useState<FeeOptionKey>(DEFAULT_FEE_OPTION);
  const [opening, setOpening] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; txid: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [pending, setPending] = useState<PendingChannel[]>([]);
  const fees = useFeeEstimates({ enabled: showForm });
  // As in the close dialog: a rate typed for want of an estimate stays.
  const [rateText, setRateText] = useState("");
  const openEstimates = rateText !== "" ? null : fees.estimates;
  const openOptions = feeOptions(openEstimates);
  const openOption = openOptions?.find((o) => o.key === feeKey) ?? null;
  const openSelected = openOption ? chosenOption(openOption) : typedFee(rateText);
  const openFeeBlocked: string | null =
    fees.status === "loading" ? null
    : !openSelected ? FEE_COPY.unavailable
    : openEstimates && openOption && isAboveCeiling(openEstimates, openOption) ? FEE_COPY.aboveCeiling(openEstimates.ceiling_sat_per_vbyte)
    : null;
  // The option the open summary showed (null: a typed rate), its rate, and when
  // the panel fetched it.
  const shownFee = useRef<{ key: FeeOptionKey | null; rate: number; fetchedAtMs: number | null } | null>(null);

  // To choose from: the address book, not every node that sent a name (id 0).
  const contacts = named.filter((c) => c.id !== 0);
  const activePubkey = useManual ? manualPubkey.trim() : selectedPubkey;
  const selectedContact = contacts.find((c) => c.pubkey === selectedPubkey);

  // Poll pending channels every 15s
  useEffect(() => {
    const load = () => api.getPendingChannels().then(setPending).catch(() => {});
    load();
    const id = setInterval(load, 15_000);
    return () => clearInterval(id);
  }, []);

  // Confirmation step for the treasury channel open (on-chain funding).
  const openConfirm = useActionConfirm();

  function openSummary(fee: ChosenFee) {
    return summarizeTreasuryOpenChannel({
      peerPubkey: activePubkey,
      capacitySats: capacity,
      fee,
    });
  }

  function openChannelConfirm() {
    if (!activePubkey) { setError(useManual ? "Peer pubkey is required" : "Select a contact"); return; }
    if (capacity < 100_000) { setError("Minimum 100,000 sats"); return; }
    if (!openSelected || openFeeBlocked) return;
    setError(null);
    shownFee.current = { key: openOption?.key ?? null, rate: openSelected.rate, fetchedAtMs: fees.fetchedAtMs };
    openConfirm.open(openSummary(openSelected));
  }

  async function handleOpen() {
    if (!activePubkey) { setError(useManual ? "Peer pubkey is required" : "Select a contact"); return; }
    if (capacity < 100_000) { setError("Minimum 100,000 sats"); return; }
    const shown = shownFee.current;
    if (!shown) return;
    // O6 / P18: the shown estimate is over 10 min old (since the panel fetched
    // it). Refresh, re-show, ask again; send nothing now.
    if (shown.key !== null && isStaleAtConfirm(shown.fetchedAtMs, Date.now())) {
      const next = await fees.refresh();
      const fresh = feeOptions(next.estimates)?.find((o) => o.key === shown.key);
      if (!fresh || isAboveCeiling(next.estimates!, fresh)) {
        shownFee.current = null;
        openConfirm.dispatch({ t: "done" });
        return RESHOWN;
      }
      shownFee.current = { key: shown.key, rate: fresh.rate, fetchedAtMs: next.fetchedAtMs };
      openConfirm.dispatch({ t: "reshow", summary: openSummary(chosenOption(fresh)), notice: FEE_COPY.refreshed });
      return RESHOWN;
    }
    setOpening(true);
    setError(null);
    setResult(null);
    try {
      const res = await api.treasuryOpenChannel({
        peer_pubkey: activePubkey,
        capacity_sats: capacity,
        fee_rate: shown.rate, // the rate the summary showed (sent = shown)
      });
      setResult({ ok: true, txid: res.funding_txid });
      // Refresh pending list immediately
      api.getPendingChannels().then(setPending).catch(() => {});
      onChannelOpened();
    } catch (e: any) {
      if (classifyConfirmError(e)) throw e;
      // LND refused the rate as below this node's relay floor (D6 ruling).
      if (e?.code === "fee_rate_below_network_minimum") { setError(FEE_COPY.tooLowForNetwork); return; }
      setError(e.message ?? "Failed to open channel");
    } finally {
      setOpening(false);
    }
  }

  function handleReset() {
    setSelectedPubkey("");
    setManualPubkey("");
    setUseManual(false);
    setCapacity(5_000_000);
    setFeeKey(DEFAULT_FEE_OPTION); // F3: the reset is to Economy, the key
    setRateText("");
    setResult(null);
    setError(null);
  }

  return (
    <div className="panel ops fade-in" style={{ marginTop: 16 }}>
      <div className="panel-header">
        <span className="panel-title">
          Open Channel
        </span>
        {!showForm && !result && (
          <button className="btn btn-outline btn-sm" onClick={() => setShowForm(true)}>
            New Channel
          </button>
        )}
      </div>

      {!showForm && !result && (() => {
        const openingChannels = pending.filter((p) => p.status === "opening");
        const closingChannels = pending.filter((p) => p.status === "closing");
        const hasPending = openingChannels.length > 0 || closingChannels.length > 0;

        return (
          <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {!hasPending && (
              <div className="empty-state" style={{ padding: "16px 20px" }}>
                Open a new channel to a peer to expand routing capacity.
              </div>
            )}
            {openingChannels.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <div style={{ fontFamily: "var(--mono)", fontSize: "0.875rem", color: "var(--text-3)", marginBottom: 2 }}>
                  Opening ({openingChannels.length})
                </div>
                {openingChannels.map((p, i) => (
                  <div
                    key={`open-${p.peer_pubkey}-${i}`}
                    style={{
                      display: "flex", alignItems: "center", justifyContent: "space-between",
                      padding: "8px 12px", background: "var(--bg-1)", border: "1px solid var(--border)", borderRadius: 6,
                    }}
                  >
                    <div>
                      <div className="ident" style={{ fontSize: "0.875rem", fontWeight: 500 }}>{resolveContactName(p.peer_pubkey, named)}</div>
                      <div style={{ fontFamily: "var(--mono)", fontSize: "0.875rem", color: "var(--text-3)" }}>{p.capacity_sat.toLocaleString()} sats</div>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <span className="loading-shimmer" style={{ width: 10, height: 10, borderRadius: "50%" }} />
                      <span className="badge badge-amber">opening</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
            {closingChannels.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <div style={{ fontFamily: "var(--mono)", fontSize: "0.875rem", color: "var(--text-3)", marginBottom: 2 }}>
                  Closing ({closingChannels.length})
                </div>
                {closingChannels.map((p, i) => (
                  <div
                    key={`close-${p.peer_pubkey}-${i}`}
                    style={{
                      display: "flex", alignItems: "center", justifyContent: "space-between",
                      padding: "8px 12px", background: "var(--bg-1)", border: "1px solid var(--border)", borderRadius: 6,
                    }}
                  >
                    <div>
                      <div className="ident" style={{ fontSize: "0.875rem", fontWeight: 500 }}>{resolveContactName(p.peer_pubkey, named)}</div>
                      <div style={{ fontFamily: "var(--mono)", fontSize: "0.875rem", color: "var(--text-3)" }}>{p.capacity_sat.toLocaleString()} sats</div>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <span className="loading-shimmer" style={{ width: 10, height: 10, borderRadius: "50%" }} />
                      <span className="badge badge-muted">closing</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })()}

      {result && (
        <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="alert healthy" style={{ marginBottom: 0 }}>
            <span className="alert-icon"><Tick /></span>
            <div className="alert-body">
              <div className="alert-type">Channel opening submitted</div>
              <div className="alert-msg">
                {/* F5: the depth is the peer's; stock Umbrel members use 2. */}
                Channel is usable once the peer confirms it — 2 on most member nodes.
              </div>
            </div>
          </div>
          {result.txid && (
            <div
              style={{
                background: "var(--bg-1)",
                border: "1px solid var(--border)",
                borderRadius: 6,
                padding: "8px 12px",
                fontFamily: "var(--font-id)",
                fontSize: "0.875rem",
                wordBreak: "break-all",
                color: "var(--text-2)",
              }}
            >
              {result.txid}
            </div>
          )}
          <button className="btn btn-outline btn-sm" style={{ alignSelf: "flex-start" }} onClick={() => { handleReset(); setShowForm(true); }}>
            Open Another
          </button>
        </div>
      )}

      {showForm && !result && (
        <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {/* Peer selection */}
          <div>
            <label className="form-label">Peer</label>
            {!useManual ? (
              <>
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {contacts.length > 0 ? (
                    contacts.map((c) => (
                      <button
                        key={c.pubkey}
                        onClick={() => setSelectedPubkey(c.pubkey)}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          padding: "8px 12px",
                          background: selectedPubkey === c.pubkey ? "var(--bg-2)" : "var(--bg-1)",
                          border: `1px solid ${selectedPubkey === c.pubkey ? "var(--text)" : "var(--border)"}`,
                          borderRadius: 6,
                          cursor: "pointer",
                          textAlign: "left",
                          width: "100%",
                          color: "var(--text)",
                          fontFamily: "inherit",
                          fontSize: "inherit",
                        }}
                      >
                        <div>
                          <div style={{ fontWeight: 500, fontSize: "0.875rem" }}>{c.name}</div>
                          <div style={{ fontFamily: "var(--font-id)", fontSize: "0.875rem", color: "var(--text-3)" }}>
                            {c.pubkey.slice(0, 16)}…{c.pubkey.slice(-8)}
                          </div>
                        </div>
                        {selectedPubkey === c.pubkey && (
                          <span style={{ color: "var(--amber)", fontSize: "0.875rem" }}>✓</span>
                        )}
                      </button>
                    ))
                  ) : (
                    <div style={{ color: "var(--text-3)", fontSize: "0.875rem", padding: "8px 0" }}>
                      No contacts yet — add peers in the Contacts page, or enter a pubkey manually.
                    </div>
                  )}
                </div>
                <button
                  className="btn btn-ghost"
                  style={{ fontSize: "0.875rem", padding: "4px 0", marginTop: 6 }}
                  onClick={() => setUseManual(true)}
                >
                  Enter pubkey manually
                </button>
              </>
            ) : (
              <>
                <input
                  aria-label="Peer pubkey"
                  type="text"
                  className="form-input form-input-sm"
                  value={manualPubkey}
                  onChange={(e) => setManualPubkey(e.target.value)}
                  placeholder="03..."
                  style={{ fontFamily: "var(--font-id)" }}
                />
                {contacts.length > 0 && (
                  <button
                    className="btn btn-ghost"
                    style={{ fontSize: "0.875rem", padding: "4px 0", marginTop: 6 }}
                    onClick={() => { setUseManual(false); setManualPubkey(""); }}
                  >
                    Select from contacts
                  </button>
                )}
              </>
            )}
          </div>

          {/* Capacity */}
          <div>
            <label className="form-label">Channel Capacity (sats)</label>
            <div style={{ display: "flex", gap: 6, marginBottom: 8, flexWrap: "wrap" }}>
              {TREASURY_CHANNEL_PRESETS.map((preset) => (
                <button
                  key={preset}
                  className={`btn ${capacity === preset ? "btn-primary" : "btn-outline"}`}
                  style={{ fontSize: "0.875rem", padding: "4px 10px", flex: "1 1 auto" }}
                  onClick={() => setCapacity(preset)}
                >
                  {preset >= 1_000_000
                    ? `${(preset / 1_000_000).toFixed(preset % 1_000_000 === 0 ? 0 : 1)}M`
                    : `${(preset / 1_000).toFixed(0)}k`}
                </button>
              ))}
            </div>
            <div style={{ position: "relative" }}>
              <input
                aria-label="Channel Capacity (sats)"
                type="text"
                inputMode="numeric"
                className="form-input"
                value={capacity > 0 ? capacity.toLocaleString() : box.typed ?? ""}
                onChange={(e) => {
                  const raw = box.read(e.target.value);
                  if (raw === "") { setCapacity(0); return; }
                  setCapacity(Number(raw));
                }}
                style={{ paddingRight: 42 }}
              />
              <span style={{
                position: "absolute", right: 12, top: "50%", transform: "translateY(-50%)",
                fontSize: "0.875rem", color: "var(--text-3)", fontFamily: "var(--mono)", pointerEvents: "none",
              }}>
                sats
              </span>
            </div>
            <p className="text-dim" style={{ fontSize: "0.875rem", marginTop: 4 }}>
              Minimum: 100,000 sats. Subject to capital guardrails and on-chain balance.
            </p>
            {box.typed !== null && <NotSats typed={box.typed} usdPerBtc={usableUsd(rate)} />}
            {capacity > 0 && capacity < 100_000 && (
              <div style={{ fontSize: "0.875rem", color: "var(--red)", marginTop: 4 }}>
                Channel capacity must be at least 100,000 sats.
              </div>
            )}
          </div>

          {/* Fee rate selector */}
          <div className="open-channel-fee">
            <div className="form-label" id="treasury-open-fee-label">Confirmation Speed</div>
            {/* fee-estimates: live options, held by key (F3). Each card shows
                its rate, "~N sat/vB", then its time, as the close dialog's do
                (member-first-run-ui's review, ruling 2, 2026-11-18); the cost
                is the live rate × 155 vB (P14), "about $0.59" over "~770 sats"
                (FeeCost). No estimate → a box to type the rate, submit blocked
                until it holds one (O7); above
                200 sat/vB → the figure, disabled, with the reason (P15). */}
            {openOptions && openEstimates ? (
              <Choice<FeeOptionKey>
                name="treasury-open-fee"
                labelledBy="treasury-open-fee-label"
                value={feeKey}
                onChange={(key) => setFeeKey(key)}
                options={openOptions.map((opt) => ({
                  value: opt.key,
                  label: FEE_OPTION_LABEL[opt.key],
                  description: `~${opt.rate} sat/vB`,
                  meta: timeText(opt),
                  cost: <FeeCost sats={opt.cost_sats.open} rate={rate} />,
                  disabled: isAboveCeiling(openEstimates, opt),
                  disabledReason: FEE_COPY.aboveCeiling(openEstimates.ceiling_sat_per_vbyte),
                }))}
              />
            ) : fees.status === "unavailable" || rateText !== "" ? (
              <TypedFeeRate id="treasury-open-fee-typed" value={rateText} onChange={setRateText} act="open" rate={rate} />
            ) : null}
            {openOptions && <NoRateNote rate={rate} />}
            {(() => {
              const age = shownDataAgeMinutes(openEstimates, fees.fetchedAtMs, Date.now());
              return age != null ? <div className="fee-data-age" style={{ fontSize: "0.875rem", color: "var(--text-3)", marginTop: 6 }}>{FEE_COPY.dataAge(age)}</div> : null;
            })()}
            {openFeeBlocked && openFeeBlocked !== FEE_COPY.unavailable && (
              <div style={{ color: "var(--red)", fontSize: "0.875rem", marginTop: 6 }}>{openFeeBlocked}</div>
            )}
          </div>

          {error && <div style={{ color: "var(--red)", fontSize: "0.875rem" }}>{error}</div>}

          <div style={{ display: "flex", gap: 8 }}>
            <button
              className="btn btn-primary"
              style={{ flex: 1 }}
              onClick={openChannelConfirm}
              disabled={opening || !activePubkey || fees.status === "loading" || openFeeBlocked != null}
            >
              {opening
                ? "Opening..."
                : `Open ${capacity.toLocaleString()} sat channel${selectedContact ? ` to ${selectedContact.name}` : ""}`}
            </button>
            <button className="btn btn-outline" onClick={() => { handleReset(); setShowForm(false); }}>
              Cancel
            </button>
          </div>

          <ActionConfirmModal controller={openConfirm} onConfirm={handleOpen} />
        </div>
      )}
    </div>
  );
}

function LiquidityPage() {
  return <Liquidity />;
}


// ─── Root router ──────────────────────────────────────────────────────────

function Root() {
  const { status, node, retry, leaveSetup } = useAppStatus();
  const navigate = useNavigate();

  if (status === "unreachable") {
    return <ApiUnreachableScreen onRetry={retry} />;
  }

  if (status === "loading") {
    return <LoadingSplash />;
  }

  if (status === "treasury_setup") {
    return <TreasurySetup first={node} onLeave={(path) => { navigate(path); leaveSetup(); }} />;
  }

  return (
    <Routes>
      {status === "treasury" ? (
        <Route path="*" element={<AppShell first={node} />} />
      ) : (
        <Route path="*" element={<MemberShell first={node} />} />
      )}
    </Routes>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <Root />
    </BrowserRouter>
  );
}
