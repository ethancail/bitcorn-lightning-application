// My Dashboard (look A, Ethan, 2026-12-30): all of a member's bitcoin in one
// figure with Buy Bitcoin, the price and its chart, where the bitcoin is; then
// what they use beside it; and at the bottom the connection for Lightning
// payments, which is optional (R-140). On the first days a card says what is
// done and what comes next (components/home/gettingStarted.ts).
//
// Everything is read here once and handed down, so that no two boxes can say
// different things of the same fact. Your dollars, Auto-Buy and the grain
// prices read for themselves: nothing else on the page speaks of them.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { api, type MemberCosts, type SwapLimits } from "../api/client";
import { rateNote, RATE_NONE_SENTENCE } from "../api/rate";
import BuyBitcoin from "../onramp/BuyBitcoin";
import BitcoinPriceGraph from "../components/BitcoinPriceGraph";
import MemberSubscriptionBanner from "../components/MemberSubscriptionBanner";
import { subscriptionBannerSlot } from "../components/subscriptionBannerSlot";
import { STATUS_POLL_MS, STATUS_POLL_WAITING_MS } from "../components/useSubscriptionStatus";
import { useNodeRate } from "../components/useNodeRate";
import { formatSats, formatUsd, UNKNOWN_AMOUNT } from "../components/amount/amountDescriptor";
import ErrorState from "../components/ErrorState";
import ConnectToHub, { HUB_PUBKEY } from "../components/firstRun/ConnectToHub";
import StaleMarker from "../components/StaleMarker";
import { channelStalenessNotice } from "../components/channelStaleness";
import { certExpiryNotice } from "../components/certExpiryNotice";
import { ageLabel } from "../components/freshness";
import { Icon } from "../components/icons";
import { memberNamePromptFor, type BitcornNameRead } from "../components/memberNamePrompt";
import { nodeLine, NODE_READ_OLD_MS } from "../components/nodeLine";
import { pendingPaymentCopy, pendingPaymentView } from "../components/pendingPayment";
import { payBlocked } from "../components/paymentTrust";
import { Connection, NoConnection } from "../components/home/ConnectionBox";
import GettingStarted from "../components/home/GettingStarted";
import { membershipOf, startCard, startOf, type CardMemory } from "../components/home/gettingStarted";
import { AutoBuyBox, GrainToday, useDollars, YourDollars } from "../components/home/MoreBoxes";
import { AmountCell, Box, Reading, Row, type Price } from "../components/home/parts";
import { usePolled } from "../components/home/usePolled";

/** Whether the first-day card is still needed, in this browser. */
const CARD_KEY = "bitcorn_getting_started";
/** How long a browser that has never shown this page waits for the membership before it lays the page out without it. */
const DECIDE_MS = 2_000;

function readCardMemory(): CardMemory {
  const kept = localStorage.getItem(CARD_KEY);
  return kept === "open" || kept === "over" ? kept : null;
}

