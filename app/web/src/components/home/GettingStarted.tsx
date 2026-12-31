// The first-day card: three steps and what comes after them. Which step is done,
// under way or next is firstSteps.ts's, from what the node says.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { SubscriptionStatus } from "../../api/client";
import { formatSats, formatUsd } from "../amount/amountDescriptor";
import { SET_ROLE_PATH } from "../firstRun/useChannelRole";
import { Icon, Tick } from "../icons";
import { MEMBER_NAME_PROMPT_ACTION, MEMBER_NAME_PROMPT_BODY } from "../memberNamePrompt";
import PayFromNodeModal from "../PayFromNodeModal";
import { payBlocked, trustCopy, trustStateOfStatus } from "../paymentTrust";
import { pendingPaymentCopy, type PendingView } from "../pendingPayment";
import BuyBitcoin from "../../onramp/BuyBitcoin";
import type { Start, StepState } from "./firstSteps";
import type { Price } from "./parts";

export default function GettingStarted({ start, unknown, neverRead, status, waiting, payReady, feeSats, wallet, price, asks, onPaid }: {
  start: Start;
  /** For a step that isn't known: still reading, couldn't read, or how old the reading is. */
  unknown: { sync?: string; buy?: string; pay?: string };
  /** The node says that it was never read. */
  neverRead: boolean;
  status: SubscriptionStatus | null;
  waiting: PendingView | null;
  /** Whether it is known that no payment is waiting. */
  payReady: boolean;
  /** The network fee of the membership payment; null while the node can't say. */
  feeSats: number | null;
  wallet: { confirmed: number; pending: number } | null;
  price: Price;
  /** What Settings still lacks. */
  asks: { name: boolean; role: boolean };
  /** The pay window was closed: read again. */
  onPaid: () => void;
}) {
  const [paying, setPaying] = useState(false);
  const membership = status?.applicable === true ? status : null;
  const amount = (sats: number) => (price === null ? formatSats(sats) : formatUsd(sats, price).text);
  const blocked = payBlocked(status);
  const trust = blocked && membership ? trustStateOfStatus(status) : null;
  // A price that this node won't pay is not asked for either.
  const asked = blocked ? null : membership;
  const waits = waiting && pendingPaymentCopy(waiting, Date.now());

  return (
    <section className="panel tile fade-in home-start" aria-labelledby="getting-started">
      <div className="panel-body">
        <h2 id="getting-started">Getting started</h2>
        <ol className="home-steps">
          <Step n={1} state={start.sync} unknown={unknown.sync}>
            {start.sync === "done" ? (
              <p><b>Your node is up to date with the bitcoin network.</b></p>
            ) : neverRead ? (
              <p><b>Your node isn't ready yet.</b> You can close this page and come back.</p>
            ) : (
              <p><b>Your node is catching up with the bitcoin network.</b> This can take hours or days. You can close this page and come back.</p>
            )}
          </Step>

          <Step n={2} state={start.buy} unknown={unknown.buy}>
            {start.buy === "done" || start.buy === "skipped" ? (
              <p><b>Buy bitcoin.</b></p>
            ) : start.buy === "underWay" ? (
              <p><b>Buy bitcoin.</b> {amount(wallet!.pending)} is on its way. It counts once the network confirms it.</p>
            ) : start.buy === "unknown" && wallet ? (
              <p>
                <b>Your node's wallet has {amount(wallet.confirmed)}.</b>{" "}
                {asked ? "That covers the membership. The network fee isn't known right now." : "Whether you need more isn't known right now."}
              </p>
            ) : (
              <>
                <p>
                  <b>Buy bitcoin.</b>{" "}
                  {asked && (feeSats !== null
                    ? <>For the membership you need about {amount(asked.price_sats + feeSats)}, fee included. </>
                    : <>For the membership you need {amount(asked.price_sats)} and the network fee. </>)}
                  Paying from a wallet you already have? Skip this step.
                </p>
                {/* A node that was never read has no wallet to send it to yet. */}
                {!neverRead && <BuyBitcoin buttonClassName="btn btn-primary btn-block" label="Buy Bitcoin" />}
              </>
            )}
          </Step>

          <Step n={3} state={start.pay} unknown={unknown.pay}>
            {start.pay === "done" && membership ? (
              <p><b>Your membership is active</b> until {day(membership.paid_through)}.</p>
            ) : waits ? (
              <p><b>{waits.headline}.</b> {waits.body}</p>
            ) : (
              <>
                <p>
                  {asked
                    ? <><b>Pay your membership:</b> {amount(asked.price_sats)} every {asked.period_days} days.</>
                    : <b>Pay your membership.</b>}
                </p>
                {trust && <p className="home-small">{trustCopy(trust, membership ? amount(membership.price_sats) : undefined).text}</p>}
                {membership && (
                  <button
                    type="button"
                    className={`btn btn-block ${start.buy === "done" ? "btn-primary" : "btn-outline"}`}
                    disabled={blocked || !payReady}
                    onClick={() => setPaying(true)}
                  >
                    {asked ? `Pay ${amount(asked.price_sats)}` : "Pay membership"}
                  </button>
                )}
              </>
            )}
          </Step>

          <li>
            <span className="home-num" aria-hidden>4</span>
            <p className="home-under">Optional</p>
            <p>Then choose what you want to use:</p>
            <ul className="home-uses">
              <li><Use to="/stablecoin" open={start.pay === "done"}>Stablecoin</Use>, to pay and get paid in digital dollars.</li>
              <li><Use to="/auto-buy" open={start.pay === "done"}>Auto-Buy</Use>, to buy bitcoin a little at a time.</li>
            </ul>
          </li>
        </ol>

        {(asks.name || asks.role) && (
          <details className="home-more-line">
            <summary>{asks.name && asks.role ? "Add your name and role" : asks.name ? "Add your name" : "Add your role"}</summary>
            {asks.name && <p>{MEMBER_NAME_PROMPT_BODY}</p>}
            <div className="home-links">
              {asks.name && <Link className="btn btn-outline" to="/settings?focus=name">{MEMBER_NAME_PROMPT_ACTION}</Link>}
              {asks.role && <Link className="btn btn-outline" to={SET_ROLE_PATH}>Set Role in Settings →</Link>}
            </div>
          </details>
        )}
      </div>

      {paying && membership && (
        <PayFromNodeModal
          status={membership}
          startAt={wallet && wallet.confirmed >= membership.price_sats ? "this-node" : undefined}
          onClose={() => {
            setPaying(false);
            onPaid();
          }}
        />
      )}
    </section>
  );
}

const WORD: Partial<Record<StepState, string>> = { underWay: "Under way", done: "Done", skipped: "Not needed" };

function Step({ n, state, unknown, children }: { n: number; state: StepState; unknown?: string; children: ReactNode }) {
  const word = state === "unknown" ? unknown : WORD[state];
  // The check draws itself for a step that became done while somebody looks, not for one that was done when the page opened.
  const before = useRef(state);
  const [justDone, setJustDone] = useState(false);
  useEffect(() => {
    if (state === "done" && (before.current === "next" || before.current === "underWay")) setJustDone(true);
    before.current = state;
  }, [state]);
  return (
    <li className={state === "done" ? "is-done" : undefined}>
      <span className="home-num" aria-hidden>{state === "done" ? <Tick drawn={justDone} /> : n}</span>
      {word && <p className="home-under">{(state === "underWay" || state === "unknown") && <Icon name="clock" />}{word}</p>}
      {children}
    </li>
  );
}

/** What to use, by its name; a way to it once the membership that it needs is paid. */
function Use({ to, open, children }: { to: string; open: boolean; children: ReactNode }) {
  return open ? <Link className="home-link" to={to}><b>{children}</b></Link> : <b>{children}</b>;
}

function day(ms: number): string {
  return new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}
