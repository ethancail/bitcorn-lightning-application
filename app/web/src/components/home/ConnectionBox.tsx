// The connection for Lightning payments: last on the page, and optional
// (Ethan, R-140). Without one it is two quiet lines, and the form to make one
// opens only when somebody asks for it. Nobody is urged to connect.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { ExchangeRate, MemberLiquidityStatusResponse, MemberStats } from "../../api/client";
import { formatSats } from "../amount/amountDescriptor";
import ConnectToHub, { ConnectSubmitted } from "../firstRun/ConnectToHub";
import { SET_ROLE_PATH } from "../firstRun/useChannelRole";
import { ageLabel } from "../freshness";
import { Icon } from "../icons";
import { withdrawCtaGate } from "../withdrawCtaGate";
import { AmountCell, Row, State, type Price } from "./parts";

const NOT_NEEDED = "You don't need this to buy or hold bitcoin, or to pay in dollars.";

type Channel = NonNullable<MemberStats["treasury_channel"]>;

/** No connection: what it is, that it isn't needed, and the way to one for who asks. */
export function NoConnection({ pending, isPeered, rate, capacity, membershipOnItsWay, askedFor }: {
  /** One is being set up. null: not known yet. */
  pending: boolean | null;
  isPeered: boolean;
  rate: ExchangeRate | null | undefined;
  capacity?: number;
  /** In the form's place while the membership payment waits for its confirmation. */
  membershipOnItsWay: { headline: string; body: string } | null;
  /** Another page sent the member here for it. */
  askedFor: boolean;
}) {
  const [open, setOpen] = useState(askedFor);
  const root = useRef<HTMLElement>(null);
  const shows = pending === false && open;
  useEffect(() => {
    if (askedFor && shows) root.current?.scrollIntoView?.({ block: "start" });
  }, [askedFor, shows]);

  if (pending) {
    return <section className="panel fade-in home-wide"><div className="panel-body"><ConnectSubmitted /></div></section>;
  }
  return (
    <section className="fade-in home-optional" ref={root}>
      <p>Lightning payments (optional). {NOT_NEEDED}</p>
      {/* Not before the node has said that none is being set up. */}
      {pending === false && (
        <button type="button" className="home-link home-tap" aria-expanded={shows} onClick={() => setOpen((o) => !o)}>
          {shows ? "Less about Lightning" : "More about Lightning"}
        </button>
      )}
      {shows && (
        <div className="panel home-connect">
          <div className="panel-body">
            {membershipOnItsWay
              ? <p><b>{membershipOnItsWay.headline}.</b> {membershipOnItsWay.body}</p>
              : <ConnectToHub isPeered={isPeered} initialCapacity={capacity} rate={rate} />}
          </div>
        </div>
      )}
    </section>
  );
}