export default function MemberDashboard() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const upgradeCapacity = parseInt(searchParams.get("upgrade_capacity") ?? "", 10) || undefined;
  const focusConnection = searchParams.get("focus") === "connection" || upgradeCapacity !== undefined;

  // ── What the page reads ──
  // The page's one price, with its state for the note (drive-mode P1 item 3).
  const { rate, reload: loadRate } = useNodeRate();
  const price: Price = rate?.usd ?? null;
  const stats = usePolled(() => api.getMemberStats(), 15_000);
  const advisor = usePolled(() => api.getMemberLiquidityStatus(), 60_000);
  // A failed read keeps the last answer, so a failure never reads as "none pending".
  const opening = usePolled(() => api.getPendingChannels(), 15_000);
  const [swapLimits, setSwapLimits] = useState<SwapLimits | null>(null);
  const [costs, setCosts] = useState<MemberCosts | "failed" | null>(null);
  const [nameRead, setNameRead] = useState<BitcornNameRead>({ state: "loading" });
  useEffect(() => {
    api.getSwapLimits().then(setSwapLimits).catch(() => {});
    api.getMemberCosts().then(setCosts).catch(() => setCosts("failed"));
    // Saving a name in Settings and coming back opens this page anew.
    api.getBitcornName()
      .then((n) => setNameRead({ state: "loaded", bitcorn_name: n.bitcorn_name }))
      .catch(() => setNameRead({ state: "failed" }));
  }, []);

  // ── The membership: one reading for the card, the banner and the connect form ──
  const [bannerWaits, setBannerWaits] = useState(false);
  const [quick, setQuick] = useState(false);
  const membershipRead = usePolled(() => api.getSubscriptionStatus(), quick || bannerWaits ? STATUS_POLL_WAITING_MS : STATUS_POLL_MS);
  const subStatus = membershipRead.data ?? null;
  const neverPaid = subStatus?.applicable === true && subStatus.current_tier === "prepay";
  const sent = usePolled(() => api.getPayFromNodePending().then((r) => r?.pending ?? null), STATUS_POLL_WAITING_MS, neverPaid);
  const waiting = neverPaid ? pendingPaymentView(sent.data, subStatus) : null;
  const membership = membershipOf(subStatus, waiting);
  useEffect(() => setQuick(neverPaid), [neverPaid]);

  // ── The node's wallet. While the card may show, what came into it too, in the same reading ──
  const memory = useRef<CardMemory | undefined>(undefined);
  if (memory.current === undefined) memory.current = readCardMemory();
  const firstDays = neverPaid || memory.current === "open";
  const money = usePolled(async () => {
    const [balances, wallet] = await Promise.all([api.getNodeBalances(), firstDays ? api.getOnChainStatus().catch(() => null) : undefined]);
    return { balances, wallet };
  }, firstDays ? 15_000 : 60_000);
  const reloadMoney = money.reload;
  useEffect(() => {
    if (firstDays) void reloadMoney();
  }, [firstDays, reloadMoney]);
  const balances = money.data?.balances ?? null;
  const cameIn = money.data?.wallet ?? null;
  const quote = usePolled(() => api.getPayFromNodeQuote(), 300_000, membership === "unpaid" && !payBlocked(subStatus));

  // ── The first days ──
  const health = stats.data?.node_health;
  const readAt = health?.read.updated_at_ms ?? null;
  const nodeOld = readAt !== null && Date.now() - readAt > NODE_READ_OLD_MS;
  // An older API doesn't send the field at all, and a node with a connection was read once.
  const neverRead = stats.data !== undefined && health !== undefined && readAt === null && !stats.data.treasury_channel;
  const start = startOf({
    synced: readAt === null || nodeOld || stats.state === "old" ? null : health!.synced_to_chain,
    wallet: cameIn && {
      confirmed: cameIn.confirmed_balance_sat,
      pending: cameIn.pending_balance_sat,
      everArrived: cameIn.recent_deposits.some((d) => d.is_confirmed),
    },
    needed: quote.data ? quote.data.amount_sats + quote.data.estimated_fee_sats : null,
    membership,
  });
  const card = startCard({ start, membership, nodeEverRead: stats.data === undefined ? null : !neverRead, memory: memory.current });
  // Once it stands on the page it stays until the page is left, also when its last step is done.
  const shown = useRef(false);
  if (card.show) {
    shown.current = true;
    memory.current = "open";
  }
  const showCard = shown.current && membership !== "lapsed";
  useEffect(() => {
    if (card.memory !== null && document.visibilityState !== "hidden") localStorage.setItem(CARD_KEY, card.memory);
  }, [card.memory]);
  // Which of the two layouts it is isn't known at once on the very first visit. Nothing that could be pressed moves then.
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => setWaited(true), DECIDE_MS);
    return () => clearTimeout(id);
  }, []);
  const undecided = card.show === null && !shown.current && !waited && !stats.data?.treasury_channel;

  // ── The connection ──
  const channel = stats.data?.treasury_channel ?? null;
  // The hub is the key the server opens to, not a hard-coded one.
  const hub = stats.data?.hub_pubkey ?? HUB_PUBKEY;
  const connecting = opening.data?.some((p) => p.peer_pubkey === hub && p.status === "opening") ?? null;
  const channelOld = channel ? channelStalenessNotice(channel.freshness, stats.data!.lnd_live_read_ok ?? true, Date.now()) : null;
  const nodeSilent = channelOld !== null && stats.data?.lnd_live_read_ok === false;
  const channelAge = channelOld && channel?.freshness.updated_at_ms != null ? `Last read ${ageLabel(channel.freshness.updated_at_ms, Date.now())}` : null;
  const role = advisor.data?.channelRole ?? advisor.data?.classification?.channelRole ?? "unknown";

  // ── All of the member's bitcoin ──
  // The node's own member_total_sats counts what is on its way too; null there
  // means unknown, so no smaller number is shown. An older API doesn't send it:
  // then the balance in an inactive connection is added, for it is still theirs.
  const total = !balances ? null
    : balances.member_total_sats !== undefined ? balances.member_total_sats
    : balances.total_sats + (balances.lightning_inactive_sats ?? 0);

  const cert = certExpiryNotice(stats.data?.cert_expiry, Date.now());
  const name = memberNamePromptFor(nameRead);
  const bannerSlot = subscriptionBannerSlot(subStatus);
  const banner = <MemberSubscriptionBanner status={subStatus} usdRate={price} onWaitingChange={setBannerWaits} tierElsewhere={showCard} />;

  // How old the price is, or that there is none.
  const priceNote = rateNote(rate) ?? (rate === null ? RATE_NONE_SENTENCE : null);
  const priceLine = priceNote && (
    <p className="home-small">
      {priceNote}
      {priceNote === RATE_NONE_SENTENCE && <> <button type="button" className="home-link" onClick={loadRate}>Check again</button></>}
    </p>
  );
  const wallet = (
    <Row label={<h2 className="home-label">In your node's wallet</h2>}>
      <AmountCell sats={balances ? balances.onchain_sats : null} unread={money.state === "failed"} price={price} testId="in-wallet" />
    </Row>
  );
  const inConnection = channel && (
    <Row label={<h2 className="home-label">In your connection</h2>}>
      <AmountCell sats={channel.local_sats} price={price} note={channelAge} testId="in-connection" />
    </Row>
  );

  const noConnection = stats.data && !channel && (
    <NoConnection
      pending={connecting}
      isPeered={stats.data.is_peered_to_hub ?? false}
      rate={rate}
      capacity={upgradeCapacity}
      membershipOnItsWay={waiting && pendingPaymentCopy(waiting, Date.now())}
      askedFor={focusConnection}
    />
  );

  return (
    <div className="dash home-page">
      <header className="dash-header"><h1>My Dashboard</h1></header>

      <div className="dash-notices dash-notices-top">
        {/* The figures below are old, and why. First: while the node is silent, the rest can't be put right. */}
        {channelOld && <Notice severity={channelOld.severity}>{channelOld.text}</Notice>}

        {bannerSlot === "top" && banner}

        {/* The node's own certificate is running out. Not tied to a connection: a
            new member without one is just who is on the clock of a certificate
            made at installing. Silent before the first answer. */}
        {cert && <Notice severity={cert.severity}>{cert.text}</Notice>}

        {/* The Lightning Node app is out of date (R4). The API writes the sentence. */}
        {stats.data?.node_update_notice && <Notice severity="warning">{stats.data.node_update_notice}</Notice>}
      </div>

      <div className="dash-notices dash-notices-info">
        {bannerSlot === "info" && banner}

        {/* A newer BitCorn Lightning is out: no fault, so it is only told. */}
        {stats.data?.app_update_notice && (
          <Notice severity="info" title="A newer BitCorn Lightning is available">{stats.data.app_update_notice}</Notice>
        )}

        {/* Only the stored name decides this, never the membership or the
            connection. On the first days it is a line of the card. */}
        {name.render && !showCard && !undecided && (
          <Notice severity="info" title={name.headline} action={name.actionLabel} onAction={() => navigate("/settings?focus=name")}>{name.body}</Notice>
        )}
      </div>

      {/* The parts have keys, and the chart always the same one: whatever the
          page is laid out for, it stays where it is and draws itself once. */}
      <div className={`home${showCard ? " is-first" : ""}`}>
        {undecided ? (
          <section key="undecided" className="panel home-total home-undecided" aria-busy="true"><div className="panel-body"><Reading figure /><Reading width="60%" /></div></section>
        ) : showCard ? (
          <div key="card" className="home-left">
            <GettingStarted
              start={start}
              neverRead={neverRead}
              unknown={{
                sync: stats.state === "reading" ? "Checking…"
                  : stats.state === "failed" ? "Couldn't read your node"
                  : readAt !== null ? `Last read ${ageLabel(readAt, Date.now())}` : undefined,
                buy: neverRead ? undefined : money.state === "failed" || money.data?.wallet === null ? "Couldn't read your node's wallet" : "Checking…",
                pay: neverRead ? undefined : membershipRead.state === "reading" ? "Checking…" : "Couldn't read your membership",
              }}
              status={subStatus}
              waiting={waiting}
              payReady={sent.state !== "reading"}
              feeSats={quote.data?.estimated_fee_sats ?? null}
              wallet={cameIn && { confirmed: cameIn.confirmed_balance_sat, pending: cameIn.pending_balance_sat }}
              price={price}
              asks={{ name: name.render, role: advisor.data !== undefined && role === "unknown" }}
              onPaid={() => {
                void sent.reload();
                void membershipRead.reload();
                void money.reload();
              }}
            />
            {noConnection}
          </div>
        ) : (
          <Box key="total" title="Your bitcoin in all" tile className="home-total">
            <p className="home-main-figure" data-testid="total">
              {total !== null ? (price === null ? formatSats(total) : formatUsd(total, price).text)
                : money.state === "reading" ? <Reading figure width="10rem" /> : UNKNOWN_AMOUNT}
            </p>
            {total !== null && price !== null && <p className="home-small" data-testid="total-sats">{formatSats(total)}</p>}
            {balances?.on_the_way_sats ? <p className="home-small">Includes {balances.on_the_way_sats.toLocaleString()} sats on the way</p> : null}
            {money.state === "failed" && <p className="home-small" role="status">Couldn't load balances — retrying automatically. Your funds are unaffected.</p>}
            {money.state === "old" && <StaleMarker state={money.freshness} nowMs={Date.now()} noun="Balances" />}
            {priceLine}
            <BuyBitcoin buttonClassName="btn btn-primary btn-block" label="Buy Bitcoin" />
          </Box>
        )}

        <BitcoinPriceGraph key="price" rate={rate} />

        {showCard ? (
          <section key="where" className="panel fade-in home-where"><div className="panel-body">
            {inConnection ? <>{wallet}{inConnection}</> : (
              <div>
                <h2 className="home-label">In your node's wallet</h2>
                <p className="home-figure" data-testid="in-wallet">
                  {balances ? (price === null ? formatSats(balances.onchain_sats) : formatUsd(balances.onchain_sats, price).text)
                    : money.state === "failed" ? UNKNOWN_AMOUNT : <Reading figure />}
                </p>
                {balances && price !== null && <p className="home-small">{formatSats(balances.onchain_sats)}</p>}
              </div>
            )}
            {/* A node that was never read has nothing yet that couldn't be loaded: the card says so. */}
            {money.state === "failed" && !neverRead && <p className="home-small" role="status">Couldn't load balances — retrying automatically. Your funds are unaffected.</p>}
            {money.state === "old" && <StaleMarker state={money.freshness} nowMs={Date.now()} noun="Balances" />}
            {priceLine}
          </div></section>
        ) : !undecided && (
          <section key="where" className="panel fade-in home-where"><div className="panel-body">
            {wallet}
            {inConnection}
            <Costs costs={costs} role={role} price={price} />
          </div></section>
        )}
      </div>

      {!undecided && (
        <div className="home home-rest">
          {!showCard && <UsedBeside status={subStatus} price={price} />}

          {stats.state === "failed" ? (
            <section className="panel fade-in home-wide"><div className="panel-body">
              <ErrorState
                bare
                message="Couldn't load your dashboard. Your channel and funds are unaffected — this is a display problem."
                onRetry={() => void stats.reload()}
              />
            </div></section>
          ) : channel ? (
            <Connection
              channel={channel}
              advisor={advisor.data ?? null}
              price={price}
              received={stats.data?.lifetime_received_sats ?? null}
              minWithdrawal={swapLimits?.loop_out?.min_sats ?? null}
              nodeSilent={nodeSilent}
              onCheckStats={() => void stats.reload()}
              onCheckAdvisor={() => void advisor.reload()}
            />
          ) : !showCard && noConnection}

          {/* The Connect card in upgrade mode: the current size, no form, until Ethan decides who pays. */}
          {channel && upgradeCapacity && channel.capacity_sats < upgradeCapacity && (
            <section className="panel fade-in home-wide"><div className="panel-body">
              <ConnectToHub isPeered={true} rate={rate} upgrade={{ currentSats: channel.capacity_sats }} />
            </div></section>
          )}

          {nodeLine(health, Date.now()) && <p className="home-small home-wide">{nodeLine(health, Date.now())}</p>}
        </div>
      )}
    </div>
  );
}

function UsedBeside({ status, price }: { status: Parameters<typeof YourDollars>[0]["status"]; price: Price }) {
  const dollars = useDollars();
  return (
    <>
      <YourDollars dollars={dollars} status={status} />
      <AutoBuyBox />
      <GrainToday price={price} />
    </>
  );
}

/** Fees of the last 30 days. They have no one stored price, so they stand at
 *  today's, and say so. The member's own direction is always listed, the other
 *  only when it isn't zero, so the parts always make up the total. */
function Costs({ costs, role, price }: { costs: MemberCosts | "failed" | null; role: string; price: Price }) {
  const read = costs === "failed" ? null : costs;
  const parts: Array<[string, number]> = [];
  if (read) {
    parts.push(["Payment fees", read.payment_fees_sat]);
    if (role !== "merchant" || read.withdraw_fees_sat > 0) parts.push(["Withdraw fees", read.withdraw_fees_sat]);
    if (role !== "farmer" || read.topup_fees_sat > 0) parts.push(["Top Up fees", read.topup_fees_sat]);
  }
  return (
    <div className="home-costs">
      <Row label={<h2 className="home-label">Costs, last 30 days</h2>}>
        <AmountCell sats={read ? read.total_sat : null} unread={costs === "failed"} price={price} note={read && price !== null ? "at today's price" : undefined} testId="costs-total" />
      </Row>
      {read && read.total_sat > 0 && (
        <details className="home-more-line">
          <summary>Itemised</summary>
          {parts.map(([label, sats]) => (
            <div key={label} data-testid="cost-part" data-sats={sats}><Row label={label}><AmountCell sats={sats} price={price} /></Row></div>
          ))}
        </details>
      )}
    </div>
  );
}

function Notice({ severity, title, action, onAction, children }: {
  severity: "critical" | "warning" | "info";
  title?: string;
  action?: string;
  onAction?: () => void;
  children: ReactNode;
}) {
  return (
    <div className={`alert ${severity}`}>
      <span className="alert-icon" aria-hidden><Icon name={severity === "critical" ? "stop" : severity === "warning" ? "warn" : "info"} /></span>
      <div className="alert-body">
        {title && <div className="alert-type">{title}</div>}
        <div className="alert-msg">{children}</div>
        {action && <button type="button" className="btn btn-outline alert-action" onClick={onAction}>{action}</button>}
      </div>
    </div>
  );
}