export function Connection({ channel, advisor, price, received, minWithdrawal, nodeSilent, onCheckStats, onCheckAdvisor }: {
  channel: Channel;
  advisor: MemberLiquidityStatusResponse | null;
  price: Price;
  /** All Lightning payments received so far; null when the node doesn't say. */
  received: number | null;
  minWithdrawal: number | null;
  /** The page already says that the node's Lightning app isn't answering: what follows from that isn't said again. */
  nodeSilent: boolean;
  onCheckStats: () => void;
  onCheckAdvisor: () => void;
}) {
  const navigate = useNavigate();
  const [details, setDetails] = useState(false);
  // The DECLARED role, which the API gives whether or not the connection is active.
  const role = advisor?.channelRole ?? advisor?.classification?.channelRole ?? "unknown";
  const merchant = role === "merchant";
  const farmer = role === "farmer";
  const down = channel.is_active === false;
  const old = channel.freshness?.staleness !== "fresh" && channel.freshness?.updated_at_ms != null;

  // One statement for one fault: the node's own silence first, then the
  // connection, then the transfer service, then the advice.
  const loopAlert = down || nodeSilent ? null : farmer ? advisor?.loopAlert?.loop_out ?? null : merchant ? advisor?.loopAlert?.loop_in ?? null : null;
  const rec = advisor?.recommendation;
  const recIsLoopFault = !!loopAlert && rec?.action === "manual_recovery" && rec.loopAvailable === false;
  const advice = rec && rec.action !== "none" && rec.action !== "set_role" && !recIsLoopFault ? rec : null;

  const amount = rec?.suggestedAmountSats;
  const withdraw = rec?.action === "loop_out" && amount ? `/cashout?amount=${amount}` : "/cashout";
  const topUp = rec?.action === "loop_in" && amount ? `/refill?amount=${amount}` : "/refill";

  const gate = withdrawCtaGate(advisor, channel.is_active);
  const tooLittle = farmer && minWithdrawal !== null && channel.local_sats < minWithdrawal;
  const why = !gate.enabled ? gate.explanation : tooLittle ? `Minimum withdrawal: ${formatSats(minWithdrawal!)}.` : null;

  return (
    <section className="panel fade-in home-wide home-connection">
      <div className="panel-body">
        <div>
          <div className="home-head">
            <h2>Your connection</h2>
            <State good={!down && !old}>{old ? `Last read ${ageLabel(channel.freshness.updated_at_ms!, Date.now())}` : down ? "Inactive" : "Active"}</State>
          </div>
          <p className="home-small"><b>For Lightning payments (optional).</b> {NOT_NEEDED}</p>

          {down && !nodeSilent && (
            <Notice action="Check again" onAction={onCheckStats}>
              Your connection to BitCorn is down, so payments can't go through it right now. It usually reconnects within a few minutes; if it's still down in an hour, restart the Lightning app.
            </Notice>
          )}
          {loopAlert && <Notice action={loopAlert.action.label} onAction={onCheckAdvisor}>{loopAlert.text}</Notice>}
          {advice && <Notice mild={advice.urgency !== "high" && advice.urgency !== "medium"}>{advice.reason}</Notice>}

          {merchant ? (
            <>
              <p>{rec?.action === "loop_in" && amount
                ? `BitCorn recommends ${formatSats(amount)} — pre-filled for you.`
                : "Add funds from your Bitcoin balance to keep paying."}</p>
              <button type="button" className={`btn ${rec?.action === "loop_in" ? "btn-primary" : "btn-outline"}`} onClick={() => navigate(topUp)}>Top Up</button>
            </>
          ) : (
            <>
              <p>From your connection to your node's own wallet. This doesn't go to your bank.</p>
              <button
                type="button"
                className={`btn ${rec?.action === "loop_out" && why === null ? "btn-primary" : "btn-outline"}`}
                disabled={why !== null}
                aria-describedby={why ? "withdraw-why" : undefined}
                onClick={() => navigate(withdraw)}
              >
                Withdraw
              </button>
              {why && <p id="withdraw-why" className="home-small">{why}</p>}
            </>
          )}
          {/* The menu asks for the role in Withdraw's place, so the way to the bitcoin is here. */}
          {role === "unknown" && advisor && (
            <p className="home-small">
              Set your channel role to get tailored capacity recommendations. <Link className="home-link" to={SET_ROLE_PATH}>Set Role in Settings →</Link>
            </p>
          )}
          <button type="button" className="home-link home-tap" aria-expanded={details} onClick={() => setDetails((d) => !d)}>
            {details ? "Less about Lightning" : "More about Lightning"}
          </button>
        </div>

        <div className="home-rows">
          {/* While the connection is down nothing can be sent, so no amount is called available. */}
          {merchant && !down && (
            <Row label="Available to send"><AmountCell sats={channel.room_to_send_sats} price={price} testId="room-to-send" /></Row>
          )}
          <Row label="Room to receive"><AmountCell sats={channel.room_to_receive_sats} price={price} testId="room-to-receive" /></Row>
          <div className="home-lesser">
            <Row label="Received so far"><AmountCell sats={received} unread price={price} testId="lifetime-received" /></Row>
            <p className="home-small">All Lightning payments so far. Not part of the total.</p>
          </div>
          {details && (
            <div className="home-details">
              <Detail label="Size of your connection" sats={channel.capacity_sats} />
              <Detail label="Your side" sats={channel.local_sats} />
              <Detail label="BitCorn's side" sats={channel.remote_sats} />
              <Detail label="Your reserve" sats={channel.local_reserve_sats ?? 0} />
              <Detail label="BitCorn's reserve" sats={channel.remote_reserve_sats ?? 0} />
              <Detail label="In flight" sats={(channel.pending_outgoing_sats ?? 0) + (channel.pending_incoming_sats ?? 0)} />
              <Row label="Your role"><span>{role === "unknown" ? "Not set" : merchant ? "Merchant" : "Farmer"}</span></Row>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function Detail({ label, sats }: { label: string; sats: number }) {
  return <Row label={label}><span>{formatSats(sats)}</span></Row>;
}

function Notice({ mild = false, action, onAction, children }: { mild?: boolean; action?: string; onAction?: () => void; children: ReactNode }) {
  return (
    <div className={`alert ${mild ? "info" : "warning"}`}>
      <span className="alert-icon" aria-hidden><Icon name={mild ? "info" : "warn"} /></span>
      <div className="alert-body">
        <div className="alert-msg">{children}</div>
        {action && <button type="button" className="btn btn-outline alert-action" onClick={onAction}>{action}</button>}
      </div>
    </div>
  );
}
